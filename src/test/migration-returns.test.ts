import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { convertLua } from "../converter.js";
import { validateMigrationProfile } from "../migration.js";
import type { MigrationProfile } from "../types.js";
import { observeLua, type Value } from "./differential-harness.js";

const profile: MigrationProfile = { globals: { Count: { from: "./ports" } }, tables: { items: "array", t: "array" } };
const cases: Array<{ name: string; source: string }> = [
  { name: "ordinary single result", source: "local function f() return 7 end; return f()" },
  { name: "tuple result and trailing nils", source: "local function f() return 1,nil,3,nil end; return f()" },
  { name: "tuple destructuring", source: "local function f() return 1,2 end; local a,b=f(); return a,b" },
  { name: "scalar contraction", source: "local function f() return 1,2 end; local a=f(); return a" },
  { name: "parentheses contract and pad", source: "local function f() return 1,2 end; local a,b=(f()); return a,b" },
  { name: "callee parentheses do not contract", source: "local function f() return 1,2 end; local a,b=(f)(); return a,b" },
  { name: "nested comment parentheses", source: "local function f() return 1,2 end; return Count((( --[[ ignored () ]] f())))" },
  { name: "only last assignment expression expands", source: "local function f() return 1,2 end; local a,b,c=f(),f(); return a,b,c" },
  { name: "missing results pad nil", source: "local function f() return 1,2 end; local a,b,c,d=f(); return a,b,c,d" },
  { name: "extra tuple results truncate", source: "local function f() return 1,2,3 end; local a,b=f(); return a,b" },
  { name: "tail argument expansion", source: "local function f() return 2,3 end; local function g(a,b,c) return a,b,c end; return g(1,f())" },
  { name: "non-tail arguments contract", source: "local function f() return 1,2 end; local function g(a,b) return a,b end; return g(f(),9)" },
  { name: "parenthesized arguments contract", source: "local function f() return 1,2 end; return Count((f()))" },
  { name: "zero differs from one nil", source: "local function z() return end; local function n() return nil end; return Count(z()),Count(n()),Count((z()))" },
  { name: "mixed zero and one results", source: "local function f(x) if x then return nil end end; return Count(f(false)),Count(f(true))" },
  { name: "mixed zero and tuple results", source: "local function f(x) if x then return 7,8 end end; return Count(f(false)),Count(f(true))" },
  { name: "branch tuples retain their counts", source: "local function f(x) if x then return 1 else return 2,3 end end; return Count(f(true)),Count(f(false))" },
  { name: "bare returns in tuple functions", source: "local function f(x) if x then return end; return 2,3 end; return Count(f(true)),Count(f(false))" },
  { name: "tail forwarding", source: "local function f() return 1,nil,3 end; local function g() return f() end; return g()" },
  { name: "return lists expand only the tail", source: "local function f() return 1,2 end; return f(),9,f()" },
  { name: "void tail retains prefix and effects", source: "local n=0; local function z() n=n+1 end; local function f() return 7,z() end; local a=f(); return a,n,Count(f())" },
  { name: "nested returns do not classify the outer function", source: "local function f() local function g() return 1,2 end end; return Count(f())" },
  { name: "parallel values are saved before writes", source: "local a,b=1,2; a,b=b,a; return a,b" },
  { name: "duplicate local destinations write right to left", source: "local a=0; a,a=1,2; return a" },
  { name: "excess initializers still execute", source: "local n=0; local function f() n=n+1; return 8,9 end; local a=3,f(); return a,n" },
  { name: "RHS snapshot precedes later calls", source: "local n=1; local function f() n=2; return 7,8 end; local a,b,c=n,f(); return a,b,c,n" },
  { name: "normal returned arrays stay single values", source: "local function f() return {4,5} end; local items=f(); return Count(f()),items[1],items[2]" },
  { name: "array list tails expand tuples", source: "local function f() return 4,5 end; local t={1,f()}; return t[1],t[2],t[3]" },
  { name: "non-tail array elements contract", source: "local function f() return 4,5 end; local t={f(),9}; return t[1],t[2]" },
  { name: "anonymous local functions", source: "local f=function() return 6,7 end; local a,b=f(); return a,b" },
  { name: "lexically shadowed functions keep separate counts", source: "local function f() return 1,2 end; local n; do local function f() return 3 end; n=Count(f()) end; return n,Count(f())" },
  { name: "short circuit yields a scalar", source: "local function f() return 7,8 end; return Count(true and f()),Count(false or f())" },
  { name: "string-call syntax expands", source: 'local function f(x) return x,2 end; return f "value"' },
  { name: "table-call syntax remains one argument", source: 'local function f(x) return Count(x),9 end; return f {7}' },
];
function convert(source: string, p = profile): string {
  const result = convertLua(source, { mode: "migration", migrationProfile: p, sourceName: "returns.lua" });
  assert.equal(result.blocked, false, JSON.stringify(result.diagnostics));
  return result.code;
}
function execute(code: string, ports: Record<string, unknown> = { Count: (...values: unknown[]) => values.length }): any {
  const exports: Record<string, unknown> = {};
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2015, module: ts.ModuleKind.CommonJS } }).outputText;
  runInNewContext(js, { exports, require: () => ports });
  return exports.default;
}
function encoded(value: any): Value {
  return value == null ? { type: "nil" } : { type: typeof value, value: typeof value === "string" ? Buffer.from(value).toString("hex") : value };
}
for (const fixture of cases) test("migration return oracle: " + fixture.name, () => {
  const code = convert(fixture.source);
  const original = observeLua(fixture.source, undefined, 'Count=function(...) return select("#",...) end');
  assert.equal(original.status, "return");
  const ast = ts.createSourceFile("output.ts", code, ts.ScriptTarget.ES2015, true);
  const exportNode = ast.statements.find(ts.isExportAssignment)!;
  const value = execute(code);
  const actual = ts.isArrayLiteralExpression(exportNode.expression) ? Array.from(value, encoded) : [encoded(value)];
  assert.deepEqual(actual, original.values, code);
});

test("migration tuple output passes strict ES2015 type checking", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "migration-returns-"));
  try {
    const files = cases.map((fixture, i) => {
      const file = path.join(root, `case${i}.ts`); fs.writeFileSync(file, convert(fixture.source)); return file;
    });
    fs.writeFileSync(path.join(root, "ports.ts"), "export function Count(...values: any[]): number { return values.length; }");
    const program = ts.createProgram(files, { strict: true, noEmit: true, target: ts.ScriptTarget.ES2015,
      module: ts.ModuleKind.ES2015, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2015.d.ts"], types: [], skipLibCheck: true });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("class receiver return contracts generate BaseView-style tuple destructuring", () => {
  const code = convert('local V=class("V"); function V:getBgName() return nil,nil,nil,nil,nil,nil end; function V:read() local bg,color,b,c,s,h=self:getBgName(); return bg,color,b,c,s,h end; return V');
  assert.match(code, /getBgName\(\): \[any, any, any, any, any, any\]/);
  assert.match(code, /let \[bg, color, b, c, s, h\] = this.getBgName\(\)/);
  const V = execute(code); assert.deepEqual(Array.from(new V().read()), Array(6).fill(undefined));
  assert.doesNotMatch(code, /lua-runtime|Array\.isArray|luaMultiple/);
});

test("external tuples are declared separately from single returned arrays", () => {
  const p: MigrationProfile = { globals: { f: { from: "./ports" } }, returns: { f: 2 } };
  const code = convert('local a,b=f(); return a,b,f()', p);
  assert.deepEqual(Array.from(execute(code, { f: () => [4, 5] })), [4, 5, 4, 5]);
  const single = convert('return f()', { globals: p.globals });
  assert.match(single, /export default f\(\)/);
});

test("unknown counts, mutable tuple methods and unsupported addresses remain blocked", () => {
  for (const source of [
    'local function f(g) return g() end; return f',
    'local f=function() return 1,2 end; f=Other; local a,b=f(); return a',
    'local V=class("V"); function V:f() return 1,2 end; V.f=Other; function V:g() local a,b=self:f(); return a end; return V',
    'local t={}; t[1],t[2]=1,2; return t',
    'local function z() return end; return type(z())',
    'local function f(g) return g()+1 end; return f',
  ]) assert.equal(convertLua(source, { mode: "migration", migrationProfile: profile }).blocked, true, source);
  for (const counts of [-1, 1.5, [], [0, -1], "tuple"]) assert.throws(() => validateMigrationProfile({ returns: { f: counts } }));
});

test("writes to imported methods invalidate the implicit scalar port contract", () => {
  const result = convertLua('Hooks.f=function() return 1,2 end; local a,b=Hooks.f(); return a,b', {
    mode: "migration", migrationProfile: { globals: { Hooks: { from: "./ports" } } },
  });
  assert.equal(result.blocked, true);
  assert.ok(result.diagnostics.some(d => d.code === "LUA2TS_MIGRATION_RETURN_CONTRACT"));
});

test("known super methods forward tuples without contracting them", () => {
  const code = convert('local A=class("A"); function A:pair() return 4,5 end; local C=class("C",A); function C:read() local a,b=C.super.pair(self); return a,b end; return C');
  assert.match(code, /let \[a, b\] = super.pair\(\)/);
  const C = execute(code); assert.deepEqual(Array.from(new C().read()), [4, 5]);
});

test("anonymous callbacks have their own return type contract", () => {
  const code = convert('local V=class("V"); function V:read() local f=function() return 7 end; return f(),8 end; return V', {
    types: { "V.read.return": "[number, number]", "f.return": "number" },
  });
  assert.match(code, /\(\): number =>/);
  const V = execute(code); assert.deepEqual(Array.from(new V().read()), [7, 8]);
});

test("overrides with different counts require a common tuple contract", () => {
  const source = 'local A=class("A"); function A:pair() return 1,2 end; function A:read() local a,b=self:pair(); return a,b end; local C=class("C",A); function C:pair() return 7 end; return C';
  const blocked = convertLua(source, { mode: "migration" });
  assert.equal(blocked.blocked, true);
  assert.ok(blocked.diagnostics.some(d => d.code === "LUA2TS_MIGRATION_RETURN_CONTRACT" && d.message.includes("Override")));
  const code = convert(source, { returns: { "A.pair": [1, 2], "C.pair": [1, 2] } });
  const C = execute(code); assert.deepEqual(Array.from(new C().read()), [7, undefined]);
});
