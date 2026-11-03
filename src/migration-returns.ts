import type { Binding, LexicalBindings } from "./lexical-bindings.js";
import type { MigrationProfile } from "./types.js";

type Node = any;
export interface MigrationResults {
  /** undefined means the number of results is unresolved. */
  counts?: number[];
  tuple: boolean;
  fallthrough: boolean;
}
interface ClassInfo { name: string; call: Node; methods: Node[] }
const callTypes = new Set(["CallExpression", "StringCallExpression", "TableCallExpression"]);
const result = (counts: number[] | undefined, fallthrough = false): MigrationResults => {
  const unique = counts && [...new Set(counts)].sort((a, b) => a - b);
  return { counts: unique, tuple: !!unique && (unique.some(n => n > 1) || unique.length > 1), fallthrough };
};

/** Analyze declarations before emitting calls. Tuple transport is a static
 * function contract, never guessed from the runtime value being an Array. */
export function analyzeMigrationReturns(ast: Node, bindings: LexicalBindings,
  parentheses: WeakSet<object>, profile: MigrationProfile, classes: Map<Binding, ClassInfo>) {
  const owners = new Map<Node, ClassInfo>();
  const methods = new Map<ClassInfo, Map<string, Node>>();
  const labels = new Map<Node, string>();
  for (const cls of classes.values()) {
    methods.set(cls, new Map(cls.methods.map(m => [m.identifier.identifier.name, m])));
    for (const m of cls.methods) { owners.set(m, cls); labels.set(m, cls.name + "." + m.identifier.identifier.name); }
  }
  const functionCache = new Map<Node, MigrationResults>();
  const active = new Set<Node>();
  const invalid = new Set<Node>();
  const externalWrites = new Set<string>();
  function children(node: Node, visit: (node: Node) => void): void {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "range", "comments", "globals"].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  }
  function member(node: Node): string | undefined {
    if (node?.type === "MemberExpression") return node.identifier.name;
    if (node?.type === "IndexExpression" && node.index.type === "StringLiteral"
      && /^(["'])[A-Za-z_]\w*\1$/.test(node.index.raw)) return node.index.raw.slice(1, -1);
    return undefined;
  }
  function receiver(node: Node): ClassInfo | undefined {
    const b = node?.type === "Identifier" ? bindings.bindingOf(node) : undefined;
    return b && !b.writes ? classes.get(b) || (b.kind === "self" ? owners.get(b.owner) : undefined) : undefined;
  }
  function lookup(cls: ClassInfo, name: string, seen = new Set<ClassInfo>()): Node | undefined {
    if (seen.has(cls)) return undefined;
    seen.add(cls);
    const own = methods.get(cls)?.get(name);
    if (own) return own;
    for (const parent of cls.call.arguments.slice(1)) {
      const parentClass = receiver(parent);
      if (parentClass) { const found = lookup(parentClass, name, seen); if (found) return found; }
    }
    return undefined;
  }
  function path(node: Node): string | undefined {
    if (node?.type === "Identifier") return node.name;
    const name = member(node), base = name && path(node.base);
    return base && base + "." + name;
  }
  function contract(key: string | undefined): MigrationResults | undefined {
    const value = key && profile.returns?.[key];
    return typeof value === "number" ? result([value]) : Array.isArray(value) ? result(value) : undefined;
  }
  function scan(node: Node): void {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration" && node.identifier?.type === "Identifier") labels.set(node, node.identifier.name);
    if (node.type === "LocalStatement") node.variables.forEach((v: Node, i: number) => {
      if (node.init[i]?.type === "FunctionDeclaration") labels.set(node.init[i], v.name);
    });
    if (node.type === "AssignmentStatement") for (const target of node.variables) {
      let root = target;
      while (["MemberExpression", "IndexExpression"].includes(root?.type)) root = root.base;
      if (root?.type === "Identifier" && !bindings.bindingOf(root) && profile.globals?.[root.name]) externalWrites.add(path(target) || root.name + ".*");
      const cls = receiver(target.base);
      if (!cls) continue;
      const name = member(target);
      if (name) { const fn = lookup(cls, name); if (fn) invalid.add(fn); }
      else for (const fn of methods.get(cls)?.values() || []) invalid.add(fn);
    }
    children(node, scan);
  }
  scan(ast);
  function ofCall(node: Node): MigrationResults {
    const base = node.base, name = member(base), cls = name && receiver(base.base);
    if (name && base.base?.type === "MemberExpression" && base.base.identifier.name === "super") {
      const owner = receiver(base.base.base), parent = owner?.call.arguments[1];
      const parentClass = receiver(parent), target = parentClass && lookup(parentClass, name);
      const explicit = contract(parentClass ? parentClass.name + "." + name : parent?.name && parent.name + "." + name);
      if (explicit) return explicit;
      if (target) return invalid.has(target) ? result(undefined) : ofFunction(target);
      if (parent?.type === "Identifier" && profile.globals?.[parent.name]) return result([1]);
    }
    if (cls) {
      const explicit = contract(cls.name + "." + name);
      if (explicit) return explicit;
      const target = lookup(cls, name!);
      if (target) return invalid.has(target) ? result(undefined) : ofFunction(target);
      // Imported TS parents are ordinary scalar-return ports unless configured.
      if (cls.call.arguments.slice(1).some((p: Node) => p.type === "Identifier" && profile.globals?.[p.name])) return result([1]);
    }
    const explicit = contract(path(base));
    if (explicit) return explicit;
    const callPath = path(base);
    if (callPath && [...externalWrites].some(p => p === callPath || p.endsWith(".*") && callPath.startsWith(p.slice(0, -1)))) return result(undefined);
    if (base.type === "Identifier") {
      const binding = bindings.bindingOf(base);
      if (binding?.functionNode && !binding.writes) return ofFunction(binding.functionNode);
      if (!binding && ["type", "tostring", "tonumber", "class", "require"].includes(base.name)) return result([1]);
    }
    // A configured TS import is an ordinary single return by default. Its tuple
    // /void Lua ABI must be explicitly declared in profile.returns.
    let root = base;
    while (["MemberExpression", "IndexExpression"].includes(root?.type)) root = root.base;
    const binding = root?.type === "Identifier" ? bindings.bindingOf(root) : undefined;
    if (root?.type === "Identifier" && !binding && profile.globals?.[root.name]) return result([1]);
    if (!binding?.writes && binding?.sources[0]?.type === "CallExpression" && binding.sources[0].base?.name === "require"
      && !bindings.bindingOf(binding.sources[0].base)) return result([1]);
    return result(undefined);
  }
  function expanded(node: Node): MigrationResults {
    if (!node) return result([]);
    if (parentheses.has(node)) return result([1]);
    if (callTypes.has(node.type)) return ofCall(node);
    if (node.type === "VarargLiteral") return result(undefined);
    return result([1]);
  }
  function list(nodes: Node[]): number[] | undefined {
    if (!nodes.length) return [0];
    const last = expanded(nodes[nodes.length - 1]).counts;
    const counts = last?.map(n => nodes.length - 1 + n);
    return counts?.some(n => n > 128) ? undefined : counts;
  }
  function exits(nodes: Node[]): boolean {
    for (const node of nodes) {
      if (node.type === "ReturnStatement") return true;
      if (node.type === "DoStatement" && exits(node.body)) return true;
      if (node.type === "IfStatement" && node.clauses.some((c: Node) => c.type === "ElseClause")
        && node.clauses.every((c: Node) => exits(c.body))) return true;
    }
    return false;
  }
  function ofFunction(fn: Node): MigrationResults {
    const cached = functionCache.get(fn); if (cached) return cached;
    const explicit = contract(labels.get(fn));
    if (active.has(fn)) return explicit || result(undefined);
    active.add(fn);
    const counts: number[] = [], fallthrough = !exits(fn.body);
    let unknown = false;
    function inspect(node: Node): void {
      if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return;
      if (node.type === "ReturnStatement") {
        const n = list(node.arguments); if (n) counts.push(...n); else unknown = true;
      } else children(node, inspect);
    }
    fn.body.forEach(inspect);
    if (fallthrough) counts.push(0);
    const info = explicit ? { ...explicit, fallthrough } : result(unknown ? undefined : counts, fallthrough);
    active.delete(fn); functionCache.set(fn, info);
    return info;
  }
  function incompatibleOverrides(): Array<{ node: Node; name: string }> {
    const conflicts: Array<{ node: Node; name: string }> = [];
    for (const cls of classes.values()) for (const [name, fn] of methods.get(cls) || []) {
      for (const parent of cls.call.arguments.slice(1)) {
        const base = receiver(parent), inherited = base && lookup(base, name);
        if (!inherited) continue;
        const own = ofFunction(fn), previous = ofFunction(inherited);
        if (own.counts && previous.counts && JSON.stringify(own.counts) !== JSON.stringify(previous.counts)) conflicts.push({ node: fn, name: cls.name + "." + name });
        break;
      }
    }
    return conflicts;
  }
  return { ofFunction, ofCall, expanded, list, incompatibleOverrides, label: (fn: Node) => labels.get(fn),
    root: () => ofFunction(ast) };
}
