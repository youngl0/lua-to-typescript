import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { convertLua } from "../converter.js";
import { checkMigrationEs2015, validateMigrationProfile } from "../migration.js";
import type { MigrationProfile } from "../types.js";

const profile: MigrationProfile = {
  globals: Object.fromEntries(["BaseMvcs", "ModelManager", "ServerManager", "specialize", "UserDefault", "serialize", "unserialize"].map(name => [name, { from: "./ports", imported: name }])),
  tables: { "self._data": "record", "self.__listeners": "map", "self.__eventTarget": "record", data: "record", tableName: "record", "tableName[]": "record" },
  types: { "self.__lock": "boolean", "self._hasGlobalListener": "boolean", "self._hasGlobalListenerAfter": "boolean", "self._hasNotifylListener": "boolean" },
};
function convert(source: string, migrationProfile: MigrationProfile = {}) {
  const result = convertLua(source, { mode: "migration", migrationProfile, sourceName: "fixture.lua" });
  assert.equal(result.blocked, false, JSON.stringify(result.diagnostics));
  assert.ok(result.diagnostics.some(d => d.code === "LUA2TS_MIGRATION_DRAFT"));
  assert.deepEqual(checkMigrationEs2015(result.code, "fixture.ts"), []);
  return result.code;
}
function execute(code: string, ports: Record<string, unknown> = {}): any {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2015, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  runInNewContext(js, { exports, require: () => ports });
  return exports.default;
}
function original(name: string): string {
  return fs.readFileSync(new URL(`../../src/test/fixtures/migration/${name}.lua`, import.meta.url), "utf8");
}
function strictEs2015(code: string, ports: string): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lua2ts-migration-types-"));
  try {
    fs.writeFileSync(path.join(root, "output.ts"), code);
    fs.writeFileSync(path.join(root, "ports.ts"), ports);
    const program = ts.createProgram([path.join(root, "output.ts"), path.join(root, "ports.ts")], {
      strict: true, target: ts.ScriptTarget.ES2015, module: ts.ModuleKind.ES2015,
      moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2015.d.ts"], types: [], noEmit: true, skipLibCheck: true,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("original BaseMvcs emits an ordinary class, explicit imports and preserved comments", () => {
  const code = convert(original("BaseMvcs"), profile);
  assert.match(code, /export class BaseMvcs/);
  assert.match(code, /UserDefault.setStringForKey/);
  assert.match(code, /loadLocalData\(key:/);
  assert.match(code, /\/\/ 本地存储/);
  assert.doesNotMatch(code, /lua-runtime|luaGet|luaSet|readField|writeField|createBaseMvcsModule|declare /);
  strictEs2015(code, "export const UserDefault: any = {}; export const serialize: any = (v: any) => v; export const unserialize: any = (v: any) => v;");
  const saved = new Map();
  const Cls = execute(code, { UserDefault: { setStringForKey: (k: string, v: unknown) => saved.set(k, v), getStringForKey: (k: string, d: unknown) => saved.has(k) ? saved.get(k) : d }, serialize: (v: unknown) => v, unserialize: (v: unknown) => v });
  const model = new Cls(); model.ctor(); model.setClassName("BagModel"); model.saveLocalData("slot", 7);
  assert.equal(saved.get("BagModel_slot"), 7); assert.equal(model.loadLocalData("slot"), 7);
});

test("original BaseModel uses super, identity Map listeners, records and local try/catch", () => {
  const code = convert(original("BaseModel"), profile);
  assert.match(code, /extends BaseMvcs/); assert.match(code, /super.ctor\(\)/);
  assert.match(code, /__listeners\.set\(baseMvcs, true\)/); assert.match(code, /__listeners\.delete\(baseMvcs\)/);
  assert.match(code, /for \(const \[baseMvcs, _\] of this.__listeners\)/);
  assert.match(code, /Object.keys\(this._data\).length === 0/); assert.match(code, /try \{\s+this.patch\(\)/);
  strictEs2015(code, "export class BaseMvcs { ctor(): void {} getClassName(): string { return 'BaseModel'; } } export const ModelManager: any = {}; export const ServerManager: any = {}; export const specialize: any = (f: any, t: any) => f.bind(t);");
  class Base { ctor() {} getClassName() { return "BaseModel"; } }
  const Model = execute(code, { BaseMvcs: Base });
  const model = new Model(); model.ctor(); assert.equal(model.isEmpty(), true);
  const seen: unknown[] = [], target = { dispatchReflash: (name: string, data: unknown) => seen.push([name, data]) };
  model.addReflashListener(target); model.dispatchReflashEvent(42); assert.deepEqual(seen, [["BaseModel", 42]]);
  model.removeReflashListener(target); model.dispatchReflashEvent(99); assert.equal(seen.length, 1);
  model.patch = () => { throw new Error("original ignored error"); }; model.reflashData();
  const data = { nested: { old: 1 }, stale: true }, alias = data.nested;
  model.updateTableDataAuto(data, { nested: { fresh: 2 }, enabled: false });
  assert.equal(data.nested, alias); assert.equal((data.nested as any).fresh, 2); assert.equal((data as any).enabled, false);
});

test("Lua truthiness retains 0 and empty strings and evaluates short circuit operands once", () => {
  const code = convert('local count=0; local function bump() count=count+1; return count end; local a=0 or bump(); local b="" and bump(); local c=false and bump(); if 0 then count=count+10 end; return count');
  assert.equal(execute(code), 11);
});

test("map keys retain object identity and nil deletes the entry", () => {
  const code = convert('local t={}; local a={}; local b={}; t[a]=7; t[b]=8; t[a]=nil; return t[b]', { tables: { t: "map", a: "record", b: "record" } });
  assert.equal(execute(code), 8); assert.match(code, /t.delete\(a\)/);
});

test("array indices remain one based in Lua and deletion preserves slots", () => {
  const code = convert('local t={10,20,30}; t[1]=nil; local total=0; for k,v in pairs(t) do total=total+k+v end; return total');
  assert.equal(execute(code), 55); assert.match(code, /delete t\[\(1\) - 1\]/);
});

test("numeric loop bounds run once, in source order, with separate loop control", () => {
  const code = convert('local n=0; local function mark(v) n=n*10+v; return v end; for i=mark(1),mark(3),mark(1) do i=99 end; return n');
  assert.equal(execute(code), 131);
});

test("ipairs stops at the first deleted slot and preserves trailing comments", () => {
  const code = convert('local t={10,20,30}; t[2]=nil; local total=0; for k,v in ipairs(t) do total=total+v end; return total\n-- trailing note');
  assert.equal(execute(code), 10); assert.match(code, /\/\/ trailing note/);
});

test("self remains lexical in arrows and an explicitly shadowed self stays a parameter", () => {
  const code = convert('local V=class("V"); function V:ctor() self.value=5 end; function V:read() local f=function() return self.value end; local g=function(self) return self end; return f()+g(2) end; return V');
  const Cls = execute(code), value = new Cls(); value.ctor(); assert.equal(value.read(), 7);
});

test("dot callbacks are detached while colon calls bind the owner", () => {
  const source = 'local V=class("V"); function V:run() return Hooks.callback() end; function V:bound() return Hooks:callback() end; return V';
  const Cls = execute(convert(source, { globals: { Hooks: { from: "./ports" } } }), { Hooks: { callback(this: unknown) { return this; } } });
  const instance = new Cls(); assert.equal(instance.run(), undefined); assert.equal(instance.bound().callback instanceof Function, true);
});

test("ES2015 validator rejects newer source constructs even if tsc could downlevel them", () => {
  for (const code of ['const x = value?.x;', 'const x = value ?? 0;', 'const x = {...value};', 'async function f() { await work(); }', 'Object.entries(value);', 'value.padStart(2);', 'const x = 2 ** 3;', 'try { work(); } catch {}']) {
    assert.ok(checkMigrationEs2015(code, "output.ts").some(d => d.code === "LUA2TS_MIGRATION_ES2015"), code);
  }
  assert.deepEqual(checkMigrationEs2015('const m: Map<string, number> = new Map(); for (const [k,v] of m) { Math.pow(v, 2); }', "output.ts"), []);
});

test("unknown imports, ambiguous tables, dynamic require, observed pcall and unknown varargs block output", () => {
  for (const source of ['return Missing.value', 'local t={}; return t', 'return require("game.model."..name)', 'return pcall(function() return 7 end)', 'local V=class("V"); function V:ctor(...) end; return V', 'local V=class("V"); function V:ctor() end; return V.new()']) {
    const result = convertLua(source, { mode: "migration", includeBlockedPreview: true });
    assert.equal(result.blocked, true, source); assert.equal(result.code, ""); assert.ok(result.previewCode); assert.ok(result.diagnostics.some(d => d.severity === "error"));
  }
});

test("literal module contracts become imports without evaluating Lua loaders", () => {
  const code = convert('local Util=require("game.util"); return Util', { modules: { "game.util": { from: "./Util", imported: "default" } } });
  assert.match(code, /import module from "\.\/Util"/); assert.doesNotMatch(code, /\brequire\(/);
});

test("invalid profile fields and injected type statements are rejected", () => {
  for (const value of [[], { table: {} }, { globals: { A: { from: "x", bad: true } } }, { tables: { t: "auto" } }, { types: { t: "any; sideEffect()" } }]) assert.throws(() => validateMigrationProfile(value));
});

test("migration CLI publishes drafts without a runtime and protects manual edits", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lua2ts-migration-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "input.lua"), 'local V=class("V"); function V:run() return 0 end; return V');
  fs.writeFileSync(path.join(root, "profile.json"), '{}');
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const args = [cli, "input.lua", "--mode", "migration", "--migration-profile", "profile.json", "-o", "output.ts", "--report", "report.json"];
  const run = () => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", windowsHide: true });
  const first = run(); assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(fs.existsSync(path.join(root, "lua-runtime.ts")), false);
  const report = JSON.parse(fs.readFileSync(path.join(root, "report.json"), "utf8"));
  assert.equal(report.files[0].draft, true); assert.equal(report.published, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "output.ts.lua2ts-manifest.json"), "utf8"));
  assert.ok(JSON.stringify(manifest).includes("profile.json"));
  fs.appendFileSync(path.join(root, "output.ts"), "// manual\n");
  const second = run(); assert.equal(second.status, 2); assert.match(second.stderr, /LUA2TS_OUTPUT_PROTECTED/);
  assert.match(fs.readFileSync(path.join(root, "output.ts"), "utf8"), /\/\/ manual/);
});
