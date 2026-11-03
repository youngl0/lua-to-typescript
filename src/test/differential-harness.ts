import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { RUNTIME_SOURCE } from "../runtime-source.js";

export interface Value { type: string; value?: string | number | boolean }
export interface Observation { status: "return" | "error"; values: Value[]; trace: Value[][] }
export const TIMEOUT = 3000;
export const interpreter = process.env.LUA_EXECUTABLE ?? "lua";

export function invoke(executable: string, args: string[], input?: string, timeout = TIMEOUT): string {
  const result = spawnSync(executable, args, { input, encoding: "utf8", windowsHide: true, shell: false, timeout, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`LUA_ORACLE_FAILED: ${executable}: ${result.error?.message ?? `exit=${result.status} signal=${result.signal} ${result.stderr}`}`);
  return result.stdout + (args[0] === "-v" ? result.stderr : "");
}
export function checkInterpreter(executable = interpreter): string {
  const version = invoke(executable, ["-v"]).trim();
  if (!/Lua 5\.1\b|LuaJIT 2\./.test(version)) throw new Error(`LUA_ORACLE_FAILED: expected Lua 5.1 or LuaJIT 2.x, received ${version}`);
  return version;
}

// A private protocol on stdout; Lua byte strings are encoded as hex, never locale text.
const oracle = String.raw`
local ids, nextid = {}, 0
local function encode(v)
  local t=type(v)
  if t=="nil" then return "z:" end
  if t=="boolean" then return "b:"..tostring(v) end
  if t=="number" then
    if v~=v then return "n:nan" end
    if v==math.huge then return "n:infinity" end
    if v==-math.huge then return "n:-infinity" end
    return "n:"..string.format("%.17g",v)
  end
  if t=="string" then return "s:"..(v:gsub(".",function(c) return string.format("%02x",string.byte(c)) end)) end
  if t~="table" and t~="function" then error("unsupported observed value type: "..t) end
  if not ids[v] then nextid=nextid+1; ids[v]=nextid end
  return (t=="table" and "t:" or "f:")..ids[v]
end
local function record(tag,...)
  io.write(tag,":",select("#",...))
  for i=1,select("#",...) do io.write("\t",encode(select(i,...))) end
  io.write("\n")
end
print=function(...) record("trace",...) end
local function finish(ok,...)
  if ok then record("return",...) else
    local message=tostring((...)):gsub("^[^\n]-:%d+: ","")
    record("error",message)
  end
end
finish(pcall(function()
__SOURCE__
end))
`;
function token(text: string): Value {
  const payload = text.slice(2);
  switch (text[0]) {
    case "z": return { type: "nil" };
    case "b": return { type: "boolean", value: payload === "true" };
    case "n": {
      const n = Number(payload);
      const special = /nan/i.test(payload) ? "nan" : payload.toLowerCase().replace(/inf(?:inity)?$/, "infinity");
      return { type: "number", value: Number.isFinite(n) ? n : special };
    }
    case "s": return { type: "string", value: payload };
    case "t": return { type: "table", value: Number(payload) };
    case "f": return { type: "function", value: Number(payload) };
    default: throw new Error(`Invalid oracle token ${text}`);
  }
}
export function observeLua(source: string, executable = interpreter, prelude = ""): Observation {
  const program = oracle.replace("finish(pcall(function()", () => prelude + "\nfinish(pcall(function()");
  const output = invoke(executable, ["-"], program.replace("__SOURCE__", () => source));
  const trace: Value[][] = [];
  let result: Observation | undefined;
  for (const line of output.trimEnd().split(/\r?\n/)) {
    const [header, ...tokens] = line.split("\t");
    const [tag, count] = header!.split(":");
    if (tokens.length !== Number(count)) throw new Error(`Invalid oracle value count: ${line}`);
    const values = tokens.map(token);
    if (tag === "trace" && !result) trace.push(values);
    else if ((tag === "return" || tag === "error") && !result) result = { status: tag, values, trace };
    else throw new Error(`Invalid oracle event: ${line}`);
  }
  if (!result) throw new Error("LUA_ORACLE_FAILED: missing observation");
  return result;
}
const compile = (code: string): string => {
  const result = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, reportDiagnostics: true });
  if (result.diagnostics?.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(result.diagnostics, { getCurrentDirectory: () => "", getCanonicalFileName: f => f, getNewLine: () => "\n" }));
  return result.outputText;
};
const compiledRuntime = compile(RUNTIME_SOURCE);
export function observeTS(code: string): Observation {
  const runtime: any = {};
  runInNewContext(compiledRuntime, { exports: runtime }, { timeout: TIMEOUT });
  const ids = new Map<any, number>();
  const encode = (value: any): Value => {
    const type = runtime.luaType(value);
    if (type === "nil") return { type };
    if (type === "string") return { type, value: Buffer.from(value, "utf8").toString("hex") };
    if (type === "number") return { type, value: Number.isFinite(value) ? value : String(value).toLowerCase() };
    if (type === "boolean") return { type, value };
    if (!ids.has(value)) ids.set(value, ids.size + 1);
    return { type, value: ids.get(value)! };
  };
  const trace: Value[][] = [];
  const exports: Record<string, any> = {};
  try {
    // Match CommonJS parameter bindings as well as its exports object. Lua locals
    // named module/exports/etc. must not collide with the generated module wrapper.
    const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${compile(code)}\n}).call(exports, exports, require, { exports }, "case.js", ".");`;
    runInNewContext(wrapped, {
      exports,
      require: (name: string) => { if (name !== "./lua-runtime.js") throw new Error(`Unregistered Lua module: ${name}`); return runtime; },
      print: (...args: any[]) => trace.push(args.map(encode)),
      error: (message: any) => { throw new Error(String(message)); },
    }, { timeout: TIMEOUT });
    const value = exports.default;
    const values = runtime.luaIsMultiple(value) ? value.values : Object.hasOwn(exports, "default") ? [value] : [];
    return { status: "return", values: Array.from(values, encode), trace };
  } catch (error) {
    return { status: "error", values: [encode((error as Error).message)], trace };
  }
}
