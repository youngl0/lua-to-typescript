import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import ts from "typescript";
import { convertLua } from "../converter.js";
import { RUNTIME_SOURCE } from "../runtime-source.js";
import { checkInterpreter, interpreter, invoke, observeLua, observeTS } from "./differential-harness.js";
import { supported, regressions } from "./differential-cases.js";
import { CLASS_ORACLE } from "./class-oracle.js";
import { CLASS_CONTRACT } from "../class-contract.js";

// This runs before registering cases: unavailable/failed/wrong-version oracles fail the file.
const version = checkInterpreter();
test(`oracle is mandatory: ${interpreter} (${version})`, () => {
  assert.throws(() => checkInterpreter("lua2ts-deliberately-missing-interpreter"), /LUA_ORACLE_FAILED/);
  assert.throws(() => invoke(process.execPath, ["-e", "process.exit(7)"]), /LUA_ORACLE_FAILED/);
  assert.throws(() => invoke(process.execPath, ["-e", "setInterval(()=>{},1000)"], undefined, 100), /LUA_ORACLE_FAILED/);
});
for (const fixture of supported) test(`differential: ${fixture.name}`, () => {
  const result = convertLua(fixture.source, { mode: "compatible", classContract: fixture.classContract, sourceName: `${fixture.name}.lua` });
  const original = observeLua(fixture.source, interpreter, fixture.classContract ? CLASS_ORACLE : "");
  assert.equal(original.status, fixture.error ? "error" : "return", fixture.name);
  assert.equal(result.blocked, false, JSON.stringify(result.diagnostics));
  assert.deepEqual(observeTS(result.code), original);
});
for (const fixture of regressions) test(`blocked regression: ${fixture.name}`, () => {
  const result = convertLua(fixture.source, { mode: "compatible", sourceName: `${fixture.name}.lua`, includeBlockedPreview: true });
  const original = observeLua(fixture.source);
  assert.equal(original.status, "return");
  const expected = typeof fixture.expected === "string" ? Buffer.from(fixture.expected).toString("hex") : fixture.expected;
  assert.deepEqual(original.values, [{ type: typeof fixture.expected, value: expected }]);
  assert.equal(result.blocked, true, "Known incompatibilities must be blocked, never marked as passing conversion");
  assert.equal(result.code, "");
  assert.ok(result.diagnostics.some(d => d.severity === "error" && d.line && d.column && d.sourceName));
  assert.ok(result.previewCode);
  if (fixture.previewEquivalent) assert.deepEqual(observeTS(result.previewCode), original, "Partial fixes do not authorize the remaining unverified member/factory/operator semantics");
  else assert.notDeepEqual(observeTS(result.previewCode), original, "If preview semantics are fixed, promote this fixture to supported and remove its blocker");
});
test("oracle observes nil counts, trace order, aliases and errors without serializing memory addresses", () => {
  const source = 'local function result() local t={}; print(1,nil,t,t); print("next"); return nil, false, t, t end; return result()';
  const result = convertLua(source, { mode: "compatible", includeBlockedPreview: true });
  assert.deepEqual(observeTS(result.previewCode!), observeLua(source));
  const errorSource = 'print("before"); error("boom",0); return 1';
  const errorResult = convertLua(errorSource, { mode: "compatible", includeBlockedPreview: true });
  assert.deepEqual(observeTS(errorResult.previewCode!), observeLua(errorSource));
});

test("table constructor faults stop later trace events in explicitly blocked print previews", () => {
  for (const source of [
    'local function later() print("later"); return 2 end; return {[nil]=1,tag=later()}',
    'local function value() print("value"); return 1 end; local function later() print("later"); return 2 end; return {[0/0]=value(),tag=later()}',
    'local function later() print("later"); return 2,3 end; return {[nil]=1,later()}',
  ]) {
    const result = convertLua(source, { mode: "compatible", includeBlockedPreview: true });
    assert.equal(result.blocked, true, "print remains an unresolved global; previews are diagnostic only");
    assert.equal(result.code, "");
    assert.deepEqual(observeTS(result.previewCode!), observeLua(source));
  }
});
test("binding and module-return hazards block before emitting ordinary code", () => {
  for (const source of [
    "if true then return 1 end; return 2",
    "return 0x1p2",
    "for i=1,0,0 do end; return 1",
    "for i=1,1e999 do end; return 1",
  ]) {
    const result = convertLua(source, { mode: "compatible" });
    assert.equal(result.blocked, true, source);
    assert.equal(result.code, "");
    assert.ok(result.diagnostics.every(d => d.sourceName === "<Lua source>"));
  }
});
test("unverified call/result behavior and unresolved globals remain blocked after binding resolution", () => {
  for (const source of [
    "local f=function() return f end; return f()", // initializer f is global, not the new local
    "do local x=1 end; return x", // block local must not leak
    "local function f() return 1 end; local g=f; return g()", // alias has no verified result contract
    "local function f() return 1 end; f=function() return 1,2 end; return f()", // mutable call target
    "local f; function f() return 1 end; return f()", // assignment call target remains unverified
    "local function f() return f() end; return f()", // tail-call/stack semantics still require lowering
    "local type=function() return 1,2 end; local alias=type; return alias()",
    "return require('x')",
    "local C=class('C', Base); return C",
  ]) {
    const result = convertLua(source, { mode: "compatible" });
    assert.equal(result.blocked, true, source);
    assert.equal(result.code, "");
  }
});
test("table domain, constructor write batching and remaining call forms stay blocked", () => {
  for (const source of [
    "return ...",
    "local function f(...) return function() return ... end end; return f(1)",
    "local t={1,[1]=2}; return t[1]",
    "local t={[1]=2,1}; return t[1]",
    "local t={}; return unpack(t)",
    "local t={}; return unpack(t,1,10000)",
    "local t={}; return unpack(t,2147483647,2147483647)",
    "local t={}; return unpack(t,2147483647,-2147483648)",
    "return select('1',2)",
    "local t; t={}; return t[1]",
    "local function f(p) local v=p[1]; p={}; return v end; return f(1)",
    "for i=1,1 do local v=i[1]; i={} end; return 1",
    "local t={}; local key=1; local x={9,[key]=7}; return x[1]",
    "local function f(key) return {1,[key]=2} end; return f('tag')",
    "local t={child={}}; return t.child.tag",
    "local t=setmetatable({},{}); return t.tag",
    "local t={}; return #t",
    "local function f(x) if x then return 1,2 end; return f(true) end; return f(false)",
  ]) {
    const result = convertLua(source, { mode: "compatible" });
    assert.equal(result.blocked, true, source);
    assert.equal(result.code, "");
  }
});

test("method dispatch blocks unknown origins, unsafe receivers and recursive call graphs", () => {
  for (const source of [
    'local t={}; function t:m() return self:m() end; return t:m()',
    'local t={}; function t:m() return self:n() end; function t:n() return self:m() end; return t:m()',
    'local t={}; local function bridge() return t:m() end; function t:m() return bridge() end; return bridge()',
    'local t={}; function t:m() return self:n() end; t.n=t.m; return t:m()',
    'local t={}; t["\\m"]=function() return t:m() end; return t:m()',
    'local t={["\\m"]=function() return t:m() end}; return t:m()',
    'local t={}; local key="m"; t[key]=function() return t:m() end; return t:m()',
    'local t={}; function t:m() return 7 end; local f=t.m; return f(t)',
    'local t={}; function t:m() return 7 end; local key="m"; return t[key](t)',
    'local function invoke(receiver) return receiver:m() end; local t={}; function t:m() return 7 end; return invoke(t)',
    'local t={}; function t:m() return self.value end; return t.m(7)',
    'local t={}; function t:m() return self.value end; return t',
    'local t={}; function t:m() local value=self.value; self=7; return value end; return t:m()',
    'local t={child={}}; function t.child:m() return 7 end; return t.child:m()',
    'local t=setmetatable({},{__call=function() return 7 end}); return t()',
    'local t={}; function t:m() return Shared end; return t:m()',
    'local C=class("C"); function C:m() return self end; return C',
  ]) {
    const result = convertLua(source, { mode: "compatible", sourceName: "methods-blocked.lua" });
    assert.equal(result.blocked, true, source);
    assert.equal(result.code, "", source);
    assert.ok(result.diagnostics.some(d => d.severity === "error" && d.sourceName === "methods-blocked.lua" && d.line && d.column), source);
  }
});

test("class contract blocks native peers, mutable metadata, unknown factories and unresolved dispatch", () => {
  for (const source of [
    'local C=class("C",{[".isclass"]=true}); return C',
    'local C=class("C",function() return 7 end); return C.new()',
    'local cached={}; local C=class("C",function() return cached end); return C.new()',
    'local C=class("C",function() return setmetatable({},{}) end); return C.new()',
    'local C=class("C"); C.__create=function() return {} end; return C.new()',
    'local C=class("C"); C.super={}; return C',
    'local C=class("C"); local key="__create"; C[key]=function() return {} end; return C.new()',
    'local A=class("A"); local C=class("C",A); C.__supers[1]={}; return C',
    'local A=class("A"); local C=class("C",A); local parents=C.__supers; parents[1]={}; return C',
    'local A=class("A"); local C=class("C",A); local function parents() return C.__supers end; local p=parents(); p[1]={}; return C',
    'local A=class("A"); local C=class("C",A); local p=C.__supers; function p:mutate() return 1 end; return C',
    'local name="C"; return class(name)',
    'local C=class("C"); function C:ctor() C.new() end; return C.new()',
    'local A=class("A"); local B=class("B"); function A:ctor() B.new() end; function B:ctor() A.new() end; return A.new()',
    'local A=class("A"); function A:ctor() self:ctor() end; local C=class("C",A); function C:ctor() C.super.ctor(self) end; return C.new()',
    'local A=class("A"); local C=class("C",A); function A:ctor() C.new() end; function C:ctor() C.super.ctor(self) end; return C.new()',
    'local A=class("A"); function A:ctor() self:again() end; local C=class("C",A); function C:again() C.super.ctor(self) end; return C.new()',
    'local A=class("A"); function A:ctor() self:ctor() end; local C=class("C",A); return C.new()',
    'local C=class("C",function() C.new(); return {} end); return C.new()',
    'local C; C=class("C",function() C.new(); return {} end); return C.new()',
    'local A=class("A"); local B=class("B"); function A:ctor() B.new() end; B.ctor=A.ctor; return A.new()',
    'local A=class("A"); local B=class("B"); local alias=A; function alias:ctor() B.new() end; B.ctor=alias.ctor; return A.new()',
    'local A=class("A"); local B=class("B"); function A:ctor() B:create() end; function B:ctor() A.create(nil) end; return A.new()',
    'local A=class("A"); function A:ctor() A.new() end; local C=class("C",A); return C.new()',
    'local A=class("A"); local C=class("C",A); function C:ctor() C.super.ctor(self) end; A.ctor=C.ctor; return C.new()',
    'local C=class("C"); local function invoke(x) x.ctor=function() C.new() end end; invoke(C); return C.new()',
    'local C=class("C"); local key="ctor"; C[key]=function() C.new() end; return C.new()',
    'local C=class("C"); C["\\ctor"]=function() C.new() end; return C.new()',
    'local A=class("A"); local B=class("B",function() return {ctor=function() A.new() end} end); function A:ctor() B.new() end; return A.new()',
    'local C=class("C"); local function get() return C end; function C:ctor() local target=get(); target.new() end; return C.new()',
    'local C=class("C"); function C:ctor() self.class.new() end; return C.new()',
    'local A=class("A"); local holder={parent=A}; local C=class("C",holder.parent); return C.new()',
    'local A=class("A"); local C=class("C",A.ctor); return C.new()',
    'local A=class("A"); local factory=A.ctor; local C=class("C",factory); return C.new()',
    'local A=class("A"); local function get() return A.ctor end; local C=class("C",get()); return C.new()',
    'local A=class("A"); local C=class("C",A); local key="ctor"; function C:ctor() C.super[key](self) end; return C.new()',
    'local A=class("A"); local C=class("C",A); local unknown; A.ctor=unknown; function C:ctor() C.super.ctor(self) end; return C.new()',
    'local C=class("C"); local function get() return C end; function C:ctor() get().new() end; return C.new()',
    'local C=class("C"); local t={make=C.new}; return t.make()',
    'local C=class("C"); local function apply(fn) return fn() end; return apply(C.new)',
    'local function make() return function() return {} end,function() return 7 end end; local function parents() return {},make() end; return class("C",parents()).new()',
    'local function apply(fn) return fn() end; local function f() return 7 end; apply(f); return apply(1)',
    'local function apply(fn) return fn() end; local function f() return apply(f) end; return apply(f)',
    'local function make() local fn; fn=function() return fn() end; return fn end; local f=make(); return f()',
  ]) {
    const result = convertLua(source, { mode: "compatible", classContract: CLASS_CONTRACT, sourceName: "class-blocked.lua" });
    assert.equal(result.blocked, true, source);
    assert.equal(result.code, "");
    assert.ok(result.diagnostics.some(d => d.severity === "error" && d.sourceName === "class-blocked.lua" && d.line && d.column), source);
  }
  const unknown = convertLua('return class("C")', { mode: "compatible", classContract: "unknown" as any });
  assert.equal(unknown.blocked, true);
  assert.ok(unknown.diagnostics.some(d => d.code === "LUA2TS_CLASS_CONTRACT_UNKNOWN"));
});
test("publishable modules use JavaScript syntax with only dynamic any annotations", () => {
  for (const fixture of supported) {
    const result = convertLua(fixture.source, { mode: "compatible", classContract: fixture.classContract });
    assert.equal(result.blocked, false, fixture.name);
    assert.doesNotMatch(result.code, /@ts-(?:no)?check|@ts-ignore|@ts-expect-error/, fixture.name);
    const source = ts.createSourceFile("generated.ts", result.code, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      assert.ok(!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)
        && !ts.isNonNullExpression(node) && !ts.isSatisfiesExpression(node)
        && !ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)
        && !ts.isEnumDeclaration(node) && !ts.isModuleDeclaration(node)
        && !ts.isDecorator(node) && !ts.isImportEqualsDeclaration(node), `${fixture.name}: ${ts.SyntaxKind[node.kind]}`);
      if (ts.isTypeNode(node)) {
        assert.ok(node.kind === ts.SyntaxKind.AnyKeyword
          || (ts.isArrayTypeNode(node) && node.elementType.kind === ts.SyntaxKind.AnyKeyword), `${fixture.name}: unnecessary type syntax ${node.getText(source)}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});

test("publishable differential corpus passes strict TypeScript checking in memory", () => {
  const virtual = (file: string): string => file.replaceAll("\\", "/");
  const root = path.resolve(".virtual-lexical-typecheck");
  const runtime = virtual(path.join(root, "lua-runtime.ts"));
  const files = new Map<string, string>([[runtime, RUNTIME_SOURCE]]);
  supported.forEach((fixture, index) => {
    const result = convertLua(fixture.source, { mode: "compatible", classContract: fixture.classContract });
    assert.equal(result.blocked, false, fixture.name);
    files.set(virtual(path.join(root, `case${index}.ts`)), result.code);
  });
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, skipLibCheck: true, types: [] };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (file, languageVersion, onError, shouldCreate) => files.has(virtual(file)) ? ts.createSourceFile(file, files.get(virtual(file))!, languageVersion, true) : getSourceFile(file, languageVersion, onError, shouldCreate);
  host.resolveModuleNames = names => names.map(name => name === "./lua-runtime.js" ? { resolvedFileName: runtime, extension: ts.Extension.Ts } : undefined);
  const program = ts.createProgram([...files.keys()], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), []);
});
test("escaped loop closures retain their iteration slots while alias calls remain blocked", () => {
  const source = "local a,b; for i=1,2 do if i==1 then a=function() return i end else b=function() return i end end end; return a()==1 and b()==2";
  const result = convertLua(source, { mode: "compatible", includeBlockedPreview: true });
  assert.equal(result.blocked, true);
  assert.ok(result.diagnostics.some(d => d.code === "LUA2TS_CALL_RESULTS_UNSUPPORTED"));
  assert.deepEqual(observeTS(result.previewCode!), observeLua(source));
});
test("require cache/global sharing and class factories are explicit blockers", () => {
  const sources = [
    'package.preload.x=function() Shared=(Shared or 0)+1; return {} end; local a=require("x"); local b=require("x"); return a==b and Shared==1',
    'local C=class("C",Base,Mixin); return C',
    'local C=class("C",function() return {} end); return C',
    'setfenv(1,{}); return 1',
    'for k,v in iterator() do end; return 1',
  ];
  for (const source of sources) {
    const result = convertLua(source, { mode: "compatible" });
    assert.equal(result.blocked, true);
    assert.equal(result.code, "");
    assert.equal(result.previewCode, undefined);
  }
  const modules = convertLua(sources[0]!, { mode: "compatible", includeBlockedPreview: true });
  const moduleOracle = observeLua(sources[0]!);
  assert.deepEqual(moduleOracle.values, [{ type: "boolean", value: true }]);
  assert.notDeepEqual(observeTS(modules.previewCode!), moduleOracle);
});
