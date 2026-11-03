import type { Diagnostic } from "./types.js";
import type { LexicalBindings } from "./lexical-bindings.js";
import { valueFacts } from "./value-facts.js";
import { fieldName, type CallAnalysis } from "./call-analysis.js";
import { CLASS_CONTRACT, type ClassContract } from "./class-contract.js";

/** Admit only the verified language/runtime domains; retain explicit blockers for the rest. */
export function semanticSafety(ast: any, sourceName: string, bindings: LexicalBindings, calls: CallAnalysis, classContract?: ClassContract): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const safeGlobals = new Set(["type", "tostring", "select", "unpack"]);
  const facts = valueFacts(bindings, calls);
  let classMode = false;
  function findClass(node: any): void {
    if (!node || typeof node !== "object") return;
    if (calls.classCall(node)) classMode = true;
    for (const [key, value] of Object.entries(node)) if (!["loc", "range", "comments", "globals"].includes(key)) {
      if (Array.isArray(value)) value.forEach(findClass);
      else if (value && typeof value === "object") findClass(value);
    }
  }
  findClass(ast);
  if (classContract === CLASS_CONTRACT) safeGlobals.add("class");
  const known = new Set(["Chunk", "Identifier", "NilLiteral", "BooleanLiteral", "NumericLiteral", "StringLiteral", "LocalStatement", "AssignmentStatement", "CallStatement", "ReturnStatement", "FunctionDeclaration", "IfStatement", "IfClause", "ElseifClause", "ElseClause", "WhileStatement", "RepeatStatement", "DoStatement", "ForNumericStatement", "BreakStatement", "UnaryExpression", "BinaryExpression", "LogicalExpression", "CallExpression", "TableCallExpression", "StringCallExpression", "VarargLiteral", "TableConstructorExpression", "TableValue", "TableKeyString", "TableKey", "IndexExpression", "MemberExpression"]);
  function block(node: any, code: string, message: string): void {
    diagnostics.push({ severity: "error", code, message, sourceName, sourceKind: "lua", line: node.loc?.start.line, column: node.loc ? node.loc.start.column + 1 : undefined });
  }
  const numeric = (node: any): boolean => node?.type === "NumericLiteral" || (node?.type === "UnaryExpression" && node.operator === "-" && numeric(node.argument));
  const numberValue = (node: any): number => node.type === "NumericLiteral" ? node.value : -numberValue(node.argument);
  const ascii = (node: any): boolean => node?.type === "StringLiteral" && /^[\x20-\x7e]*$/.test(node.raw) && !node.raw.includes("\\");
  const integer = (node: any): boolean => numeric(node) && Number.isInteger(numberValue(node)) && numberValue(node) >= -2147483648 && numberValue(node) <= 2147483647;
  function visit(node: any, depth = 0, parent?: any, field?: string, functions = 0, varargs = false): void {
    if (!node || typeof node !== "object") return;
    if (!known.has(node.type)) block(node, "LUA2TS_SEMANTICS_UNSUPPORTED", `Unverified Lua semantics: ${node.type}.`);
    if (node.type === "FunctionDeclaration") {
      if (node.identifier && !node.isLocal && !(node.identifier.type === "Identifier" && bindings.bindingOf(node.identifier))
        && !(node.identifier.type === "MemberExpression" && facts.table(node.identifier.base))) block(node, "LUA2TS_METHOD_UNSUPPORTED", "Method definitions require a proven generated plain table; globals, classes and metatables remain blocked.");
    }
    if (node.type === "Identifier") {
      const declaration = (parent?.type === "LocalStatement" && field === "variables") || (parent?.type === "FunctionDeclaration" && (field === "parameters" || (field === "identifier" && parent.isLocal))) || (parent?.type === "ForNumericStatement" && field === "variable");
      const nameField = parent?.type === "MemberExpression" && field === "identifier" || parent?.type === "TableKeyString" && field === "key";
      if (!declaration && !nameField && !bindings.bindingOf(node) && !(["CallExpression", "StringCallExpression", "TableCallExpression"].includes(parent?.type) && field === "base" && safeGlobals.has(node.name))) block(node, "LUA2TS_GLOBAL_UNSUPPORTED", `Global '${node.name}' requires an explicit Lua environment (including require/module caches).`);
    }
    if (node.type === "ForNumericStatement") {
      const bounds = [node.start, node.end, ...(node.step ? [node.step] : [])];
      if (!bounds.every(numeric) || bounds.some(bound => !Number.isFinite(numberValue(bound))) || node.step && numberValue(node.step) === 0) block(node, "LUA2TS_NUMERIC_FOR_UNSUPPORTED", "Only finite literal numeric loop bounds and nonzero steps are currently verified.");
    }
    if (["CallExpression", "StringCallExpression", "TableCallExpression"].includes(node.type)) {
      const name = node.base.type === "Identifier" ? node.base.name : undefined;
      const binding = node.base.type === "Identifier" ? bindings.bindingOf(node.base) : undefined;
      const args = node.type === "CallExpression" ? node.arguments : node.type === "TableCallExpression" ? [node.arguments] : [node.argument];
      const select = name === "select" && args.length >= 1 && (integer(args[0]) || args[0].type === "StringLiteral" && /^(["'])#\1$/.test(args[0].raw));
      const unpack = name === "unpack" && args.length === 3 && facts.table(args[0]) && integer(args[1]) && integer(args[2]) && numberValue(args[2]) < 2147483647 && numberValue(args[2]) - numberValue(args[1]) >= -2147483648 && numberValue(args[2]) - numberValue(args[1]) < 1000;
      const tostring = name === "tostring" && args.length === 1 && (["NilLiteral", "BooleanLiteral"].includes(args[0].type) || ascii(args[0]));
      const builtin = name === "type" || tostring || select || unpack;
      if (name === "class" && !binding) {
        if (classContract !== CLASS_CONTRACT || !calls.classSupported(node)) block(node, "LUA2TS_CLASS_UNSUPPORTED", "Select the inspected class contract; class names must be literal strings and every possible function parent must be a known factory returning a fresh plain table.");
      }
      else if (!(binding ? calls.allowed(node) : name !== undefined ? builtin : fieldName(node.base) !== undefined && calls.allowed(node))) block(node, "LUA2TS_CALL_RESULTS_UNSUPPORTED", "Calls require unchanged direct local functions, verified builtins or statically resolved table fields without recursive cycles. Unknown field origins, computed call keys, function aliases/parameters and factories remain blocked.");
    }
    if (node.type === "VarargLiteral" && field !== "parameters" && !varargs) block(node, "LUA2TS_VARARGS_UNSUPPORTED", "Varargs require the current function's own vararg parameter list; chunk/environment varargs are not provided.");
    if (classMode) {
      const reserved = new Set(["__cname", "__index", "__supers", "__create", "super", "new", "create", "class"]);
      function metadataList(value: any, seen = new Set<any>()): boolean {
        if (!value || typeof value !== "object" || seen.has(value)) return false;
        const next = new Set(seen).add(value);
        if (fieldName(value) === "__supers") return true;
        if (["MemberExpression", "IndexExpression"].includes(value.type)) return metadataList(value.base, next);
        if (value.type === "LogicalExpression") return metadataList(value.left, next) || metadataList(value.right, next);
        const binding = value.type === "Identifier" ? bindings.bindingOf(value) : value.type === "CallExpression" && value.base.type === "Identifier" ? bindings.bindingOf(value.base) : undefined;
        if (!binding || seen.has(binding)) return false;
        next.add(binding);
        if (value.type === "Identifier") return [...binding.sources, ...(calls.parameterSources(binding) ?? [])].some(source => metadataList(source, next));
        let found = false;
        function returned(node: any): void {
          if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return;
          if (node.type === "ReturnStatement" && node.arguments.some((arg: any) => metadataList(arg, next))) found = true;
          for (const [key, child] of Object.entries(node)) if (!["loc", "range", "comments", "globals"].includes(key)) {
            if (Array.isArray(child)) child.forEach(returned);
            else if (child && typeof child === "object") returned(child);
          }
        }
        binding.functionNode?.body.forEach(returned);
        return found;
      }
      function mutation(name: string | undefined, key?: any): void {
        if (name === undefined && key?.type === "StringLiteral" && !key.raw.includes("\\") && /^["']/.test(key.raw)) name = key.raw.slice(1, -1);
        if (name === ".isclass" || key?.type === "StringLiteral" && key.raw.slice(1, -1) === ".isclass") block(node, "LUA2TS_NATIVE_CLASS_UNSUPPORTED", "Native .isclass/userdata class branches require an engine adapter.");
        else if (name !== undefined ? reserved.has(name) : !["NumericLiteral", "BooleanLiteral", "NilLiteral", "TableConstructorExpression", "FunctionDeclaration"].includes(key?.type)) block(node, "LUA2TS_CLASS_METADATA_UNSUPPORTED", "Class metadata and possibly metadata-targeting dynamic writes remain blocked under the class contract.");
      }
      if (node.type === "AssignmentStatement") node.variables.forEach((target: any) => {
        if (["MemberExpression", "IndexExpression"].includes(target.type)) {
          if (metadataList(target.base)) block(node, "LUA2TS_CLASS_METADATA_UNSUPPORTED", "Class parent-list mutation through metadata/aliases remains blocked.");
          mutation(fieldName(target), target.index);
        }
      });
      if (node.type === "FunctionDeclaration" && node.identifier?.type === "MemberExpression") {
        if (metadataList(node.identifier.base)) block(node, "LUA2TS_CLASS_METADATA_UNSUPPORTED", "Class parent-list method mutation remains blocked.");
        mutation(fieldName(node.identifier));
      }
      if (node.type === "TableKeyString") mutation(node.key.name);
      if (node.type === "TableKey") mutation(fieldName({ type: "IndexExpression", index: node.key }), node.key);
    }
    const colonPosition = node.type === "MemberExpression" && node.indexer === ":" && (parent?.type === "FunctionDeclaration" && field === "identifier" || ["CallExpression", "TableCallExpression", "StringCallExpression"].includes(parent?.type) && field === "base");
    if (["IndexExpression", "MemberExpression"].includes(node.type) && (!facts.table(node.base) || node.type === "MemberExpression" && node.indexer !== "." && !colonPosition)) block(node, "LUA2TS_TABLE_BASE_UNSUPPORTED", "Member/index access requires a proven generated plain table; unknown bases and metatables remain blocked.");
    if (node.type === "TableConstructorExpression" && node.fields.some((f: any) => f.type === "TableValue") && node.fields.some((f: any) => f.type === "TableKey" && !facts.nonNumericKey(f.key))) block(node, "LUA2TS_TABLE_WRITE_ORDER_UNSUPPORTED", "List fields mixed with possibly numeric keys depend on constructor write batching and remain blocked.");
    if (node.type === "ReturnStatement" && functions === 0 && depth > 0) block(node, "LUA2TS_MODULE_RETURN_UNSUPPORTED", "Conditional chunk returns require module execution lowering.");
    if (node.type === "NumericLiteral" && /^0x/i.test(node.raw) && !/^0x[0-9a-f]+$/i.test(node.raw)) block(node, "LUA2TS_NUMBER_UNSUPPORTED", "Hexadecimal floating-point literals require numeric lowering.");
    if (node.type === "UnaryExpression" && (node.operator === "#" || node.operator === "-" && !numeric(node.argument))) block(node, "LUA2TS_OPERATOR_UNSUPPORTED", "Length and dynamic arithmetic are not verified.");
    if (node.type === "BinaryExpression") {
      const op = node.operator;
      if (op === "%" || op === ".." && !(ascii(node.left) && ascii(node.right)) || ["+", "-", "*", "/", "^"].includes(op) && !(numeric(node.left) && numeric(node.right)) || ["<", ">", "<=", ">="].includes(op) && !(numeric(node.left) && numeric(node.right) || ascii(node.left) && ascii(node.right))) block(node, "LUA2TS_OPERATOR_UNSUPPORTED", "This operator needs Lua coercion, byte-string, or modulo lowering.");
    }
    if (node.type === "StringLiteral" && (!/^[\x00-\x7f]*$/.test(node.raw) || /\\(?:[1-9]|0\d|x|z)/.test(node.raw) || node.raw.startsWith("["))) block(node, "LUA2TS_STRING_UNSUPPORTED", "Byte strings, long strings and numeric escapes require verified string lowering.");
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "range", "comments", "globals"].includes(key)) continue;
      const childDepth = key === "body" && node.type !== "Chunk" ? depth + 1 : depth;
      const childFunctions = functions + (key === "body" && node.type === "FunctionDeclaration" ? 1 : 0);
      const childVarargs = key === "body" && node.type === "FunctionDeclaration" ? node.parameters.some((p: any) => p.type === "VarargLiteral") : varargs;
      if (Array.isArray(value)) value.forEach(child => visit(child, childDepth, node, key, childFunctions, childVarargs));
      else if (value && typeof value === "object") visit(value, childDepth, node, key, childFunctions, childVarargs);
    }
  }
  visit(ast);
  return diagnostics;
}
