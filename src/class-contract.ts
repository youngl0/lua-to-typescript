import type { Binding, LexicalBindings } from "./lexical-bindings.js";

/** The identifier pins the inspected functions.lua implementation, not a generic class convention. */
export const CLASS_CONTRACT = "cocos2dx-functions-a4066bb9" as const;
export type ClassContract = typeof CLASS_CONTRACT;
type Node = any;

export function classFacts(bindings: LexicalBindings, enabled: boolean) {
  const globalClass = (node: Node): boolean => enabled && node?.type === "CallExpression"
    && node.base?.type === "Identifier" && node.base.name === "class" && !bindings.bindingOf(node.base);
  function classes(node: Node, seen = new Set<Binding>()): Node[] | undefined {
    if (globalClass(node)) return [node];
    if (node?.type === "Identifier") {
      const binding = bindings.bindingOf(node);
      if (!binding || seen.has(binding) || !binding.sources.length) return undefined;
      const values = binding.sources.map(source => classes(source, new Set(seen).add(binding)));
      return values.every(Boolean) ? values.flatMap(value => value!) : undefined;
    }
    if (node?.type === "MemberExpression" && node.identifier.name === "super") {
      const values = parents(node.base, seen);
      const bases = values?.map(parent => classes(parent, seen));
      return bases?.every(Boolean) ? bases.flatMap(value => value!) : undefined;
    }
    if (node?.type === "MemberExpression" && node.identifier.name === "class") {
      const values = instances(node.base, seen);
      return values?.flatMap(call => classes(call.base.base, seen) ?? []);
    }
    return undefined;
  }
  function instances(node: Node, seen = new Set<Binding>()): Node[] | undefined {
    if (creation(node, seen)) return [node];
    if (node?.type !== "Identifier") return undefined;
    const binding = bindings.bindingOf(node);
    if (!binding || seen.has(binding) || !binding.sources.length) return undefined;
    const values = binding.sources.map(source => instances(source, new Set(seen).add(binding)));
    return values.every(Boolean) ? values.flatMap(value => value!) : undefined;
  }
  function creation(node: Node, seen = new Set<Binding>()): "new" | "create" | undefined {
    if (!["CallExpression", "TableCallExpression", "StringCallExpression"].includes(node?.type)) return undefined;
    const base = node.base;
    const name = base?.type === "MemberExpression" ? base.identifier.name
      : base?.type === "IndexExpression" && base.index.type === "StringLiteral" && /^(["'])(new|create)\1$/.test(base.index.raw) ? base.index.raw.slice(1, -1) : undefined;
    if (!name || !["new", "create"].includes(name)) return undefined;
    return classes(base.base, seen)?.length ? name : undefined;
  }
  function parents(node: Node, seen = new Set<Binding>()): Node[] | undefined {
    const values = classes(node, seen);
    if (!values?.length) return undefined;
    const result: Node[] = [];
    for (const cls of values) {
      let parent: Node | undefined;
      for (const arg of cls.arguments.slice(1)) {
        if (arg.type === "NilLiteral") break;
        if (plain(arg, seen) || classes(arg, seen)?.length) { parent = arg; break; }
        const binding = arg.type === "Identifier" ? bindings.bindingOf(arg) : undefined;
        if (arg.type !== "FunctionDeclaration" && !binding?.functionNode) break;
      }
      if (!parent) return undefined;
      result.push(parent);
    }
    return result;
  }
  function plain(node: Node, seen: Set<Binding>): boolean {
    if (node?.type === "TableConstructorExpression") return true;
    const binding = node?.type === "Identifier" ? bindings.bindingOf(node) : undefined;
    return !!binding && !seen.has(binding) && binding.sources.length > 0
      && binding.sources.every(value => plain(value, new Set(seen).add(binding)));
  }
  return { globalClass, creation, classes, instances, parents, provenPlain: (node: Node) => plain(node, new Set()),
    table: (node: Node): boolean => !!(classes(node)?.length || instances(node)?.length
      || node?.type === "MemberExpression" && ["super", "__supers"].includes(node.identifier.name) && parents(node.base)?.length
      || node?.type === "MemberExpression" && node.identifier.name === "__index" && classes(node.base)?.length),
  };
}
