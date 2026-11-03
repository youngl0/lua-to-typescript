import { parse } from "luaparse";
import type { ConvertOptions, ConvertResult, Diagnostic } from "./types.js";
import { semanticSafety } from "./semantic-safety.js";
import { resolveBindings } from "./lexical-bindings.js";
import { expressionParentheses } from "./expression-parentheses.js";
import { valueFacts } from "./value-facts.js";
import { analyzeCalls, fieldName } from "./call-analysis.js";
import { CLASS_CONTRACT } from "./class-contract.js";
import { convertMigration } from "./migration.js";

type Node = any;

interface Context {
  indent: number;
  inFunction: boolean;
  selfAsThis: boolean;
  /** Class owning the currently translated colon method, if statically known. */
  methodOwner?: string;
}

const RUNTIME_IMPORTS = [
  "luaAnd",
  "luaCall",
  "luaFieldCall",
  "luaMethodCall",
  "luaClass",
  "luaClassUnverified",
  "luaConcat",
  "luaFirst",
  "luaGet",
  "luaSet",
  "luaGetmetatable",
  "luaIpairs",
  "luaIterator",
  "luaLen",
  "luaMulti",
  "luaNot",
  "luaNumericFor",
  "luaOr",
  "luaPairs",
  "luaRawget",
  "luaRawset",
  "luaSetmetatable",
  "luaTable",
  "luaTonumber",
  "luaTostring",
  "luaTruthy",
  "luaType",
  "luaSelect",
  "luaUnpack",
  "luaValues",
  "luaWithValue",
].join(", ");

const BUILTIN_CALLS: Record<string, string> = {
  getmetatable: "luaGetmetatable",
  rawget: "luaRawget",
  rawset: "luaRawset",
  setmetatable: "luaSetmetatable",
  tonumber: "luaTonumber",
  tostring: "luaTostring",
  type: "luaType",
  select: "luaSelect",
  unpack: "luaUnpack",
};

const LUA51_ENVIRONMENT_CALLS = new Set(["getfenv", "setfenv", "module", "loadstring", "newproxy"]);

export function convertLua(source: string, options: ConvertOptions): ConvertResult {
  if (options.mode === "migration") return convertMigration(source, options);
  const sourceName = options.sourceName ?? "<Lua source>";
  const diagnostics: Diagnostic[] = [];
  if (options.classContract !== undefined && options.classContract !== CLASS_CONTRACT) diagnostics.push({ severity: "error", code: "LUA2TS_CLASS_CONTRACT_UNKNOWN", message: "Unknown class contract.", sourceName, sourceKind: "lua", line: 1, column: 1 });
  const stats = { statements: 0, functions: 0, tables: 0 };
  let ast: any;
  try {
    ast = parse(source, {
      luaVersion: "5.1",
      comments: true,
      locations: true,
      ranges: true,
      scope: true,
    });
  } catch (failure) {
    const error = failure as { message: string; line?: number; column?: number };
    return { code: "", blocked: true, stats, diagnostics: [{ severity: "error", code: "LUA2TS_PARSE_ERROR", message: error.message, sourceName, sourceKind: "lua", line: error.line, column: error.column == null ? undefined : error.column + 1 }] };
  }
  const bindings = resolveBindings(ast);
  const calls = analyzeCalls(ast, bindings, options.classContract === CLASS_CONTRACT);
  const facts = valueFacts(bindings, calls);
  const parenthesized = expressionParentheses(source, ast);
  let temporary = 0;
  const localName = (node: Node): string => bindings.bindingOf(node)?.emittedName ?? node.name;
  diagnostics.push(...semanticSafety(ast, sourceName, bindings, calls, options.classContract));
  if (options.mode === "syntax") diagnostics.push({ severity: "error", code: "LUA2TS_SYNTAX_PREVIEW", message: "Syntax mode is an unverified diagnostic preview, not publishable conversion.", sourceName, sourceKind: "lua", line: 1, column: 1 });
  const comments: Node[] = [...(ast.comments ?? [])].sort((a, b) => a.range[0] - b.range[0]);
  let commentIndex = 0;
  const compatible = options.mode === "compatible";
  const runtimeImport = options.runtimeImport ?? "./lua-runtime.js";

  function report(node: Node | undefined, severity: Diagnostic["severity"], code: string, message: string): void {
    diagnostics.push({
      severity,
      code,
      message,
      sourceName,
      sourceKind: "lua",
      line: node?.loc?.start?.line,
      column: node?.loc?.start?.column != null ? node.loc.start.column + 1 : undefined,
    });
  }

  const pad = (level: number): string => "    ".repeat(level);
  const identifierName = (node: Node): string => node?.name ?? "unknown";
  const isIdentifier = (value: string): boolean => /^[A-Za-z_$][\w$]*$/.test(value);

  function decodeLuaString(raw: string): string {
    if (raw.startsWith("[")) {
      return raw.replace(/^\[=*\[\r?\n?/, "").replace(/\]=*\]$/, "");
    }
    const quote = raw[0];
    const input = raw.slice(1, -1);
    let result = "";
    for (let index = 0; index < input.length; index += 1) {
      const character = input[index];
      if (character !== "\\") {
        result += character;
        continue;
      }
      const next = input[++index];
      const escapes: Record<string, string> = {
        a: "\u0007", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\u000b",
        "\\": "\\", "\"": "\"", "'": "'",
      };
      if (next in escapes) result += escapes[next];
      else if (next === "\n") result += "\n";
      else if (next === "\r") {
        if (input[index + 1] === "\n") index += 1;
        result += "\n";
      } else if (next === "z") {
        while (/\s/.test(input[index + 1] ?? "")) index += 1;
      } else if (next === "x") {
        const hex = input.slice(index + 1, index + 3);
        result += String.fromCodePoint(Number.parseInt(hex, 16));
        index += 2;
      } else if (/\d/.test(next)) {
        const match = input.slice(index).match(/^\d{1,3}/)?.[0] ?? next;
        result += String.fromCodePoint(Number.parseInt(match, 10));
        index += match.length - 1;
      } else {
        result += next ?? "";
      }
    }
    void quote;
    return result;
  }

  function renderComment(comment: Node, indent: number): string {
    const prefix = pad(indent);
    const raw: string = comment.raw ?? "";
    if (raw.startsWith("--[[") || /^--\[=+\[/.test(raw)) {
      const content = raw.replace(/^--\[=*\[/, "").replace(/\]=*\]$/, "");
      return `${prefix}/*${content.replace(/\*\//g, "* /")}*/\n`;
    }
    return `${prefix}//${raw.startsWith("--") ? raw.slice(2) : raw}\n`;
  }

  function leadingComments(line: number, indent: number): string {
    let result = "";
    while (commentIndex < comments.length && comments[commentIndex].loc.start.line <= line) {
      result += renderComment(comments[commentIndex], indent);
      commentIndex += 1;
    }
    return result;
  }

  function property(base: string, key: string): string {
    return isIdentifier(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
  }

  function localRegister(node: Node): boolean {
    return node?.type === "Identifier" && !!bindings.bindingOf(node) && !bindings.isUpvalue(node);
  }

  function mayCall(node: Node): boolean {
    if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return false;
    if (["CallExpression", "TableCallExpression", "StringCallExpression"].includes(node.type)) return true;
    return Object.entries(node).some(([key, value]) => !["loc", "range", "comments", "globals"].includes(key)
      && (Array.isArray(value) ? value.some(mayCall) : mayCall(value)));
  }

  function tableExpression(node: Node, context: Context): string {
    stats.tables += 1;
    if (compatible) {
      const fields: string[] = [];
      let tail: string | undefined;
      node.fields.forEach((field: Node, index: number) => {
        if (field.type === "TableValue") {
          if (index === node.fields.length - 1 && expands(field.value)) {
            tail = `() => ${valueList([field.value], context)}`;
          } else {
            fields.push(`() => ({ kind: "value", value: ${expression(field.value, context)} })`);
          }
        } else if (field.type === "TableKeyString") {
          fields.push(`() => ({ kind: "key", key: ${JSON.stringify(identifierName(field.key))}, value: ${expression(field.value, context)} })`);
        } else {
          const key = `key: ${expression(field.key, context)}`;
          const value = `value: ${expression(field.value, context)}`;
          // Lua SETTABLE can still reference a local key register after the
          // value expression runs; upvalues/computed keys are loaded earlier.
          fields.push(`() => ({ kind: "key", ${localRegister(field.key) ? `${value}, ${key}` : `${key}, ${value}`} })`);
        }
      });
      return `luaTable([${fields.join(", ")}]${tail ? `, ${tail}` : ""})`;
    }

    const allValues = node.fields.every((field: Node) => field.type === "TableValue");
    if (allValues) {
      return `[undefined${node.fields.length ? ", " : ""}${node.fields.map((field: Node, index: number) =>
        field.value.type === "VarargLiteral" && index !== node.fields.length - 1 ? "luaArgs[0]" : expression(field.value, context)
      ).join(", ")}]`;
    }
    let implicit = 1;
    const fields = node.fields.map((field: Node, index: number) => {
      if (field.type === "TableValue") {
        if (field.value.type === "VarargLiteral") {
          return index === node.fields.length - 1
            ? `...Object.fromEntries(luaArgs.map((value, index) => [${implicit} + index, value]))`
            : `${implicit++}: luaArgs[0]`;
        }
        return `${implicit++}: ${expression(field.value, context)}`;
      }
      if (field.type === "TableKeyString") {
        const key = identifierName(field.key);
        return `${isIdentifier(key) ? key : JSON.stringify(key)}: ${expression(field.value, context)}`;
      }
      return `[${expression(field.key, context)}]: ${expression(field.value, context)}`;
    });
    return `{ ${fields.join(", ")} }`;
  }

  function functionExpression(node: Node, context: Context): string {
    stats.functions += 1;
    const parameters = renderParameters(node.parameters ?? []);
    const inner = { ...context, indent: context.indent + 1, inFunction: true };
    return `(${parameters}) => {\n${functionBody(node.body, inner)}${pad(context.indent)}}`;
  }

  function renderParameters(parameters: Node[]): string {
    return parameters.map((parameter) =>
      parameter.type === "VarargLiteral" ? "...luaArgs: any[]" : `${localName(parameter)}: any = undefined`
    ).join(", ");
  }

  function callExpression(node: Node, context: Context): string {
    const name = fieldName(node.base);
    if (compatible && name !== undefined) {
      if (node.base.type === "MemberExpression" && node.base.indexer === ":") {
        return `luaMethodCall(${expression(node.base.base, context)}, ${JSON.stringify(name)}, () => ${valueList(node.arguments ?? [], context)})`;
      }
      return `luaFieldCall(${expression(node.base, context)}, ${valueList(node.arguments ?? [], context)}, ${JSON.stringify(name)})`;
    }
    let base = expression(node.base, context);
    if (node.base.type === "Identifier" && node.base.name === "class" && !bindings.bindingOf(node.base)) {
      base = compatible && options.classContract === CLASS_CONTRACT ? "luaClass" : "luaClassUnverified";
    }
    // Legacy syntax-only diagnostic rendering. Publishable compatible methods
    // already took the explicit receiver/field-call path above.
    const member = node.base;
    const parent = member?.base;
    const firstArgument = node.arguments?.[0];
    if (context.selfAsThis && context.methodOwner
      && member?.type === "MemberExpression" && member.indexer === "."
      && parent?.type === "MemberExpression" && parent.identifier?.name === "super"
      && parent.base?.type === "Identifier" && parent.base.name === context.methodOwner
      && firstArgument?.type === "Identifier" && bindings.bindingOf(firstArgument)?.kind === "self") {
      const args = node.arguments.slice(1);
      const rendered = compatible ? `...${valueList(args, context)}` : args.map((argument: Node) => expression(argument, context)).join(", ");
      return `${base}.call(this${args.length ? `, ${rendered}` : ""})`;
    }
    if (node.base.type === "Identifier" && !bindings.bindingOf(node.base) && LUA51_ENVIRONMENT_CALLS.has(node.base.name)) {
      report(
        node,
        "error",
        "LUA2TS_LUA51_ENVIRONMENT",
        `Lua 5.1 ${node.base.name}() depends on interpreter environment behavior and requires a project-specific adapter.`,
      );
    }
    if (compatible && node.base.type === "Identifier" && !bindings.bindingOf(node.base) && BUILTIN_CALLS[node.base.name]) {
      base = BUILTIN_CALLS[node.base.name];
    }
    if (node.base.type === "FunctionDeclaration") base = `(${base})`;
    if (compatible && node.base.type !== "MemberExpression") return `luaCall(${base}, ${valueList(node.arguments ?? [], context)})`;
    const args = compatible ? `...${valueList(node.arguments ?? [], context)}` : (node.arguments ?? []).map((argument: Node) => expression(argument, context)).join(", ");
    return `${base}(${args})`;
  }

  function expands(node: Node): boolean {
    return node && ["CallExpression", "TableCallExpression", "StringCallExpression", "VarargLiteral"].includes(node.type) && !parenthesized.has(node);
  }

  function expression(node: Node, context: Context, expand = false): string {
    const code = rawExpression(node, context);
    if (compatible && node && ["CallExpression", "TableCallExpression", "StringCallExpression", "VarargLiteral"].includes(node.type) && (!expand || parenthesized.has(node))) return `luaFirst(${code})`;
    return code;
  }

  function valueList(nodes: Node[], context: Context, wanted?: number): string {
    // Expansion belongs to the expression-list position, not the callee's
    // statically guessed return count. Parentheses can still force contraction.
    const values = nodes.map((node, i) => expression(node, context, i === nodes.length - 1));
    return compatible ? `luaValues([${values.join(", ")}]${wanted === undefined ? "" : `, ${wanted}`})` : `[${values.join(", ")}]`;
  }

  function rawExpression(node: Node, context: Context): string {
    if (!node) return "undefined";
    switch (node.type) {
      case "Identifier":
        if (context.selfAsThis && bindings.bindingOf(node)?.kind === "self") return "this";
        return localName(node);
      case "NilLiteral": return "undefined";
      case "BooleanLiteral": return String(node.value);
      // Lua decimal literals permit padding zeros; TS interprets/rejects them
      // as legacy octal. Strip decimal padding without changing hex/exponents.
      case "NumericLiteral": return node.raw.replace(/^0+(?=\d)/, "");
      case "StringLiteral": return JSON.stringify(decodeLuaString(node.raw));
      case "VarargLiteral": return compatible ? "luaMulti(luaArgs)" : "...luaArgs";
      case "TableConstructorExpression": return tableExpression(node, context);
      case "MemberExpression": {
        const base = expression(node.base, context);
        if (compatible) return `luaGet(${base}, ${JSON.stringify(identifierName(node.identifier))})`;
        return property(base, identifierName(node.identifier));
      }
      case "IndexExpression":
        if (compatible) {
          if (localRegister(node.base) && mayCall(node.index)) {
            const key = `$luaKey${++temporary}`;
            return `luaWithValue(${expression(node.index, context)}, (${key}) => luaGet(${expression(node.base, context)}, ${key}))`;
          }
          return `luaGet(${expression(node.base, context)}, ${expression(node.index, context)})`;
        }
        return `${expression(node.base, context)}[${expression(node.index, context)}]`;
      case "FunctionDeclaration": return functionExpression(node, context);
      case "CallExpression": return callExpression(node, context);
      case "TableCallExpression": return callExpression({ ...node, arguments: [node.arguments] }, context);
      case "StringCallExpression": return callExpression({ ...node, arguments: [node.argument] }, context);
      case "UnaryExpression": {
        const value = expression(node.argument, context);
        if (node.operator === "not") return compatible ? `luaNot(${value})` : `!(${value})`;
        if (node.operator === "#") return compatible ? `luaLen(${value})` : `(${value}).length`;
        return `${node.operator}(${value})`;
      }
      case "LogicalExpression": {
        const left = expression(node.left, context);
        const right = expression(node.right, context);
        if (compatible) {
          return node.operator === "and"
            ? `luaAnd(() => ${left}, () => ${right})`
            : `luaOr(() => ${left}, () => ${right})`;
        }
        return `(${left} ${node.operator === "and" ? "&&" : "||"} ${right})`;
      }
      case "BinaryExpression": {
        const left = expression(node.left, context);
        const right = expression(node.right, context);
        if (compatible && ["==", "~="].includes(node.operator) && localRegister(node.left) && mayCall(node.right)) {
          const saved = `$luaRight${++temporary}`;
          return `luaWithValue(${right}, (${saved}) => (${left} ${node.operator === "==" ? "===" : "!=="} ${saved}))`;
        }
        if (compatible && node.operator === "..") return `luaConcat(${left}, ${right})`;
        const operators: Record<string, string> = { "~=": "!==", "==": "===", "..": "+", "^": "**" };
        return `(${left} ${operators[node.operator] ?? node.operator} ${right})`;
      }
      default:
        report(node, "error", "LUA2TS_UNSUPPORTED_EXPRESSION", `Unsupported expression node: ${node.type}`);
        return `undefined /* unsupported ${node.type} */`;
    }
  }

  function condition(node: Node, context: Context): string {
    const value = expression(node, context);
    return compatible ? `luaTruthy(${value})` : value;
  }

  function assignmentValues(values: Node[], wanted: number, context: Context): string {
    return valueList(values, context, wanted);
  }

  function functionTarget(node: Node, context: Context): { target: string; selfAsThis: boolean } | undefined {
    const id = node.identifier;
    if (!id || id.type === "Identifier") return undefined;
    if (id.type === "MemberExpression" && id.indexer === ":") {
      return {
        target: property(`${expression(id.base, context)}.prototype`, identifierName(id.identifier)),
        selfAsThis: true,
      };
    }
    return { target: expression(id, context), selfAsThis: false };
  }

  function statement(node: Node, context: Context): string {
    stats.statements += 1;
    const p = pad(context.indent);
    let output = leadingComments(node.loc?.start?.line ?? Number.MAX_SAFE_INTEGER, context.indent);
    switch (node.type) {
      case "LocalStatement": {
        if (node.variables.length === 1 && node.init.length <= 1) {
          const initializer = node.init[0];
          // These runtime operations already return any. Other Lua slots keep
          // an annotation so TS narrowing cannot forbid later dynamic values.
          const inferredAny = compatible && initializer && (["TableConstructorExpression", "IndexExpression", "CallExpression", "TableCallExpression", "StringCallExpression", "VarargLiteral"].includes(initializer.type) || initializer.type === "MemberExpression" && facts.table(initializer.base));
          return output + `${p}let ${localName(node.variables[0])}${inferredAny ? "" : ": any"}${initializer ? ` = ${expression(initializer, context)}` : ""};\n`;
        }
        const variables = node.variables.map((variable: Node) => expression(variable, context));
        output += `${p}let [${variables.join(", ")}] = ${assignmentValues(node.init, variables.length, context)};\n`;
        return output;
      }
      case "AssignmentStatement": {
        if (compatible) {
          const inner = { ...context, indent: context.indent + 1 };
          const q = pad(inner.indent);
          output += `${p}{\n`;
          type Address = { text: string; binding?: ReturnType<typeof bindings.bindingOf> };
          const pending: Address[] = [];
          function address(value: Node, label: string): Address {
            const binding = value?.type === "Identifier" ? bindings.bindingOf(value) : undefined;
            // Lua 5.1 retains references to local registers, but loads upvalues
            // and computed expressions immediately. A later local LHS snapshots
            // conflicting earlier addresses at the point that LHS is encountered.
            if (binding && !bindings.isUpvalue(value)) { const entry = { text: expression(value, inner), binding }; pending.push(entry); return entry; }
            const text = `$lua${label}${++temporary}`;
            output += `${q}const ${text} = ${expression(value, inner)};\n`;
            return { text };
          }
          const targets = node.variables.map((target: Node) => {
            if (target.type === "Identifier") {
              const binding = bindings.bindingOf(target);
              const conflicts = pending.filter(entry => entry.binding && entry.binding === binding);
              if (conflicts.length) {
                const snapshot = `$luaAddress${++temporary}`;
                output += `${q}const ${snapshot} = ${localName(target)};\n`;
                conflicts.forEach(entry => { entry.text = snapshot; entry.binding = undefined; });
              }
              return { identifier: localName(target) };
            }
            const base = address(target.base, "Target");
            const key = target.type === "MemberExpression" ? { text: JSON.stringify(target.identifier.name) } : address(target.index, "Key");
            return { base, key, native: target.type === "MemberExpression" && !facts.table(target.base) };
          });
          const values = `$luaValues${++temporary}`;
          output += `${q}const ${values} = ${assignmentValues(node.init, targets.length, inner)};\n`;
          targets.forEach((_target: any, offset: number) => {
            const index = targets.length - 1 - offset;
            const target = targets[index];
            output += target.identifier ? `${q}${target.identifier} = ${values}[${index}];\n` : target.native ? `${q}${target.base!.text}[${target.key!.text}] = ${values}[${index}];\n` : `${q}luaSet(${target.base!.text}, ${target.key!.text}, ${values}[${index}]);\n`;
          });
          return output + `${p}}\n`;
        }
        const variables = node.variables.map((variable: Node) => expression(variable, context));
        if (variables.length === 1 && node.init.length === 1) {
          return output + `${p}${variables[0]} = ${compatible ? `luaFirst(${expression(node.init[0], context)})` : expression(node.init[0], context)};\n`;
        }
        return output + `${p}[${variables.join(", ")}] = ${assignmentValues(node.init, variables.length, context)};\n`;
      }
      case "CallStatement": return output + `${p}${expression(node.expression, context, true)};\n`;
      case "ReturnStatement": {
        if (compatible) {
          const value = node.arguments.length === 1 ? expression(node.arguments[0], context, true) : `luaMulti(${valueList(node.arguments, context)})`;
          return output + `${p}${context.inFunction ? "return" : "export default"} ${value};\n`;
        }
        if (!context.inFunction) return output + `${p}export default ${node.arguments.length === 1 ? expression(node.arguments[0], context) : `[${node.arguments.map((arg: Node) => expression(arg, context)).join(", ")}]`};\n`;
        if (!node.arguments.length) return output + `${p}return;\n`;
        if (node.arguments.length === 1) return output + `${p}return ${expression(node.arguments[0], context)};\n`;
        const values = node.arguments.map((argument: Node) => expression(argument, context));
        return output + `${p}return ${compatible ? `luaMulti([${values.join(", ")}])` : `[${values.join(", ")}]`};\n`;
      }
      case "BreakStatement": return output + `${p}break;\n`;
      case "GotoStatement":
        report(node, "error", "LUA2TS_GOTO", "Lua goto has no direct TypeScript equivalent.");
        return output + `${p}// TODO(lua2ts): goto ${identifierName(node.label)}\n`;
      case "LabelStatement":
        report(node, "warning", "LUA2TS_LABEL", "Lua labels are emitted as comments because goto is unsupported.");
        return output + `${p}// ::${identifierName(node.label)}::\n`;
      case "FunctionDeclaration": {
        stats.functions += 1;
        if (compatible && node.identifier?.type === "MemberExpression") {
          const self = bindings.selfOf(node);
          const parameters = [self ? `${self.emittedName}: any = undefined` : "", renderParameters(node.parameters ?? [])].filter(Boolean).join(", ");
          const inner = { indent: context.indent + 1, inFunction: true, selfAsThis: false };
          return output + `${p}luaSet(${expression(node.identifier.base, context)}, ${JSON.stringify(node.identifier.identifier.name)}, (${parameters}) => {\n${functionBody(node.body, inner)}${p}});\n`;
        }
        const target = functionTarget(node, context);
        const parameters = renderParameters(node.parameters ?? []);
        if (target) {
          const inner = { indent: context.indent + 1, inFunction: true, selfAsThis: target.selfAsThis || context.selfAsThis,
            methodOwner: target.selfAsThis && node.identifier.base?.type === "Identifier" ? node.identifier.base.name : context.methodOwner };
          output += `${p}${target.target} = function (this: any${parameters ? `, ${parameters}` : ""}) {\n`;
          output += functionBody(node.body, inner);
          return output + `${p}};\n`;
        }
        const name = localName(node.identifier);
        if (node.isLocal) {
          const inner = { ...context, indent: context.indent + 1, inFunction: true };
          output += `${p}let ${name}: any = (${parameters}) => {\n${functionBody(node.body, inner)}${p}};\n`;
          return output;
        }
        if (bindings.bindingOf(node.identifier)) {
          const inner = { ...context, indent: context.indent + 1, inFunction: true };
          return output + `${p}${name} = (${parameters}) => {\n${functionBody(node.body, inner)}${p}};\n`;
        }
        const inner = { indent: context.indent + 1, inFunction: true, selfAsThis: false };
        output += `${p}function ${name}(${parameters}) {\n${functionBody(node.body, inner)}${p}}\n`;
        return output;
      }
      case "IfStatement": {
        node.clauses.forEach((clause: Node, index: number) => {
          if (clause.type === "IfClause") output += `${p}if (${condition(clause.condition, context)}) {\n`;
          else if (clause.type === "ElseifClause") output += `${p}} else if (${condition(clause.condition, context)}) {\n`;
          else output += `${p}} else {\n`;
          output += body(clause.body, { ...context, indent: context.indent + 1 });
          void index;
        });
        return output + `${p}}\n`;
      }
      case "WhileStatement": {
        output += `${p}while (${condition(node.condition, context)}) {\n`;
        output += body(node.body, { ...context, indent: context.indent + 1 });
        return output + `${p}}\n`;
      }
      case "RepeatStatement": {
        output += `${p}while (true) {\n${body(node.body, { ...context, indent: context.indent + 1 })}`;
        return output + `${pad(context.indent + 1)}if (${condition(node.condition, context)}) break;\n${p}}\n`;
      }
      case "DoStatement": {
        output += `${p}{\n${body(node.body, { ...context, indent: context.indent + 1 })}`;
        return output + `${p}}\n`;
      }
      case "ForNumericStatement": {
        const variable = localName(node.variable);
        if (compatible) {
          output += `${p}for (const ${variable}$control of luaNumericFor(${expression(node.start, context)}, ${expression(node.end, context)}, ${node.step ? expression(node.step, context) : "1"})) {\n`;
          output += `${pad(context.indent + 1)}let ${variable}: any = ${variable}$control;\n`;
        } else {
          const step = node.step ? expression(node.step, context) : "1";
          output += `${p}for (let ${variable} = ${expression(node.start, context)}, __luaStep = ${step}; __luaStep > 0 ? ${variable} <= ${expression(node.end, context)} : ${variable} >= ${expression(node.end, context)}; ${variable} += __luaStep) {\n`;
        }
        output += body(node.body, { ...context, indent: context.indent + 1 });
        return output + `${p}}\n`;
      }
      case "ForGenericStatement": {
        const variables = node.variables.map((variable: Node) => localName(variable)).join(", ");
        const first = node.iterators[0];
        let iterator: string;
        if (compatible && first?.type === "CallExpression" && first.base?.type === "Identifier" && first.base.name === "pairs" && !bindings.bindingOf(first.base)) {
          iterator = `luaPairs(${expression(first.arguments[0], context)})`;
        } else if (compatible && first?.type === "CallExpression" && first.base?.type === "Identifier" && first.base.name === "ipairs" && !bindings.bindingOf(first.base)) {
          iterator = `luaIpairs(${expression(first.arguments[0], context)})`;
        } else {
          iterator = `luaIterator(${node.iterators.map((item: Node) => expression(item, context)).join(", ")})`;
          report(node, "error", "LUA2TS_GENERIC_ITERATOR", "Generic iterator requires a verified runtime adapter.");
        }
        output += `${p}for (const [${variables}] of ${iterator}) {\n`;
        output += body(node.body, { ...context, indent: context.indent + 1 });
        return output + `${p}}\n`;
      }
      default:
        report(node, "error", "LUA2TS_UNSUPPORTED_STATEMENT", `Unsupported statement node: ${node.type}`);
        return output + `${p}// TODO(lua2ts): unsupported ${node.type}\n`;
    }
  }

  function body(nodes: Node[], context: Context): string {
    return nodes.map((node) => statement(node, context)).join("");
  }

  function functionBody(nodes: Node[], context: Context): string {
    return body(nodes, context) + (compatible && nodes.at(-1)?.type !== "ReturnStatement" ? `${pad(context.indent)}return luaMulti([]);\n` : "");
  }

  let code = `/* Generated from ${(options.sourceName ?? "Lua source").replace(/\*\//g, "* /").replace(/[\r\n]/g, " ")} by lua2ts-offline (${options.mode} mode). */\n`;
  if (compatible) code += `import { ${RUNTIME_IMPORTS} } from ${JSON.stringify(runtimeImport)};\n\n`;
  else code += "declare function luaIterator(...values: any[]): Iterable<any[]>;\ndeclare function luaClassUnverified(...values: any[]): any;\n\n";
  code += body(ast.body, { indent: 0, inFunction: false, selfAsThis: false });
  while (commentIndex < comments.length) code += renderComment(comments[commentIndex++], 0);

  const blocked = diagnostics.some(item => item.severity === "error");
  return { code: blocked ? "" : code, blocked, ...(blocked && options.includeBlockedPreview ? { previewCode: code } : {}), diagnostics, stats };
}
