import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLASS_CONTRACT } from "../class-contract.js";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));

function fixture(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lua2ts-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(cwd: string, ...args: string[]): void {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.error?.message ?? `${result.stdout}\n${result.stderr}`);
}

test("file output appends .ts beside a relative input and preserves the source", (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "source files"));
  const input = path.join(root, "source files", "view.lua");
  const source = "return 42\n";
  fs.writeFileSync(input, source);

  run(root, path.join("source files", "view.lua"));

  assert.match(fs.readFileSync(`${input}.ts`, "utf8"), /export default 42/);
  assert.ok(fs.existsSync(path.join(root, "source files", "lua-runtime.ts")));
  assert.equal(fs.readFileSync(input, "utf8"), source);
  assert.equal(fs.existsSync(path.join(root, "view.lua.ts")), false);
});

test("directory output appends ts and preserves nested paths with a trailing separator", (t) => {
  const root = fixture(t);
  const input = path.join(root, "lua-source");
  fs.mkdirSync(path.join(input, "sub"), { recursive: true });
  fs.writeFileSync(path.join(input, "sub", "view.LUA"), "return 42\n");
  fs.writeFileSync(path.join(input, "notes.txt"), "ignored");

  run(root, `${input}${path.sep}`);

  assert.match(fs.readFileSync(path.join(`${input}ts`, "sub", "view.LUA.ts"), "utf8"), /export default 42/);
  assert.ok(fs.existsSync(path.join(`${input}ts`, "sub", "lua-runtime.ts")));
  assert.equal(fs.existsSync(path.join(`${input}ts`, "notes.txt.ts")), false);
  assert.equal(fs.existsSync(path.join(input, "sub", "view.LUA.ts")), false);
});

test("empty input directories still produce an output directory", (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "empty"));

  run(root, "empty");

  assert.ok(fs.statSync(path.join(root, "emptyts")).isDirectory());
});

test("explicit output paths override the default suffix", (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "input.lua"), "return 42\n");

  run(root, "input.lua", "-o", path.join("custom", "result.ts"));

  assert.match(fs.readFileSync(path.join(root, "custom", "result.ts"), "utf8"), /export default 42/);
  assert.equal(fs.existsSync(path.join(root, "input.lua.ts")), false);
});

test("analyze command creates a database and updates it without converting sources", (t) => {
  const root = fixture(t);
  const input = path.join(root, "source");
  fs.mkdirSync(input);
  fs.writeFileSync(path.join(input, "main.lua"), "Global = 1");

  run(root, "analyze", input);
  const db = path.join(input, "lua-analysis.json");
  assert.equal(JSON.parse(fs.readFileSync(db, "utf8")).globals[0].name, "Global");
  assert.equal(fs.existsSync(`${input}ts`), false);
  fs.writeFileSync(path.join(input, "main.lua"), "Updated = 2");
  run(root, "analyze", input);
  assert.equal(JSON.parse(fs.readFileSync(db, "utf8")).globals[0].name, "Updated");
});

test("analyze CLI validates options and reports parse failures while writing diagnostics", (t) => {
  const root = fixture(t);
  const missing = spawnSync(process.execPath, [cli, "analyze", root, "--db"], { encoding: "utf8" });
  assert.equal(missing.status, 2, missing.error?.message);
  assert.match(missing.stderr, /Missing value/);
  fs.writeFileSync(path.join(root, "broken.lua"), "function (");
  const result = spawnSync(process.execPath, [cli, "analyze", root], { encoding: "utf8" });
  assert.equal(result.status, 1, result.error?.message);
  const db = JSON.parse(fs.readFileSync(path.join(root, "lua-analysis.json"), "utf8"));
  assert.equal(db.files["broken.lua"].diagnostics[0].code, "LUA_ANALYSIS_PARSE_ERROR");
});

test("query CLI discovers its database and supports root-relative paths, JSON, and transitive dependencies", (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "sub/main.lua"), 'require("provider"); return Shared');
  fs.writeFileSync(path.join(root, "provider.lua"), 'require("deep"); Shared = 1');
  fs.writeFileSync(path.join(root, "deep.lua"), "return {}");
  run(root, "analyze", root);
  const result = spawnSync(process.execPath, [cli, "query", "sub/main.lua", "--json"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const direct = JSON.parse(result.stdout);
  assert.equal(direct.file, "sub/main.lua");
  assert.deepEqual(direct.files.map((file: { file: string }) => file.file), ["provider.lua"]);
  const db = path.join(root, "lua-analysis.json");
  const recursive = spawnSync(process.execPath, [cli, "query", "sub/main.lua", "--db", db, "--transitive", "--no-builtins", "--json"], { encoding: "utf8" });
  assert.equal(recursive.status, 0, recursive.stderr);
  const transitive = JSON.parse(recursive.stdout);
  assert.deepEqual(transitive.files.map((file: { file: string }) => file.file), ["provider.lua", "deep.lua"]);
  assert.deepEqual(transitive.globals.map((global: { name: string }) => global.name), ["Shared"]);
  const text = spawnSync(process.execPath, [cli, "query", "sub/main.lua", "--db", db], { encoding: "utf8" });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Global dependencies/);
  assert.match(text.stdout, /Shared/);
  assert.match(text.stdout, /File dependencies/);
});

test("query CLI rejects missing options/files and surfaces incomplete analysis without modifying the database", (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "main.lua"), "return External");
  run(root, "analyze", root);
  const db = path.join(root, "lua-analysis.json");
  const original = fs.readFileSync(db, "utf8");
  for (const args of [["main.lua", "--db"], ["missing.lua", "--db", db], ["main.lua", "--unknown"]]) {
    const result = spawnSync(process.execPath, [cli, "query", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
  }
  assert.equal(fs.readFileSync(db, "utf8"), original);
  const modified = JSON.parse(original);
  modified.files["main.lua"].diagnostics.push({ severity: "error", code: "INCOMPLETE", message: "Test incomplete analysis" });
  fs.writeFileSync(db, JSON.stringify(modified));
  const incomplete = spawnSync(process.execPath, [cli, "query", "main.lua", "--db", db, "--json"], { encoding: "utf8" });
  assert.equal(incomplete.status, 1, incomplete.stderr);
  assert.equal(JSON.parse(incomplete.stdout).diagnostics[0].code, "INCOMPLETE");
});

test("analyze progress writes to stderr, supports opt-out, and does not change database contents", (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "main.lua"), "return External");
  const first = spawnSync(process.execPath, [cli, "analyze", root, "--progress"], { encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /Files \[=+\] 100% 1\/1/);
  assert.match(first.stderr, /main.lua/);
  assert.match(first.stderr, /Writing analysis database/);
  assert.match(first.stderr, /Analysis complete: 1\/1 files/);
  assert.equal(first.stdout.includes("Files ["), false);
  assert.equal(first.stderr.includes("\x1b"), false);
  const db = path.join(root, "lua-analysis.json");
  const original = fs.readFileSync(db, "utf8");
  const reused = spawnSync(process.execPath, [cli, "analyze", root, "--progress"], { encoding: "utf8" });
  assert.equal(reused.status, 0, reused.stderr);
  assert.match(reused.stderr, /parsed 0, reused 1/);
  for (const args of [[], ["--progress", "--no-progress"]]) {
    const result = spawnSync(process.execPath, [cli, "analyze", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  }
  assert.equal(fs.readFileSync(db, "utf8"), original);
});

test("analyze CLI successfully indexes compatibility files and reports their parser modes", (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "break.lua"), "repeat if Stop then break; end until true\nResult = External");
  fs.writeFileSync(path.join(root, "jit.lua"), "local num = 0ULL\nResult2 = External2");
  const result = spawnSync(process.execPath, [cli, "analyze", root, "--no-progress"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Compatibility: 2 file\(s\)/);
  assert.match(result.stdout, /Diagnostics: 0 errors, 0 warnings/);
  const database = JSON.parse(fs.readFileSync(path.join(root, "lua-analysis.json"), "utf8"));
  assert.equal(database.files["break.lua"].parseMode, "5.2");
  assert.equal(database.files["jit.lua"].parseMode, "LuaJIT");
});

function command(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

test("blocked directory conversion publishes no partial TS/runtime batch and records Lua diagnostics", t => {
  const root = fixture(t);
  const input = path.join(root, "lua");
  fs.mkdirSync(input);
  fs.writeFileSync(path.join(input, "a.lua"), "return 1");
  fs.writeFileSync(path.join(input, "b.lua"), "local function read(t) return t[{}] end; return read({})");
  const report = path.join(root, "report.json");
  const result = command(root, input, "--report", report);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /no TypeScript\/runtime artifacts published/);
  const output = `${input}ts`;
  assert.equal(fs.existsSync(path.join(output, "a.lua.ts")), false);
  assert.equal(fs.existsSync(path.join(output, "lua-runtime.ts")), false);
  const data = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(data.published, false);
  assert.ok(data.files[1].diagnostics.some((d: any) => d.severity === "error" && d.sourceName === "b.lua" && d.line === 1 && d.column > 0));
  // The same manifest owns the failure report, so a fixed rerun can update it.
  fs.writeFileSync(path.join(input, "b.lua"), "return 2");
  run(root, input, "--report", report);
  assert.equal(JSON.parse(fs.readFileSync(report, "utf8")).published, true);
});

test("blocked and parse-failed reruns preserve the previous successful outputs", t => {
  const root = fixture(t);
  const input = path.join(root, "input.lua");
  fs.writeFileSync(input, "return 1");
  run(root, input);
  const generated = fs.readFileSync(`${input}.ts`);
  const runtime = fs.readFileSync(path.join(root, "lua-runtime.ts"));
  for (const source of ["setfenv(1,{}); return 2", "function ("]) {
    fs.writeFileSync(input, source);
    assert.equal(command(root, input).status, 1);
    assert.deepEqual(fs.readFileSync(`${input}.ts`), generated);
    assert.deepEqual(fs.readFileSync(path.join(root, "lua-runtime.ts")), runtime);
  }
});

test("only unchanged owned outputs can be updated; identical runs leave mtimes unchanged", t => {
  const root = fixture(t);
  const input = path.join(root, "input.lua");
  fs.writeFileSync(input, "return 1");
  run(root, input);
  const output = `${input}.ts`;
  const manifest = `${output}.lua2ts-manifest.json`;
  const times = [output, manifest, path.join(root, "lua-runtime.ts")].map(file => fs.statSync(file).mtimeMs);
  run(root, input);
  assert.deepEqual([output, manifest, path.join(root, "lua-runtime.ts")].map(file => fs.statSync(file).mtimeMs), times);
  fs.writeFileSync(input, "return 2");
  run(root, input);
  assert.match(fs.readFileSync(output, "utf8"), /export default 2/);
  fs.appendFileSync(output, "\n// human edit\n");
  const before = fs.readFileSync(output);
  assert.equal(command(root, input).status, 2);
  assert.deepEqual(fs.readFileSync(output), before);
});

test("manual files, runtime changes, and report collisions fail before any code is written", t => {
  const root = fixture(t);
  const input = path.join(root, "input.lua");
  const output = `${input}.ts`;
  fs.writeFileSync(input, "return 1");
  fs.writeFileSync(output, "// manual");
  assert.equal(command(root, input).status, 2);
  assert.equal(fs.readFileSync(output, "utf8"), "// manual");
  fs.unlinkSync(output);
  fs.writeFileSync(path.join(root, "lua-runtime.ts"), "// custom runtime");
  assert.equal(command(root, input).status, 2);
  assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(path.join(root, "lua-runtime.ts"));
  assert.equal(command(root, input, "--report", output).status, 2);
  assert.equal(fs.existsSync(output), false);
  fs.writeFileSync(path.join(root, "report.json"), "manual report");
  assert.equal(command(root, input, "--report", "report.json").status, 2);
  assert.equal(fs.existsSync(output), false);
});

test("input aliases, hardlinks, directory overlap and invalid manifests are protected", t => {
  const root = fixture(t);
  const input = path.join(root, "input.lua");
  fs.writeFileSync(input, "return 1");
  assert.equal(command(root, input, "-o", input).status, 2);
  assert.equal(command(root, input, "--report", input).status, 2);
  const output = path.join(root, "alias.ts");
  fs.linkSync(input, output);
  assert.equal(command(root, input, "-o", output).status, 2);
  assert.equal(fs.readFileSync(input, "utf8"), "return 1");
  fs.unlinkSync(output);
  assert.equal(command(root, root, "-o", path.join(root, "nested-output")).status, 2);
  fs.writeFileSync(`${input}.ts.lua2ts-manifest.json`, "{}");
  assert.equal(command(root, input).status, 2);
  assert.equal(fs.existsSync(`${input}.ts`), false);
});

test("output junction/symlink ancestors cannot redirect publication", t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "real"));
  fs.symlinkSync(path.join(root, "real"), path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(root, "input.lua"), "return 1");
  const result = command(root, "input.lua", "-o", path.join(root, "link", "out.ts"));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(fs.existsSync(path.join(root, "real", "out.ts")), false);
});

test("two single-file conversions reuse an identical runtime without claiming ownership", t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "a.lua"), "return 1");
  fs.writeFileSync(path.join(root, "b.lua"), "return 2");
  run(root, "a.lua");
  run(root, "b.lua");
  const data = JSON.parse(fs.readFileSync(path.join(root, "b.lua.ts.lua2ts-manifest.json"), "utf8"));
  const runtime = Object.values(data.artifacts).find((entry: any) => entry.role === "runtime") as any;
  assert.equal(runtime.owned, false);
});

test("syntax previews and missing option values fail explicitly", t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "input.lua"), "return 1");
  assert.equal(command(root, "input.lua", "--mode", "syntax").status, 1);
  for (const option of ["-o", "--report", "--mode"]) assert.equal(command(root, "input.lua", option).status, 2);
  assert.equal(fs.existsSync(path.join(root, "input.lua.ts")), false);
});

test("verified lexical closures publish normally and still respect coverage protection", t => {
  const root = fixture(t);
  const input = path.join(root, "scope.lua");
  fs.writeFileSync(input, "local x=1; local f=function() return x end; local x=2; return f()");
  run(root, input, "--report", "scope-report.json");
  const report = JSON.parse(fs.readFileSync(path.join(root, "scope-report.json"), "utf8"));
  assert.equal(report.published, true);
  assert.equal(report.files[0].blocked, false);
  assert.deepEqual(report.files[0].diagnostics, []);
  fs.appendFileSync(`${input}.ts`, "\n// user edit\n");
  const edited = fs.readFileSync(`${input}.ts`);
  assert.equal(command(root, input).status, 2);
  assert.deepEqual(fs.readFileSync(`${input}.ts`), edited);
  fs.writeFileSync(input, "local t={}; return #t");
  assert.equal(command(root, input).status, 1);
  assert.deepEqual(fs.readFileSync(`${input}.ts`), edited);
});

test("verified multiple results publish normally and unknown table bases preserve prior artifacts", t => {
  const root = fixture(t);
  const input = path.join(root, "multi.lua");
  fs.writeFileSync(input, "local function f() return 1,nil,3 end; local t={f()}; return unpack(t,1,3)");
  run(root, input, "--report", "multi-report.json");
  const report = JSON.parse(fs.readFileSync(path.join(root, "multi-report.json"), "utf8"));
  assert.equal(report.published, true);
  assert.equal(report.files[0].blocked, false);
  const before = fs.readFileSync(`${input}.ts`);
  fs.writeFileSync(input, "local function f(t) return t.tag end; return f({})");
  assert.equal(command(root, input).status, 1);
  assert.deepEqual(fs.readFileSync(`${input}.ts`), before);
  fs.writeFileSync(input, "return 1,2");
  fs.appendFileSync(`${input}.ts`, "\n// manual edit\n");
  const edited = fs.readFileSync(`${input}.ts`);
  assert.equal(command(root, input).status, 2);
  assert.deepEqual(fs.readFileSync(`${input}.ts`), edited);
});

test("verified typed table keys publish while remaining table blockers and manual edits stay protected", t => {
  const root = fixture(t);
  const input = path.join(root, "tables.lua");
  fs.writeFileSync(input, 'local key={}; local t={[1]=7,["1"]=9,[key]=true}; t.tag=t[key]; return t[1],t["1"],t.tag');
  assert.equal(command(root, input).status, 0);
  const output = `${input}.ts`;
  const runtime = path.join(root, "lua-runtime.ts");
  const before = fs.readFileSync(output);
  const runtimeBefore = fs.readFileSync(runtime);
  assert.match(before.toString(), /luaGet\(t, "tag"\)/);
  assert.match(before.toString(), /luaSet\(t, "tag",/);
  fs.writeFileSync(input, "local t={child={}}; return t.child.tag");
  assert.equal(command(root, input).status, 1);
  assert.deepEqual(fs.readFileSync(output), before);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
  fs.writeFileSync(input, 'local t={[false]=1}; return t[false]');
  fs.appendFileSync(output, "\n// manual table edit\n");
  const edited = fs.readFileSync(output);
  assert.equal(command(root, input).status, 2);
  assert.deepEqual(fs.readFileSync(output), edited);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
});

test("verified self methods publish while method blockers and coverage protection retain previous outputs", t => {
  const root = fixture(t);
  const input = path.join(root, "methods.lua");
  const report = path.join(root, "methods-report.json");
  fs.writeFileSync(input, 'local t={value=7}; function t:m() return self.value end; return t:m(),t.m(t)');
  assert.equal(command(root, input, "--report", report).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(report, "utf8")).published, true);
  const output = `${input}.ts`;
  const runtime = path.join(root, "lua-runtime.ts");
  const before = fs.readFileSync(output);
  const runtimeBefore = fs.readFileSync(runtime);
  assert.match(before.toString(), /luaMethodCall\(t, "m",/);
  assert.doesNotMatch(before.toString(), /\bthis\b|\.prototype/);
  fs.writeFileSync(input, 'local t={}; function t:m() return self:m() end; return t:m()');
  assert.equal(command(root, input, "--report", report).status, 1);
  const failure = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(failure.published, false);
  assert.ok(failure.files[0].diagnostics.some((d: any) => d.code === "LUA2TS_CALL_RESULTS_UNSUPPORTED"));
  assert.deepEqual(fs.readFileSync(output), before);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
  fs.writeFileSync(input, 'local t={}; function t.m(v) return v end; return t.m(9)');
  fs.appendFileSync(output, "\n// manual method edit\n");
  const edited = fs.readFileSync(output);
  assert.equal(command(root, input).status, 2);
  assert.deepEqual(fs.readFileSync(output), edited);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
});

test("explicit class contract publishes while unsupported class branches and manual edits stay protected", t => {
  const root = fixture(t);
  const input = path.join(root, "classes.lua");
  const report = path.join(root, "class-report.json");
  fs.writeFileSync(input, 'local A={a=7}; local B={b=9}; local C=class("C",A,B,function() return {tag=2} end); local x=C.new(); return x.a,x.b,x.tag');
  assert.equal(command(root, input).status, 1, "A global name alone never selects a class contract");
  assert.equal(command(root, input, "--class-contract", "unknown").status, 2);
  assert.equal(command(root, input, "--class-contract").status, 2);
  assert.equal(fs.existsSync(`${input}.ts`), false);
  const args = [input, "--class-contract", CLASS_CONTRACT, "--report", report];
  assert.equal(command(root, ...args).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(report, "utf8")).files[0].classContract, CLASS_CONTRACT);
  const output = `${input}.ts`;
  const runtime = path.join(root, "lua-runtime.ts");
  const before = fs.readFileSync(output);
  const runtimeBefore = fs.readFileSync(runtime);
  assert.match(before.toString(), /"C", A, B,/);
  assert.doesNotMatch(before.toString(), /\.prototype|\bextends\b/);
  fs.writeFileSync(input, 'return class("C",{[".isclass"]=true})');
  assert.equal(command(root, ...args).status, 1);
  assert.equal(JSON.parse(fs.readFileSync(report, "utf8")).published, false);
  assert.deepEqual(fs.readFileSync(output), before);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
  fs.writeFileSync(input, 'local C=class("C"); return C.new()');
  fs.appendFileSync(output, "\n// manual class edit\n");
  const edited = fs.readFileSync(output);
  assert.equal(command(root, ...args).status, 2);
  assert.deepEqual(fs.readFileSync(output), edited);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
});

test("class dispatch publication preserves previous outputs on recursion, unknown dispatch and manual edits", t => {
  const root = fixture(t);
  const input = path.join(root, "class-dispatch.lua");
  const report = path.join(root, "class-dispatch-report.json");
  const args = [input, "--class-contract", CLASS_CONTRACT, "--report", report];
  const source = 'local D=class("D"); function D:ctor(v) self.tag=v end; local A=class("A"); function A:ctor(v) local other=D.new(v); self.tag=other.tag end; local C=class("C",A); function C:ctor(v) C.super.ctor(self,v) end; return C.new(7).tag';
  fs.writeFileSync(input, source);
  assert.equal(command(root, ...args).status, 0);
  const output = `${input}.ts`;
  const runtime = path.join(root, "lua-runtime.ts");
  const before = fs.readFileSync(output);
  const runtimeBefore = fs.readFileSync(runtime);
  assert.equal(command(root, ...args).status, 0, "Identical verified input can be safely regenerated");
  assert.deepEqual(fs.readFileSync(output), before);
  for (const blocked of [
    'local A=class("A"); local B=class("B"); function A:ctor() B.new() end; function B:ctor() A.new() end; return A.new()',
    'local C=class("C"); local function get() return C end; function C:ctor() get().new() end; return C.new()',
  ]) {
    fs.writeFileSync(input, blocked);
    assert.equal(command(root, ...args).status, 1);
    const result = JSON.parse(fs.readFileSync(report, "utf8"));
    assert.equal(result.published, false);
    assert.ok(result.files[0].diagnostics.some((d: any) => d.code === "LUA2TS_CALL_RESULTS_UNSUPPORTED" && d.line && d.column));
    assert.deepEqual(fs.readFileSync(output), before);
    assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
  }
  fs.writeFileSync(input, source);
  fs.appendFileSync(output, "\n// manual dispatch edit\n");
  const edited = fs.readFileSync(output);
  assert.equal(command(root, ...args).status, 2);
  assert.deepEqual(fs.readFileSync(output), edited);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
});
