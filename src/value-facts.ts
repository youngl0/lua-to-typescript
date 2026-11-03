import type { Binding, LexicalBindings } from "./lexical-bindings.js";
import type { CallAnalysis } from "./call-analysis.js";

/** Conservative table bases and keys that cannot collide with constructor list slots. */
export function valueFacts(bindings: LexicalBindings, calls: CallAnalysis) {
  function fact(node: any, kind: "nonNumericKey" | "table" | "instance", seen = new Set<Binding>()): boolean {
    if (!node) return false;
    if (calls.classInstance(node)) return true;
    if (kind !== "instance" && (node.type === "TableConstructorExpression" || calls.classTable(node))) return true;
    if (kind !== "instance" && node.type === "MemberExpression" && node.identifier.name === "class" && fact(node.base, "instance", seen)) return true;
    if (kind === "nonNumericKey" && ["StringLiteral", "BooleanLiteral", "FunctionDeclaration", "NilLiteral"].includes(node.type)) return true;
    if (node.type === "Identifier") {
      const binding = bindings.bindingOf(node);
      if (!binding || seen.has(binding)) return false;
      const next = new Set(seen).add(binding);
      if (binding.kind === "numeric-for") return false;
      const parameters = calls.parameterSources(binding);
      const sources = parameters ? [...parameters, ...binding.sources.slice(1)] : binding.sources;
      return sources.length > 0 && sources.every(value => fact(value, kind, next));
    }
    if (!["CallExpression", "TableCallExpression", "StringCallExpression"].includes(node.type)) return false;
    const targets = calls.targets(node);
    if (!calls.allowed(node) || !targets?.length) return false;
    return targets.every(fn => returnsFact(fn, kind, seen));
  }
  const checking = new Set<any>();
  function returnsFact(fn: any, kind: "nonNumericKey" | "table" | "instance", seen: Set<Binding>): boolean {
    if (checking.has(fn) || fn.body.at(-1)?.type !== "ReturnStatement") return false;
    checking.add(fn);
    let valid = true;
    function inspect(value: any): void {
      if (!value || typeof value !== "object" || value.type === "FunctionDeclaration") return;
      if (value.type === "ReturnStatement" && (!value.arguments.length || !fact(value.arguments[0], kind, seen))) valid = false;
      for (const [key, item] of Object.entries(value)) {
        if (["loc", "range", "comments", "globals"].includes(key)) continue;
        if (Array.isArray(item)) item.forEach(inspect);
        else if (item && typeof item === "object") inspect(item);
      }
    }
    fn.body.forEach(inspect);
    checking.delete(fn);
    return valid;
  }
  return {
    table: (node: any) => fact(node, "table"),
    nonNumericKey: (node: any) => fact(node, "nonNumericKey"),
  };
}
