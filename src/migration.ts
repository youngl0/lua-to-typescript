import { parse } from "luaparse";
import ts from "typescript";
import { resolveBindings, type Binding } from "./lexical-bindings.js";
import { expressionParentheses } from "./expression-parentheses.js";
import { analyzeMigrationReturns } from "./migration-returns.js";
import type { ConvertOptions, ConvertResult, Diagnostic, MigrationProfile, MigrationTableKind } from "./types.js";

type Node = any;
interface Context { level: number; method?: string; self?: Binding; fn?: Node }
const identifier = /^[A-Za-z_$][\w$]*$/;
const calls = new Set(["CallExpression", "TableCallExpression", "StringCallExpression"]);

/** Profile values are data, never executable configuration. */
export function validateMigrationProfile(value: unknown): asserts value is MigrationProfile {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!object(value)) throw new Error("Migration profile must be a JSON object");
  for (const key of Object.keys(value)) {
    if (!["globals", "modules", "tables", "types", "returns"].includes(key) || !object(value[key])) throw new Error(`Invalid migration profile section: ${key}`);
  }
  for (const section of ["globals", "modules"]) for (const [name, entry] of Object.entries(value[section] as Record<string, unknown> || {})) {
    if (section === "globals" && !identifier.test(name)) throw new Error(`Invalid global import: ${name}`);
    if (!object(entry) || typeof entry.from !== "string" || !entry.from || /[\r\n\0]/.test(entry.from)
      || Object.keys(entry).some(k => !["from", "imported"].includes(k))
      || entry.imported !== undefined && (typeof entry.imported !== "string" || !identifier.test(entry.imported) && !["default", "*"].includes(entry.imported))) throw new Error(`Invalid migration import: ${name}`);
  }
  for (const [name, kind] of Object.entries(value.tables as Record<string, unknown> || {})) {
    if (!["record", "array", "map"].includes(kind as string)) throw new Error(`Invalid table kind for ${name}: ${kind}`);
  }
  for (const [name, type] of Object.entries(value.types as Record<string, unknown> || {})) {
    if (typeof type !== "string" || !type.trim()) throw new Error(`Invalid type for ${name}`);
    const ast = ts.createSourceFile("profile.ts", `type __Profile = ${type};`, ts.ScriptTarget.ES2015, true);
    if ((ast as any).parseDiagnostics.length || ast.statements.length !== 1 || !ts.isTypeAliasDeclaration(ast.statements[0])) throw new Error(`Invalid type for ${name}`);
  }
  for (const [name, counts] of Object.entries(value.returns as Record<string, unknown> || {})) {
    const values = Array.isArray(counts) ? counts : [counts];
    if (!values.length || values.some(n => typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 128)) throw new Error(`Invalid return counts for ${name}`);
  }
}

/** A separate emitter: readable business classes, no simulated Lua object ABI.
 * Output is always marked as a draft. A successful result is not equivalence evidence. */
export function convertMigration(source: string, options: ConvertOptions): ConvertResult {
  const diagnostics: Diagnostic[] = [];
  const stats = { statements: 0, functions: 0, tables: 0 };
  const report = (node: Node, code: string, message: string, severity: Diagnostic["severity"] = "error") => {
    diagnostics.push({ severity, code, message, sourceName: options.sourceName || "<Lua source>", sourceKind: "lua", line: node?.loc?.start.line || 1, column: (node?.loc?.start.column || 0) + 1 });
  };
  const profile = options.migrationProfile || {};
  try { validateMigrationProfile(profile); } catch (error) {
    report(undefined, "LUA2TS_MIGRATION_PROFILE", String(error));
    return { code: "", blocked: true, diagnostics, stats };
  }
  let ast: Node;
  try { ast = parse(source, { luaVersion: "5.1", locations: true, ranges: true, scope: true, comments: true }); }
  catch (error) {
    const e = error as { message: string; line?: number; column?: number };
    diagnostics.push({ severity: "error", code: "LUA2TS_PARSE_ERROR", message: e.message, sourceName: options.sourceName, sourceKind: "lua", line: e.line, column: e.column == null ? undefined : e.column + 1 });
    return { code: "", blocked: true, diagnostics, stats };
  }
  report(ast, "LUA2TS_MIGRATION_DRAFT", "ES2015 migration draft: review types, table contracts, callback receivers and engine adapters before integration. This mode does not certify Lua equivalence.", "warning");
  const bindings = resolveBindings(ast, true);
  const pad = (n: number) => "    ".repeat(n);
  const usedNames = new Set<string>();
  function walk(node: Node, fn: (node: Node) => void): void {
    if (!node || typeof node !== "object") return;
    if (typeof node.type === "string") fn(node);
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "range", "comments", "globals"].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(v => walk(v, fn));
      else if (value && typeof value === "object") walk(value, fn);
    }
  }
  walk(ast, n => { const binding = n.type === "Identifier" && bindings.bindingOf(n); if (binding) usedNames.add(binding.emittedName); });
  const fresh = (base: string) => { let name = base, i = 0; while (usedNames.has(name)) name = base + ++i; usedNames.add(name); return name; };
  const helpers = new Map<string, string>();
  function helper(key: string): string {
    if (!helpers.has(key)) helpers.set(key, fresh("__" + key));
    return helpers.get(key)!;
  }
  const imports = new Map<string, { local: string; from: string; imported: string }>();
  function imported(key: string, entry: { from: string; imported?: string }, preferred: string): string {
    if (!imports.has(key)) imports.set(key, { local: fresh(preferred), from: entry.from, imported: entry.imported || preferred });
    return imports.get(key)!.local;
  }
  const classes = new Map<Binding, { node: Node; call: Node; name: string; methods: Node[] }>();
  const methodNodes = new Set<Node>();
  const classNodes = new Set<Node>();
  for (const node of ast.body) if (node.type === "LocalStatement" && node.variables.length === 1 && node.init.length === 1) {
    const call = node.init[0];
    if (call.type === "CallExpression" && call.base.type === "Identifier" && call.base.name === "class" && !bindings.bindingOf(call.base)) {
      if (call.arguments.length > 2 || call.arguments[0]?.type !== "StringLiteral" || call.arguments[1] && !["Identifier", "MemberExpression"].includes(call.arguments[1].type)) {
        report(call, "LUA2TS_MIGRATION_CLASS", "Only a named class with one ordinary TS parent is supported; factories and multiple inheritance require an adapter.");
      }
      const binding = bindings.bindingOf(node.variables[0])!;
      classes.set(binding, { node, call, name: binding.emittedName, methods: [] }); classNodes.add(node);
    }
  }
  for (const node of ast.body) if (node.type === "FunctionDeclaration" && node.identifier?.type === "MemberExpression") {
    const cls = classes.get(bindings.bindingOf(node.identifier.base)!);
    if (cls) { cls.methods.push(node); methodNodes.add(node); }
  }
  const parentheses = expressionParentheses(source, ast);
  const returns = analyzeMigrationReturns(ast, bindings, parentheses, profile, classes);
  for (const conflict of returns.incompatibleOverrides()) report(conflict.node, "LUA2TS_MIGRATION_RETURN_CONTRACT",
    `Override ${conflict.name} changes the inherited return count; declare a shared migrationProfile.returns contract for the method family.`);
  function returnType(fn: Node, ctx: Context): string {
    const info = returns.ofFunction(fn);
    if (!info.counts) report(fn, "LUA2TS_MIGRATION_RETURN_CONTRACT", `Unresolved return count for ${ctx.method || "function"}; configure migrationProfile.returns or resolve the callee.`);
    return profile.types?.[ctx.method + ".return"] || (info.tuple
      ? info.counts!.map(n => `[${Array(n).fill("any").join(", ")}]`).join(" | ")
      : info.counts?.every(n => n === 0) ? "void" : "any");
  }
  /** Only the last unparenthesized call expands; every other value is scalar. */
  function values(nodes: Node[], ctx: Context): string[] {
    return nodes.flatMap((n, i) => {
      if (i !== nodes.length - 1 || !calls.has(n.type) || parentheses.has(n)) return [expr(n, ctx)];
      const info = returns.ofCall(n), raw = call(n, ctx);
      if (!info.counts) {
        report(n, "LUA2TS_MIGRATION_RETURN_CONTRACT", "Expanding this call requires a known return count in migrationProfile.returns.");
        return [raw];
      }
      return info.tuple ? [`...${raw}`] : info.counts[0] === 0 ? [`...(${raw}, [])`] : [raw];
    });
  }
  function functionBody(fn: Node, ctx: Context): string {
    const code = body(fn.body, ctx), info = returns.ofFunction(fn);
    if (info.fallthrough && info.counts && !info.counts.includes(0)) report(fn, "LUA2TS_MIGRATION_RETURN_CONTRACT", "Fallthrough produces zero results but the configured return contract excludes zero.");
    return code + (info.tuple && info.fallthrough ? `${pad(ctx.level)}return [];\n` : "");
  }
  // Constructor-owned field contracts propagate through simple local aliases.
  const aliases = new Map<Binding, string>();
  const inferredTables = new Map<Binding, MigrationTableKind>();
  const literalKind = (node: Node): MigrationTableKind | undefined => node?.type === "TableConstructorExpression" && node.fields.length
    ? node.fields.every((f: Node) => f.type === "TableValue") ? "array" : node.fields.every((f: Node) => f.type === "TableKeyString") ? "record" : undefined : undefined;
  function luaPath(node: Node, ctx: Context): string | undefined {
    if (node?.type === "Identifier") {
      const binding = bindings.bindingOf(node);
      if (binding && binding === ctx.self) return "self";
      return binding && aliases.has(binding) ? aliases.get(binding) : node.name;
    }
    if (node?.type === "MemberExpression") { const base = luaPath(node.base, ctx); return base && base + "." + node.identifier.name; }
    if (node?.type === "IndexExpression") { const base = luaPath(node.base, ctx); return base && base + "[]"; }
    return undefined;
  }
  function kind(node: Node, ctx: Context): MigrationTableKind | undefined {
    const key = luaPath(node, ctx);
    return key && profile.tables?.[key] || (node?.type === "Identifier" ? inferredTables.get(bindings.bindingOf(node)!) : undefined) || literalKind(node);
  }
  walk(ast, node => {
    if (node.type === "LocalStatement") node.variables.forEach((v: Node, i: number) => {
      const init = node.init[i], binding = bindings.bindingOf(v)!;
      if (init?.type === "MemberExpression" && init.base.type === "Identifier" && bindings.bindingOf(init.base)?.kind === "self") aliases.set(binding, "self." + init.identifier.name);
      const k = literalKind(init); if (k) inferredTables.set(binding, k);
    });
  });
  function string(node: Node): string {
    const raw: string = node.raw;
    if (raw[0] === "[") return raw.replace(/^\[=*\[\r?\n?/, "").replace(/\]=*\]$/, "");
    return raw.slice(1, -1).replace(/\\(\d{1,3}|\r\n|[\s\S])/g, (_m, c: string) => {
      const escaped: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\r\n": "\n" };
      return /^\d+$/.test(c) ? String.fromCharCode(Number(c)) : escaped[c] || c;
    });
  }
  function isGlobal(node: Node, name: string): boolean { return node?.type === "Identifier" && node.name === name && !bindings.bindingOf(node); }
  const argNodes = (node: Node): Node[] => node.type === "TableCallExpression" ? [node.arguments]
    : node.type === "StringCallExpression" ? [node.argument] : node.arguments || [];
  function scalarResult(nodes: Node[], ctx: Context): string {
    return nodes.length > 1 ? `([${values(nodes, ctx).join(", ")}])[0]` : expr(nodes[0], ctx);
  }
  function truth(node: Node, ctx: Context): string {
    if (node.type === "BooleanLiteral" || node.type === "UnaryExpression" && node.operator === "not" || node.type === "BinaryExpression" && ["==", "~=", "<", ">", "<=", ">="].includes(node.operator)) return expr(node, ctx);
    const path = luaPath(node, ctx);
    if (path && profile.types?.[path] === "boolean") return expr(node, ctx);
    return `${helper("truthy")}(${expr(node, ctx)})`;
  }
  function tableType(k: MigrationTableKind | undefined): string { return k === "map" ? "Map<any, any>" : k === "array" ? "any[]" : "any"; }
  function typeOf(node: Node, ctx: Context): string {
    return profile.types?.[ctx.method + "." + node.name] || profile.types?.[luaPath(node, ctx) || ""] || tableType(kind(node, ctx));
  }
  function table(node: Node, ctx: Context, expected?: MigrationTableKind): string {
    stats.tables++;
    const k = expected || literalKind(node);
    if (!k) report(node, "LUA2TS_MIGRATION_TABLE", "Ambiguous table: select record, array or map in migrationProfile.tables.");
    if (k === "map") {
      let i = 0;
      return `new Map<any, any>([${node.fields.map((f: Node) => `[${f.type === "TableKey" ? expr(f.key, ctx) : f.type === "TableKeyString" ? JSON.stringify(f.key.name) : ++i}, ${expr(f.value, ctx)}]`).join(", ")}])`;
    }
    if (k === "array") {
      if (node.fields.some((f: Node) => f.type !== "TableValue" || f.value.type === "NilLiteral")) report(node, "LUA2TS_MIGRATION_ARRAY", "Array literals require a dense array contract; nil slots need review.");
      return `[${values(node.fields.map((f: Node) => f.value), ctx).join(", ")}]`;
    }
    if (node.fields.some((f: Node) => f.type !== "TableKeyString")) report(node, "LUA2TS_MIGRATION_RECORD", "Record literals require named fields; numeric/object keys require an explicit Map contract.");
    return `{${node.fields.map((f: Node) => `${JSON.stringify(f.key?.name || "?")}: ${expr(f.value, ctx)}`).join(", ")}}`;
  }
  function expr(node: Node, ctx: Context, expected?: MigrationTableKind): string {
    if (!node) return "undefined";
    switch (node.type) {
      case "Identifier": {
        const binding = bindings.bindingOf(node);
        if (binding === ctx.self && binding) return "this";
        if (binding) return binding.emittedName;
        const entry = profile.globals?.[node.name];
        if (entry) return imported("global:" + node.name, entry, node.name);
        report(node, "LUA2TS_MIGRATION_GLOBAL", `Global ${node.name} needs an explicit import in migrationProfile.globals.`);
        return node.name;
      }
      case "StringLiteral": return JSON.stringify(string(node));
      case "NumericLiteral": return String(node.value);
      case "BooleanLiteral": return String(node.value);
      case "NilLiteral": return "undefined";
      case "VarargLiteral": report(node, "LUA2TS_MIGRATION_MULTIRETURN", "Varargs need an explicit argument/return contract."); return "undefined";
      case "MemberExpression": {
        if (kind(node.base, ctx) === "map") return `${expr(node.base, ctx)}.get(${JSON.stringify(node.identifier.name)})`;
        return `${expr(node.base, ctx)}.${node.identifier.name}`;
      }
      case "IndexExpression": {
        const k = kind(node.base, ctx), base = expr(node.base, ctx), key = expr(node.index, ctx);
        if (!k) report(node, "LUA2TS_MIGRATION_TABLE", `Indexed table ${luaPath(node.base, ctx) || "expression"} needs an explicit table kind.`);
        if (k === "map") return `${base}.get(${key})`;
        return `${base}[${k === "array" ? `(${key}) - 1` : key}]`;
      }
      case "TableConstructorExpression": return table(node, ctx, expected);
      case "FunctionDeclaration": {
        stats.functions++;
        const inner = { ...ctx, fn: node, method: returns.label(node), level: ctx.level + 1 };
        return `(${params(node, inner)}): ${returnType(node, inner)} => {\n${functionBody(node, inner)}${pad(ctx.level)}}`;
      }
      case "UnaryExpression": {
        if (node.operator === "not") return `!(${truth(node.argument, ctx)})`;
        if (node.operator === "#") {
          if (kind(node.argument, ctx) !== "array" && node.argument.type !== "StringLiteral") report(node, "LUA2TS_MIGRATION_LENGTH", "Length requires a dense array or a verified string contract.");
          return `${expr(node.argument, ctx)}.length`;
        }
        return `(${node.operator}${expr(node.argument, ctx)})`;
      }
      case "LogicalExpression": {
        const left = expr(node.left, ctx), right = expr(node.right, ctx);
        return `${helper(node.operator === "and" ? "and" : "or")}(${left}, () => ${right})`;
      }
      case "BinaryExpression": {
        // Lua nil compares equally with both JS null and undefined in migrated code.
        // next(table) == nil is the original isEmpty pattern, not a generic iterator.
        const next = node.left.type === "NilLiteral" ? node.right : node.left;
        if (["==", "~="].includes(node.operator) && (node.right.type === "NilLiteral" || node.left.type === "NilLiteral") && next.type === "CallExpression" && isGlobal(next.base, "next")) return empty(next, ctx, node.operator === "==");
        if (["==", "~="].includes(node.operator) && (node.left.type === "NilLiteral" || node.right.type === "NilLiteral")) return `(${expr(node.left.type === "NilLiteral" ? node.right : node.left, ctx)} ${node.operator === "==" ? "==" : "!="} null)`;
        const left = expr(node.left, ctx), right = expr(node.right, ctx);
        if (node.operator === "..") return `${helper("concat")}(${left}, ${right})`;
        if (node.operator === "%") return `${helper("mod")}(${left}, ${right})`;
        if (node.operator === "^") return `Math.pow(${left}, ${right})`;
        return `(${left} ${{ "==": "===", "~=": "!==" }[node.operator as string] || node.operator} ${right})`;
      }
      case "CallExpression": case "TableCallExpression": case "StringCallExpression": {
        const raw = call(node, ctx), info = returns.ofCall(node);
        if (!info.counts) report(node, "LUA2TS_MIGRATION_RETURN_CONTRACT", "Reading this call requires its scalar/tuple return contract in migrationProfile.returns.");
        return info.tuple ? `(${raw})[0]` : info.counts?.[0] === 0 && info.counts.length === 1 ? `(${raw}, undefined)` : raw;
      }
      default: report(node, "LUA2TS_MIGRATION_EXPRESSION", `Unsupported expression: ${node.type}`); return "undefined";
    }
  }
  function empty(node: Node, ctx: Context, equal: boolean): string {
    const args = argNodes(node), k = kind(args[0], ctx), value = expr(args[0], ctx);
    if (args.length !== 1 || !k) report(node, "LUA2TS_MIGRATION_NEXT", "Only next(knownTable) == nil is supported.");
    return `(${k === "map" ? value + ".size" : `Object.keys(${value}).length`} ${equal ? "===" : "!=="} 0)`;
  }
  function call(node: Node, ctx: Context): string {
    const args = argNodes(node), base = node.base;
    if (isGlobal(base, "require")) {
      const module = args[0]?.type === "StringLiteral" ? string(args[0]) : undefined;
      if (!module || !profile.modules?.[module]) { report(node, "LUA2TS_MIGRATION_REQUIRE", "require needs a literal module mapped in migrationProfile.modules; dynamic loading needs a factory registry adapter."); return "undefined"; }
      return imported("module:" + module, { ...profile.modules[module], imported: profile.modules[module].imported || "default" }, "module");
    }
    if (isGlobal(base, "type") && args.length === 1) {
      if (returns.expanded(args[0]).counts?.every(n => n === 0)) report(node, "LUA2TS_MIGRATION_RETURN_CONTRACT", "type() receives zero arguments from this call; a scalar nil would change its error behavior.");
      return `${helper("type")}(${expr(args[0], ctx)})`;
    }
    if (base.type === "MemberExpression" && base.base.type === "MemberExpression" && base.base.identifier.name === "super" && classes.has(bindings.bindingOf(base.base.base)!)) {
      if (!ctx.self || bindings.bindingOf(args[0]) !== ctx.self) report(node, "LUA2TS_MIGRATION_SUPER", "Super calls require the original self as the first argument.");
      return `super.${base.identifier.name}(${values(args.slice(1), ctx).join(", ")})`;
    }
    if (isGlobal(base, "pcall")) { report(node, "LUA2TS_MIGRATION_PCALL", "Only an ignored pcall(function() ... end) statement can become try/catch; observed pcall results need a result contract."); return "undefined"; }
    if (base.type === "MemberExpression" && base.identifier.name === "new" && classes.has(bindings.bindingOf(base.base)!)) report(node, "LUA2TS_MIGRATION_CONSTRUCTION", "Class.new needs an explicit construction/lifecycle adapter; ctor remains an ordinary lifecycle method.");
    if (base.type === "MemberExpression" && base.indexer === ":") return `${expr(base, ctx)}(${values(args, ctx).join(", ")})`;
    // Lua dot calls have no implicit receiver, including callback table slots.
    if (["MemberExpression", "IndexExpression"].includes(base.type)) return `(0, ${expr(base, ctx)})(${values(args, ctx).join(", ")})`;
    return `${expr(base, ctx)}(${values(args, ctx).join(", ")})`;
  }
  function params(node: Node, ctx: Context): string {
    return node.parameters.map((p: Node) => {
      if (p.type === "VarargLiteral") { report(p, "LUA2TS_MIGRATION_MULTIRETURN", "Variadic functions need an explicit argument contract."); return "...args: any[]"; }
      const explicit = profile.types?.[ctx.method + "." + p.name] || profile.types?.[luaPath(p, ctx) || ""];
      return `${bindings.bindingOf(p)?.emittedName || p.name}: ${typeOf(p, ctx)}${explicit ? "" : " = undefined"}`;
    }).join(", ");
  }
  function assign(target: Node, value: Node, ctx: Context): string {
    const rhs = expr(value, ctx, kind(target, ctx));
    if (target.type === "Identifier" && bindings.bindingOf(target) === ctx.self && ctx.self) report(target, "LUA2TS_MIGRATION_SELF", "Rebinding implicit self cannot be translated to this.");
    if (["IndexExpression", "MemberExpression"].includes(target.type)) {
      const k = kind(target.base, ctx), base = expr(target.base, ctx);
      const key = target.type === "MemberExpression" ? JSON.stringify(target.identifier.name) : expr(target.index, ctx);
      if (k === "map") return value?.type === "NilLiteral" ? `${base}.delete(${key});` : `${base}.set(${key}, ${rhs});`;
      if (target.type === "IndexExpression" && !k) report(target, "LUA2TS_MIGRATION_TABLE", "Indexed assignment needs an explicit table kind.");
      if (value?.type === "NilLiteral") return `delete ${expr(target, ctx)};`;
    }
    return `${expr(target, ctx)} = ${rhs};`;
  }
  function comments(node: Node, level: number): string {
    return (ast.comments || []).filter((c: Node) => c.loc.start.line >= (node.__commentStart || 0) && c.range[1] <= node.range[0] && !seenComments.has(c)).map((c: Node) => {
      seenComments.add(c);
      return c.value.split(/\r?\n/).map((line: string) => pad(level) + "//" + line + "\n").join("");
    }).join("");
  }
  const seenComments = new Set<Node>();
  function stmt(node: Node, ctx: Context): string {
    stats.statements++;
    const p = pad(ctx.level), prefix = comments(node, ctx.level);
    let out = "";
    switch (node.type) {
      case "LocalStatement": {
        if (node.variables.length > 1 || node.init.length > 1) {
          const names = node.variables.map((v: Node) => bindings.bindingOf(v)?.emittedName || v.name);
          const tail = node.init.length === 1 && returns.expanded(node.init[0]);
          if (tail && tail.tuple && tail.counts?.every(n => n >= names.length)) {
            const explicit = node.variables.some((v: Node) => profile.types?.[ctx.method + "." + v.name] || profile.types?.[luaPath(v, ctx) || ""]);
            const types = explicit ? `: [${node.variables.map((v: Node) => typeOf(v, ctx)).join(", ")}, ...any[]]` : "";
            out = `${p}let [${names.join(", ")}]${types} = ${call(node.init[0], ctx)};\n`;
          } else {
            const saved = fresh("values");
            out = `${p}const ${saved}: any[] = [${values(node.init, ctx).join(", ")}];\n`;
            const types = node.variables.map((v: Node) => typeOf(v, ctx));
            out += `${p}let [${names.join(", ")}]: [${types.join(", ")}] = [${names.map((_n: string, i: number) => `${saved}[${i}]`).join(", ")}];\n`;
          }
          break;
        }
        const v = node.variables[0], init = node.init[0];
        out = `${p}let ${bindings.bindingOf(v)?.emittedName || v.name}: ${typeOf(v, ctx)} = ${expr(init, ctx, kind(v, ctx))};\n`; break;
      }
      case "AssignmentStatement":
        if (node.variables.length !== 1 || node.init.length !== 1) {
          if (node.variables.some((v: Node) => v.type !== "Identifier" || !bindings.bindingOf(v))) report(node, "LUA2TS_MIGRATION_ASSIGNMENT", "Parallel member/index assignment still needs a verified address-evaluation contract.");
          const saved = fresh("values");
          out = `${p}const ${saved}: any[] = [${values(node.init, ctx).join(", ")}];\n`;
          for (let i = node.variables.length - 1; i >= 0; i--) {
            if (bindings.bindingOf(node.variables[i]) === ctx.self && ctx.self) report(node.variables[i], "LUA2TS_MIGRATION_SELF", "Rebinding implicit self cannot be translated to this.");
            out += `${p}${expr(node.variables[i], ctx)} = ${saved}[${i}];\n`;
          }
          break;
        }
        out = `${p}${assign(node.variables[0], node.init[0], ctx)}\n`; break;
      case "CallStatement": {
        const callNode = node.expression;
        if (isGlobal(callNode.base, "pcall") && argNodes(callNode).length === 1 && argNodes(callNode)[0]?.type === "FunctionDeclaration") {
          out = `${p}try {\n${body(argNodes(callNode)[0].body, { ...ctx, level: ctx.level + 1 })}${p}} catch (__error) {\n${p}    // Original pcall discards the error.\n${p}}\n`;
          // Return in the callback must not return from the enclosing business method.
          walk(argNodes(callNode)[0], s => { if (s.type === "ReturnStatement") report(s, "LUA2TS_MIGRATION_PCALL", "pcall callbacks containing return need a separate function boundary."); });
        } else out = `${p}${call(callNode, ctx)};\n`;
        break;
      }
      case "ReturnStatement": {
        const info = ctx.fn ? returns.ofFunction(ctx.fn) : returns.root();
        const actual = returns.list(node.arguments);
        if (actual && info.counts && actual.some(n => !info.counts!.includes(n))) report(node, "LUA2TS_MIGRATION_RETURN_CONTRACT", "Return count disagrees with the function's configured contract.");
        out = info.tuple ? `${p}return [${values(node.arguments, ctx).join(", ")}];\n`
          : `${p}return${node.arguments.length ? " " + scalarResult(node.arguments, ctx) : ""};\n`;
        break;
      }
      case "IfStatement":
        node.clauses.forEach((c: Node, i: number) => { out += `${i ? p + "else " : p}${c.condition ? `if (${truth(c.condition, ctx)}) ` : ""}{\n${body(c.body, { ...ctx, level: ctx.level + 1 })}${p}}\n`; }); break;
      case "WhileStatement": out = `${p}while (${truth(node.condition, ctx)}) {\n${body(node.body, { ...ctx, level: ctx.level + 1 })}${p}}\n`; break;
      case "DoStatement": out = `${p}{\n${body(node.body, { ...ctx, level: ctx.level + 1 })}${p}}\n`; break;
      case "BreakStatement": out = `${p}break;\n`; break;
      case "ForNumericStatement": {
        const start = fresh("start"), end = fresh("end"), step = fresh("step"), control = fresh("index"), name = bindings.bindingOf(node.variable)!.emittedName;
        out = `${p}{\n${p}    const ${start} = ${expr(node.start, ctx)}, ${end} = ${expr(node.end, ctx)}, ${step} = ${node.step ? expr(node.step, ctx) : "1"};\n${p}    for (let ${control} = ${start}; ${step} > 0 ? ${control} <= ${end} : ${control} >= ${end}; ${control} += ${step}) {\n${p}        let ${name} = ${control};\n${body(node.body, { ...ctx, level: ctx.level + 2 })}${p}    }\n${p}}\n`; break;
      }
      case "ForGenericStatement": {
        const it = node.iterators[0], args = it && argNodes(it), k = args && kind(args[0], ctx);
        if (node.iterators.length !== 1 || !it || !isGlobal(it.base, "pairs") && !isGlobal(it.base, "ipairs") || args.length !== 1 || !k || node.variables.length > 2) { report(node, "LUA2TS_MIGRATION_ITERATOR", "Iteration requires pairs/ipairs over a table with a configured kind."); break; }
        if (isGlobal(it.base, "ipairs") && k !== "array") report(node, "LUA2TS_MIGRATION_ITERATOR", "ipairs requires a dense array contract.");
        const value = expr(args[0], ctx), key = bindings.bindingOf(node.variables[0])!.emittedName, item = node.variables[1] && bindings.bindingOf(node.variables[1])!.emittedName;
        if (k === "map") out = `${p}for (const [${key}${item ? ", " + item : ""}] of ${value}) {\n`;
        else if (k === "array" && isGlobal(it.base, "ipairs")) {
          const owner = fresh("table");
          out = `${p}{\n${p}    const ${owner} = ${value};\n${p}    for (let ${key} = 1; ${key} <= ${owner}.length && ${owner}[${key} - 1] != null; ${key}++) {\n`;
          if (item) out += `${p}        const ${item} = ${owner}[${key} - 1];\n`;
        } else {
          const owner = fresh("table");
          out = `${p}{\n${p}    const ${owner} = ${value};\n${p}    for (const ${key} of ${k === "array" ? `Object.keys(${owner}).map(key => Number(key) + 1)` : `Object.keys(${owner})`}) {\n`;
          if (item) out += `${p}        const ${item} = ${owner}[${k === "array" ? key + " - 1" : key}];\n`;
        }
        out += body(node.body, { ...ctx, level: ctx.level + (k === "map" ? 1 : 2) });
        out += k === "map" ? `${p}}\n` : `${p}    }\n${p}}\n`; break;
      }
      case "FunctionDeclaration": {
        if (node.identifier?.type !== "Identifier" || !node.isLocal) { report(node, "LUA2TS_MIGRATION_FUNCTION", "Only local functions and class methods are supported."); break; }
        stats.functions++;
        const inner = { ...ctx, method: returns.label(node), fn: node };
        out = `${p}function ${bindings.bindingOf(node.identifier)!.emittedName}(${params(node, inner)}): ${returnType(node, inner)} {\n${functionBody(node, { ...inner, level: ctx.level + 1 })}${p}}\n`; break;
      }
      default: report(node, "LUA2TS_MIGRATION_STATEMENT", `Unsupported statement: ${node.type}`);
    }
    return prefix + out;
  }
  function body(nodes: Node[], ctx: Context): string { return nodes.map(n => stmt(n, ctx)).join(""); }
  function classCode(cls: { node: Node; call: Node; name: string; methods: Node[] }): string {
    const fields = new Map<string, { node: Node; ctx: Context }>();
    for (const method of cls.methods) {
      const ctx = { level: 1, method: cls.name + "." + method.identifier.identifier.name, self: bindings.selfOf(method) };
      walk(method, n => {
        if (n.type === "MemberExpression" && n.base.type === "Identifier" && bindings.bindingOf(n.base) === ctx.self && n.indexer === ".") fields.set(n.identifier.name, { node: n, ctx });
      });
    }
    for (const method of cls.methods) fields.delete(method.identifier.identifier.name);
    const methodNames = new Set<string>();
    for (const method of cls.methods) {
      const name = method.identifier.identifier.name;
      if (methodNames.has(name)) report(method, "LUA2TS_MIGRATION_CLASS", `Repeated method ${name} needs review before class emission.`);
      methodNames.add(name);
    }
    let out = comments(cls.node, 0) + `export class ${cls.name}${cls.call.arguments[1] ? " extends " + expr(cls.call.arguments[1], { level: 0 }) : ""} {\n`;
    for (const [name, field] of fields) out += `    ${name}!: ${typeOf(field.node, field.ctx)};\n`;
    for (const method of cls.methods) {
      stats.functions++;
      const name = method.identifier.identifier.name;
      const ctx: Context = { level: 1, method: cls.name + "." + name, self: bindings.selfOf(method), fn: method };
      if (name === "constructor") report(method, "LUA2TS_MIGRATION_CLASS", "Lua method named constructor conflicts with the TS constructor.");
      out += "\n" + comments(method, 1) + `    ${method.identifier.indexer === "." ? "static " : ""}${name}(${params(method, ctx)}): ${returnType(method, ctx)} {\n${functionBody(method, { ...ctx, level: 2 })}    }\n`;
    }
    return out + "}\n";
  }
  let output = "";
  for (const node of ast.body) {
    if (methodNodes.has(node)) continue;
    if (classNodes.has(node)) output += classCode([...classes.values()].find(c => c.node === node)!);
    else if (node.type === "ReturnStatement") {
      if (!returns.root().counts) report(node, "LUA2TS_MIGRATION_RETURN_CONTRACT", "The module return count cannot be determined; configure the unresolved callee contract.");
      output += comments(node, 0) + `export default ${returns.root().tuple ? `[${values(node.arguments, { level: 0 }).join(", ")}]` : scalarResult(node.arguments, { level: 0 })};\n`;
    } else output += stmt(node, { level: 0 });
  }
  output += comments({ range: [source.length, source.length] }, 0);
  // Helpers are deliberately small and local; business logic stays in ordinary methods.
  const helperCode: string[] = [];
  if (helpers.has("and") || helpers.has("or")) helper("truthy");
  for (const [key, name] of helpers) {
    if (key === "truthy") helperCode.push(`function ${name}(value: any): boolean { return value !== undefined && value !== null && value !== false; }`);
    if (key === "and" || key === "or") helperCode.push(`function ${name}(value: any, next: () => any): any { return ${helpers.get("truthy")!}(value) ? ${key === "and" ? "next() : value" : "value : next()"}; }`);
    if (key === "type") helperCode.push(`function ${name}(value: any): string { return value == null ? "nil" : typeof value === "object" ? "table" : typeof value; }`);
    if (key === "mod") helperCode.push(`function ${name}(left: number, right: number): number { return left - Math.floor(left / right) * right; }`);
    if (key === "concat") helperCode.push(`function ${name}(left: any, right: any): string {\n    if ((typeof left !== "string" && typeof left !== "number") || (typeof right !== "string" && typeof right !== "number")) throw new TypeError("concatenation requires string or number");\n    return String(left) + String(right);\n}`);
  }
  const importCode = [...imports.values()].map(i => i.imported === "*" ? `import * as ${i.local} from ${JSON.stringify(i.from)};` : i.imported === "default" ? `import ${i.local} from ${JSON.stringify(i.from)};` : `import { ${i.imported}${i.local === i.imported ? "" : " as " + i.local} } from ${JSON.stringify(i.from)};`).join("\n");
  output = `/* Migration draft from ${(options.sourceName || "Lua source").replace(/\*\//g, "* /").replace(/[\r\n]/g, " ")}; ES2015 + TypeScript types. Review before integration. */\n${importCode}\n${helperCode.join("\n")}\n\n${output}`;
  diagnostics.push(...checkMigrationEs2015(output, options.sourceName || "migration.ts"));
  const blocked = diagnostics.some(d => d.severity === "error");
  return { code: blocked ? "" : output, blocked, ...(blocked && options.includeBlockedPreview ? { previewCode: output } : {}), diagnostics, stats };
}

/** Check source syntax, rather than relying on tsc to downlevel newer features. */
export function checkMigrationEs2015(code: string, sourceName: string): Diagnostic[] {
  const ast = ts.createSourceFile(sourceName + ".ts", code, ts.ScriptTarget.ES2015, true);
  const diagnostics: Diagnostic[] = [];
  const add = (node: ts.Node, message: string) => {
    const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast));
    diagnostics.push({ severity: "error", code: "LUA2TS_MIGRATION_ES2015", message, sourceKind: "typescript", sourceName, line: pos.line + 1, column: pos.character + 1 });
  };
  for (const d of (ast as any).parseDiagnostics as ts.Diagnostic[]) {
    const pos = ast.getLineAndCharacterOfPosition(d.start || 0);
    diagnostics.push({ severity: "error", code: `TS${d.code}`, message: ts.flattenDiagnosticMessageText(d.messageText, " "), sourceKind: "typescript", sourceName, line: pos.line + 1, column: pos.character + 1 });
  }
  function visit(node: ts.Node): void {
    if (ts.isAwaitExpression(node) || ts.isSpreadAssignment(node) || ts.isCatchClause(node) && !node.variableDeclaration
      || node.kind === ts.SyntaxKind.QuestionDotToken || node.kind === ts.SyntaxKind.QuestionQuestionToken
      || node.kind === ts.SyntaxKind.AsteriskAsteriskToken || node.kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken
      || node.kind === ts.SyntaxKind.QuestionQuestionEqualsToken || node.kind === ts.SyntaxKind.BarBarEqualsToken || node.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
      || node.kind === ts.SyntaxKind.AsyncKeyword || ts.isForOfStatement(node) && node.awaitModifier) add(node, "Runtime syntax newer than ES2015 is forbidden in migration output.");
    if (ts.isPropertyAccessExpression(node)) {
      const root = node.expression.getText(ast), name = node.name.text;
      if (root === "Object" && ["entries", "values", "fromEntries", "getOwnPropertyDescriptors", "hasOwn"].includes(name)
        || ["padStart", "padEnd", "flat", "flatMap", "at", "includes", "replaceAll", "trimStart", "trimEnd"].includes(name)) add(node, `API ${root}.${name} requires a library newer than ES2015.`);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return diagnostics;
}
