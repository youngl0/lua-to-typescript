import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { runInNewContext } from "node:vm";
import { convertLua } from "../converter.js";
import { RUNTIME_SOURCE } from "../runtime-source.js";
import type { ConvertOptions } from "../types.js";
import { CLASS_CONTRACT } from "../class-contract.js";

// Legacy emitter tests exercise explicitly requested previews, not publishable output.
function previewLua(source: string, options: ConvertOptions) {
  const result = convertLua(source, { ...options, includeBlockedPreview: true });
  return { ...result, code: result.previewCode ?? result.code };
}

test("padded Lua decimals preserve decimal values and valid TypeScript", () => {
  for (const mode of ["syntax", "compatible"] as const) {
    const observed = executeConverted('local a,b,c,d,e,f = 030,080,000,000.5,0003e2,0xff\nreturn {a,b,c,d,e,f}', mode);
    assert.deepEqual(Array.from({length:6},(_,i)=>observed[i+1]),[30,80,0,.5,300,255]);
  }
});

test("blocks unselected class contracts and unknown table bases", () => {
  const result = convertLua(`local V = class("V", Base, Events, function() return Node:create() end)
function V:listen(target, callback) self.listeners[target] = callback end
return V`, { mode: "compatible" });
  assert.ok(result.diagnostics.some(item => item.code === "LUA2TS_CLASS_UNSUPPORTED" && item.line === 1));
  assert.ok(result.diagnostics.some(item => item.code === "LUA2TS_TABLE_BASE_UNSUPPORTED" && item.line === 2));
  assert.equal(result.blocked, true);
  assert.equal(result.code, "");
  const safe = convertLua(`local t = {}\nt[1] = true\nt["name"] = false`, { mode: "compatible" });
  assert.equal(safe.blocked, false, "Verified plain numeric and named-key tables are supported");
});

function assertValidTypeScript(code: string): void {
  const result = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.deepEqual(result.diagnostics ?? [], []);
}

test("JavaScript-style output infers runtime results and keeps dynamic slot annotations", () => {
  const result = convertLua('local function collect(v,...) return {v,...} end; local t=collect(1,nil,3); local item=t[1]; local plain={1,2}; local scalar=1; scalar=false; return item,scalar,plain[2]', { mode: "compatible" });
  assert.equal(result.blocked, false, JSON.stringify(result.diagnostics));
  assert.match(result.code, /let t = luaFirst\(/);
  assert.match(result.code, /let item = luaGet\(/);
  assert.match(result.code, /let plain = luaTable\(/);
  assert.match(result.code, /let scalar: any = 1/);
  assert.match(result.code, /\(v: any = undefined, \.\.\.luaArgs: any\[\]\) =>/);
  assert.match(result.code, /luaTable\(\[\(\) => \(\{ kind: "value", value: v \}\)\], \(\) => luaValues\(\[luaMulti\(luaArgs\)\]\)\)/);
  assert.doesNotMatch(result.code, /as const|\.map\(/);
});

test("verified table methods emit lexical self parameters and explicit receiver calls", () => {
  const source = 'local t={}; function t:m(v) local self=self; return self,v end; return t:m(7),t.m(t,9)';
  const result = convertLua(source, { mode: "compatible", sourceName: "method.lua" });
  assert.equal(result.blocked, false, JSON.stringify(result.diagnostics));
  assert.match(result.code, /luaSet\(t, "m", \(self: any = undefined, v: any = undefined\) =>/);
  assert.match(result.code, /luaMethodCall\(t, "m", \(\) => luaValues\(\[7\]\)\)/);
  assert.match(result.code, /luaFieldCall\(luaGet\(t, "m"\), luaValues\(\[t, 9\]\), "m"\)/);
  assert.doesNotMatch(result.code, /\bthis\b|\.prototype/);
  assert.equal(convertLua(source, { mode: "compatible", sourceName: "method.lua" }).code, result.code);
});

test("converts a class, method, table and pairs loop in compatible mode", () => {
  const lua = `
local View = class("View", BaseView)

function View:ctor(value)
    View.super.ctor(self)
    self.value = value
end

function View:sum(items)
    local total = 0
    for _, value in ipairs(items) do
        total = total + value
    end
    return total
end

return View
`;
  const result = previewLua(lua, { mode: "compatible", sourceName: "view.lua" });
  assertValidTypeScript(result.code);
  assert.match(result.code, /luaCall\(luaClassUnverified, luaValues\(\["View", BaseView\]\)\)/);
  assert.match(result.code, /luaSet\(View, "ctor",/);
  assert.match(result.code, /for \(const \[_, value(?:\$\d+)?\] of luaIpairs\(items\)\)/);
  assert.match(result.code, /export default View/);
  assert.equal(result.blocked, true);
});

test("uses Lua truthiness and table helpers in compatible mode", () => {
  const lua = `
local values = {10, 20, key = "value"}
if 0 and values then
    values[1] = nil
end
`;
  const result = previewLua(lua, { mode: "compatible" });
  assertValidTypeScript(result.code);
  assert.match(result.code, /luaTable/);
  assert.match(result.code, /luaTruthy\(luaAnd/);
  assert.match(result.code, /luaSet\(values,/);
});

test("uses Lua 5.1 grammar and rejects Lua 5.2 goto syntax", () => {
  const result = convertLua("goto done\n::done::\n", { mode: "compatible" });
  assert.equal(result.blocked, true);
  assert.equal(result.code, "");
  assert.equal(result.diagnostics[0]?.code, "LUA2TS_PARSE_ERROR");
});

test("maps Lua 5.1 unpack and diagnoses environment functions", () => {
  const lua = `
local values = {10, 20}
local a, b = unpack(values)
setfenv(1, {})
`;
  const result = previewLua(lua, { mode: "compatible" });
  assertValidTypeScript(result.code);
  assert.match(result.code, /luaCall\(luaUnpack, luaValues\(\[values\]\)\)/);
  assert.ok(result.diagnostics.some((item) => item.code === "LUA2TS_LUA51_ENVIRONMENT"));
});

function executeConverted(source: string, mode: "compatible" | "syntax" = "compatible"): any {
  const result = previewLua(source, { mode });
  assertValidTypeScript(result.code);
  const runtime: Record<string, unknown> = {};
  const compile = (code: string): string => ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  runInNewContext(compile(RUNTIME_SOURCE), { exports: runtime });
  const output: Record<string, unknown> = {};
  runInNewContext(compile(result.code), { exports: output, require: () => runtime });
  return output.default;
}

test("compatible vararg tables preserve nil positions, numeric indexes, and empty argument lists", () => {
  const values = executeConverted('local function capture(...) return {10, ...} end\nreturn capture(20, nil, 40)');
  assert.equal(values[1], 10);
  assert.equal(values[2], 20);
  assert.equal(values[3], undefined);
  assert.equal(values[4], 40);
  const empty = executeConverted('local function capture(...) return {...} end\nreturn capture()');
  assert.equal(Reflect.ownKeys(empty).length, 0);
});

test("varargs before another field use one value, and mixed keyed tables expand a trailing vararg", () => {
  for (const mode of ["compatible", "syntax"] as const) {
    const firstOnly = executeConverted('local function capture(...) return {..., 99, tag = "ok"} end\nreturn capture(10, 20)', mode);
    assert.equal(firstOnly[1], 10);
    assert.equal(firstOnly[2], 99);
    assert.equal(firstOnly[3], undefined);
    assert.equal(firstOnly.tag, "ok");
    const trailing = executeConverted('local function capture(...) return {tag = "ok", 5, ...} end\nreturn capture(10, 20)', mode);
    assert.equal(trailing[1], 5);
    assert.equal(trailing[2], 10);
    assert.equal(trailing[3], 20);
    assert.equal(trailing.tag, "ok");
    const list = executeConverted('local function capture(...) return {..., 99} end\nreturn capture(10, 20)', mode);
    assert.equal(list[1], 10);
    assert.equal(list[2], 99);
    assert.equal(list[3], undefined);
  }
});

test("verified parent ctor calls publish with explicit receiver and deterministic JavaScript-style output", () => {
  const source = `
local Base = class("Base")
function Base:ctor(value) self.value = value end
function Base:setValue(value) self.value = value end
local Child = class("Child", Base)
function Child:ctor(value) Child.super.ctor(self, value) end
function Child:update(value) Child.super.setValue(self, value) end
local x=Child.new(7)
x:update(9)
return x.value,x.class==Child
`;
  const options = { mode: "compatible" as const, classContract: CLASS_CONTRACT, sourceName: "class-dispatch.lua" };
  const result = convertLua(source, options);
  assert.equal(result.blocked, false, JSON.stringify(result.diagnostics));
  assertValidTypeScript(result.code);
  assert.match(result.code, /luaGet\(luaGet\(Child, "super"\), "ctor"\)/);
  assert.match(result.code, /luaValues\(\[self(?:\$\d+)?, value(?:\$\d+)?\]\)/);
  assert.doesNotMatch(result.code, /\.prototype|\bthis\b|\.call\(/);
  assert.deepEqual(convertLua(source, options), result);
});

test("unselected class previews preserve every extra parent expression", () => {
  for (const mode of ["compatible", "syntax"] as const) {
    const result = previewLua('local A={}; local B={}; local function effect() return {} end; local C=class("C",A,B,effect()); return C', { mode });
    assert.equal(result.blocked, true);
    assertValidTypeScript(result.code);
    assert.match(result.code, /luaClassUnverified/);
    assert.match(result.code, /"C", A, B,/);
    assert.match(result.code, /effect/);
    assert.doesNotMatch(result.code, /extends|\.prototype/);
  }
});
