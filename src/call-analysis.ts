import type { Binding, LexicalBindings } from "./lexical-bindings.js";
import { classFacts } from "./class-contract.js";

type Node = any;
interface Candidates { functions: Set<Node>; unknown: boolean; nonFunction: boolean; implicitCtor?: boolean }
export interface CallAnalysis {
  targets(call: Node): Node[] | undefined;
  allowed(call: Node): boolean;
  parameterSources(binding: Binding): Array<Node | undefined> | undefined;
  classTable(node: Node): boolean;
  classInstance(node: Node): boolean;
  classCall(node: Node): boolean;
  classSupported(node: Node): boolean;
}

export function fieldName(node: Node): string | undefined {
  if (node?.type === "MemberExpression") return node.identifier.name;
  if (node?.type === "IndexExpression" && node.index.type === "StringLiteral"
    && /^(["'])[A-Za-z_]\w*\1$/.test(node.index.raw)) return node.index.raw.slice(1, -1);
  return undefined;
}

function callArguments(node: Node): Node[] {
  return node.type === "TableCallExpression" ? [node.arguments]
    : node.type === "StringCallExpression" ? [node.argument] : node.arguments ?? [];
}

/** Overapproximate callable origins. Class dispatch uses receiver identities;
 * unresolved writes still participate, so aliasing cannot hide a cycle. */
export function analyzeCalls(ast: Node, bindings: LexicalBindings, classContract = false): CallAnalysis {
  const classes = classFacts(bindings, classContract);
  const functions = new Set<Node>();
  const calls: Node[] = [];
  const fields = new Map<string, Node[]>();
  const dynamic: Array<Node | undefined> = [];
  const writes: Array<{ owner: Node; name: string | undefined; value: Node }> = [];
  function children(node: Node, visit: (node: Node) => void): void {
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "range", "comments", "globals"].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  }
  function write(owner: Node, name: string | undefined, key: Node, value: Node): void {
    if (name !== undefined) {
      const values = fields.get(name) ?? [];
      values.push(value);
      fields.set(name, values);
      writes.push({ owner, name, value });
    } else if ((key?.type === "StringLiteral" && key.raw.includes("\\"))
      || !["NumericLiteral", "BooleanLiteral", "NilLiteral", "StringLiteral", "TableConstructorExpression", "FunctionDeclaration"].includes(key?.type)) {
      dynamic.push(value);
      writes.push({ owner, name, value });
    }
  }
  function scan(node: Node): void {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration") {
      functions.add(node);
      if (node.identifier?.type === "MemberExpression") write(node.identifier.base, fieldName(node.identifier), undefined, node);
    }
    if (["CallExpression", "StringCallExpression", "TableCallExpression"].includes(node.type)) calls.push(node);
    if (node.type === "TableConstructorExpression") for (const entry of node.fields) {
      if (entry.type === "TableKeyString") write(node, entry.key.name, undefined, entry.value);
      if (entry.type === "TableKey") write(node, fieldName({ type: "IndexExpression", index: entry.key }), entry.key, entry.value);
    }
    if (node.type === "AssignmentStatement") node.variables.forEach((target: Node, index: number) => {
      if (["MemberExpression", "IndexExpression"].includes(target.type)) write(target.base, fieldName(target), target.index, node.init[index]);
    });
    children(node, scan);
  }
  scan(ast);
  const classMode = calls.some(classes.globalClass);

  const seeds = new Map<Binding, Array<Node | undefined>>();
  const unknown = (): Candidates => ({ functions: new Set(), unknown: true, nonFunction: false });
  const scalar = (): Candidates => ({ functions: new Set(), unknown: false, nonFunction: true });
  function merge(values: Candidates[]): Candidates {
    return { functions: new Set(values.flatMap(value => [...value.functions])), unknown: values.some(value => value.unknown), nonFunction: values.some(value => value.nonFunction), implicitCtor: values.some(value => value.implicitCtor) };
  }
  function field(name: string, seen: Set<Binding | string | object>): Candidates {
    if (seen.has(name)) return unknown();
    const next = new Set(seen).add(name);
    return merge([...(fields.get(name) ?? []), ...dynamic].map(value => origins(value, next)));
  }
  function origins(node: Node, seen = new Set<Binding | string | object>()): Candidates {
    if (!node) return unknown();
    if (node.type === "FunctionDeclaration") return { functions: new Set([node]), unknown: false, nonFunction: false };
    if (classes.globalClass(node) || classes.creation(node) || ["TableConstructorExpression", "NilLiteral", "BooleanLiteral", "NumericLiteral", "StringLiteral", "BinaryExpression", "UnaryExpression"].includes(node.type)) return scalar();
    if (node.type === "LogicalExpression") return merge([origins(node.left, seen), origins(node.right, seen)]);
    if (["CallExpression", "TableCallExpression", "StringCallExpression"].includes(node.type)) {
      const binding = node.base.type === "Identifier" ? bindings.bindingOf(node.base) : undefined;
      if (!binding && node.base.type === "Identifier" && ["type", "tostring", "tonumber"].includes(node.base.name)) return scalar();
      if (!binding?.functionNode || binding.writes || seen.has(binding)) return unknown();
      return returns(binding.functionNode, new Set(seen).add(binding), false);
    }
    const name = fieldName(node);
    if (classMode && name && ["new", "create", "__create"].includes(name) && !classes.provenPlain(node.base)) return unknown();
    if (name !== undefined) return receiverField(node.base, name, seen);
    const binding = node.type === "Identifier" ? bindings.bindingOf(node) : undefined;
    if (!binding || seen.has(binding)) return unknown();
    const values = seeds.has(binding) ? [...seeds.get(binding)!, ...binding.sources.slice(1)] : binding.sources;
    return merge(values.map(value => origins(value, new Set(seen).add(binding))));
  }
  function returns(fn: Node, seen: Set<Binding | string | object>, all: boolean): Candidates {
    const values: Candidates[] = fn.body.at(-1)?.type === "ReturnStatement" ? [] : [scalar()];
    function inspect(node: Node): void {
      if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return;
      if (node.type === "ReturnStatement") {
        if (!node.arguments.length) values.push(scalar());
        else values.push(...(all ? node.arguments : node.arguments.slice(0, 1)).map((value: Node, index: number) => all && index === node.arguments.length - 1 ? expanded(value, seen) : origins(value, seen)));
      }
      children(node, inspect);
    }
    fn.body.forEach(inspect);
    return merge(values);
  }
  function expanded(node: Node, seen: Set<Binding | string | object>): Candidates {
    const binding = node?.type === "CallExpression" && node.base.type === "Identifier" ? bindings.bindingOf(node.base) : undefined;
    if (binding?.functionNode && !binding.writes && !seen.has(binding)) return returns(binding.functionNode, new Set(seen).add(binding), true);
    return origins(node, seen);
  }
  function returnValues(fn: Node, all: boolean): Node[] {
    const values: Node[] = [];
    function inspect(node: Node): void {
      if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return;
      if (node.type === "ReturnStatement") values.push(...(all ? node.arguments : node.arguments.slice(0, 1)));
      children(node, inspect);
    }
    fn.body.forEach(inspect);
    return values;
  }
  // Include all return slots and paths here. This deliberately overapproximates
  // parent expansion/nil termination; it never removes an evaluated call edge.
  function parentSources(cls: Node): Node[] {
    function expand(node: Node, seen: Set<Binding>): Node[] {
      if (classes.globalClass(node) || classes.creation(node) || node?.type === "TableConstructorExpression") return [node];
      if (node?.type === "LogicalExpression") return [...expand(node.left, seen), ...expand(node.right, seen)];
      if (node?.type === "Identifier") {
        const binding = bindings.bindingOf(node);
        if (!binding || seen.has(binding)) return [undefined];
        const sources = seeds.has(binding) ? [...seeds.get(binding)!, ...binding.sources.slice(1)] : binding.sources;
        return sources.length ? sources.flatMap(value => expand(value, new Set(seen).add(binding))) : [undefined];
      }
      const binding = node?.type === "CallExpression" && node.base.type === "Identifier" ? bindings.bindingOf(node.base) : undefined;
      if (!binding?.functionNode || binding.writes) return [node];
      if (seen.has(binding)) return [undefined];
      return returnValues(binding.functionNode, true).flatMap(value => expand(value, new Set(seen).add(binding)));
    }
    return callArguments(cls).slice(1).flatMap(node => expand(node, new Set()));
  }
  function identities(node: Node, seen = new Set<Binding | object>()): Node[] | undefined {
    if (!node || seen.has(node)) return undefined;
    const next = new Set(seen).add(node);
    if (classes.globalClass(node) || classes.creation(node) || node.type === "TableConstructorExpression") return [node];
    if (node.type === "Identifier") {
      const binding = bindings.bindingOf(node);
      if (!binding || seen.has(binding)) return undefined;
      const sources = seeds.has(binding) ? [...seeds.get(binding)!, ...binding.sources.slice(1)] : binding.sources;
      const values = sources.map(value => identities(value, new Set(next).add(binding)));
      return values.length && values.every(Boolean) ? [...new Set(values.flatMap(value => value!))] : undefined;
    }
    if (node.type === "CallExpression" && node.base.type === "Identifier") {
      const binding = bindings.bindingOf(node.base);
      if (!binding?.functionNode || binding.writes || seen.has(binding) || binding.functionNode.body.at(-1)?.type !== "ReturnStatement") return undefined;
      const values = returnValues(binding.functionNode, false).map(value => identities(value, new Set(next).add(binding)));
      return values.length && values.every(Boolean) ? [...new Set(values.flatMap(value => value!))] : undefined;
    }
    if (fieldName(node) === "super") {
      const parents = classes.parents(node.base);
      const values = parents?.map(parent => identities(parent, next));
      return values?.length && values.every(Boolean) ? [...new Set(values.flatMap(value => value!))] : undefined;
    }
    if (fieldName(node) === "class") {
      const values = identities(node.base, next)?.map(instance => classes.creation(instance) ? identities(instance.base.base, next) : undefined);
      return values?.length && values.every(Boolean) ? [...new Set(values.flatMap(value => value!))] : undefined;
    }
    return undefined;
  }
  function factoryOrigins(owner: Node, seen = new Set<Node>()): Candidates {
    if (seen.has(owner)) return unknown();
    const next = new Set(seen).add(owner);
    if (classes.creation(owner)) {
      const cls = identities(owner.base.base);
      return cls ? merge(cls.map(value => factoryOrigins(value, next))) : unknown();
    }
    if (!classes.globalClass(owner)) return scalar(); // Plain table metadata writes are blocked separately.
    return merge(parentSources(owner).flatMap(source => [parentOrigins(source),
      ...((identities(source) ?? []).map(parent => factoryOrigins(parent, next)))]));
  }
  function parentOrigins(source: Node): Candidates {
    const value = origins(source);
    const scalarValue = ["NilLiteral", "BooleanLiteral", "NumericLiteral", "StringLiteral", "BinaryExpression", "UnaryExpression"].includes(source?.type)
      || source?.type === "CallExpression" && source.base.type === "Identifier" && !bindings.bindingOf(source.base)
        && ["type", "tostring", "tonumber"].includes(source.base.name);
    // Callable origins alone do not prove a table parent's identity. Without
    // that identity, inherited factories/ctors must not silently disappear.
    return value.nonFunction && !scalarValue && !identities(source) ? merge([value, unknown()]) : value;
  }
  const lookupKeys = new Map<Node, Map<string, object>>();
  function lookup(owner: Node, name: string, seen: Set<Binding | string | object>): Candidates {
    const keys = lookupKeys.get(owner) ?? new Map<string, object>();
    lookupKeys.set(owner, keys);
    if (!keys.has(name)) keys.set(name, {});
    const key = keys.get(name)!;
    if (seen.has(key)) return unknown();
    const next = new Set(seen).add(key);
    const own = writes.filter(write => {
      if (write.name !== undefined && write.name !== name) return false;
      const owners = identities(write.owner);
      return !owners || owners.includes(owner);
    }).map(write => origins(write.value, next));
    if (classes.globalClass(owner)) {
      // The runtime can install its own empty ctor at class definition. It is
      // safe to call, but cannot satisfy the fresh-table factory return proof.
      if (name === "ctor") own.push({ functions: new Set(), unknown: false, nonFunction: false, implicitCtor: true });
      for (const source of parentSources(owner)) {
        const parents = identities(source);
        if (parents) own.push(...parents.map(parent => lookup(parent, name, next)));
        else if (parentOrigins(source).unknown) own.push(unknown());
      }
    } else if (classes.creation(owner)) {
      const cls = identities(owner.base.base);
      if (!cls) own.push(unknown());
      else for (const value of cls) {
        own.push(lookup(value, name, next));
        const factories = factoryOrigins(value);
        if (factories.unknown) own.push(unknown());
        for (const fn of factories.functions) for (const table of returnValues(fn, false)) {
          const tables = identities(table);
          if (!tables) own.push(unknown());
          else own.push(...tables.map(table => lookup(table, name, next)));
        }
      }
    }
    return merge(own);
  }
  function receiverField(receiver: Node, name: string, seen: Set<Binding | string | object>): Candidates {
    if (!classMode) return field(name, seen);
    const owners = identities(receiver);
    return owners ? merge(owners.map(owner => lookup(owner, name, seen))) : unknown();
  }
  const targets = new Map<Node, Node[] | undefined>();
  const callbackFunctions = new Set<Node>();
  function seed(fn: Node, args: Node[]): boolean {
    let changed = false;
    const self = bindings.selfOf(fn);
    const parameters = [...(self ? [self] : []), ...fn.parameters.filter((p: Node) => p.type === "Identifier").map((p: Node) => bindings.bindingOf(p)!)];
    parameters.forEach((parameter, index) => {
      const values = seeds.get(parameter) ?? [];
      if (!values.includes(args[index])) { values.push(args[index]); seeds.set(parameter, values); changed = true; }
    });
    return changed;
  }
  function creationArgs(call: Node): Node[] {
    const args = callArguments(call);
    const colon = call.base.type === "MemberExpression" && call.base.indexer === ":";
    return classes.creation(call) === "create" ? colon ? args : args.slice(1)
      : [...(colon ? [call.base.base] : []), ...args];
  }
  const factoryBinding = (binding: Binding | undefined): boolean => !!binding && binding.kind === "local" && !binding.writes
    && binding.sources.length === 1 && binding.sources[0]?.type === "CallExpression";
  let complete = false;
  for (let iteration = 0; iteration <= functions.size + calls.length + 2; iteration += 1) {
    let changed = false;
    for (const call of calls) {
      const name = fieldName(call.base);
      let values: Node[] | undefined;
      const factories = classes.creation(call) ? merge((identities(call.base.base) ?? []).map(cls => factoryOrigins(cls))) : scalar();
      const ctors = classes.creation(call) ? lookup(call, "ctor", new Set()) : scalar();
      if (classes.globalClass(call)) values = [];
      else if (classes.creation(call)) values = factories.unknown || ctors.unknown ? undefined : [...new Set([...factories.functions, ...ctors.functions])];
      else if (name !== undefined) {
        const candidates = receiverField(call.base.base, name, new Set());
        values = candidates.unknown || classMode && ["new", "create", "__create"].includes(name) && !classes.provenPlain(call.base.base) ? undefined : [...candidates.functions];
      } else {
        const binding = call.base.type === "Identifier" ? bindings.bindingOf(call.base) : undefined;
        if (binding?.functionNode && !binding.writes) values = [binding.functionNode];
        else if (binding?.kind === "parameter" || factoryBinding(binding)) {
          const candidates = origins(call.base);
          if (!candidates.unknown && !candidates.nonFunction && candidates.functions.size) values = [...candidates.functions];
        }
      }
      const previous = targets.get(call);
      if (!targets.has(call) || String(previous?.map(fn => [...functions].indexOf(fn))) !== String(values?.map(fn => [...functions].indexOf(fn)))) changed = true;
      targets.set(call, values);
      for (const fn of values ?? []) {
        if (classes.creation(call)) {
          callbackFunctions.add(fn);
          if (factories.functions.has(fn)) changed = seed(fn, creationArgs(call)) || changed;
          if (ctors.functions.has(fn)) changed = seed(fn, [call, ...creationArgs(call)]) || changed;
        } else {
          if (name !== undefined || call.base.type === "Identifier" && (bindings.bindingOf(call.base)?.kind === "parameter" || factoryBinding(bindings.bindingOf(call.base)))) callbackFunctions.add(fn);
          changed = seed(fn, [...(call.base.type === "MemberExpression" && call.base.indexer === ":" ? [call.base.base] : []), ...callArguments(call)]) || changed;
        }
      }
    }
    if (!changed) { complete = true; break; }
  }
  const edges = new Map<Node, Set<Node>>();
  for (const fn of functions) {
    const destinations = new Set<Node>();
    function inspect(node: Node): void {
      if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return;
      targets.get(node)?.forEach(target => destinations.add(target));
      children(node, inspect);
    }
    fn.body.forEach(inspect);
    edges.set(fn, destinations);
  }
  const recursive = new Set<Node>();
  function reaches(start: Node, fn: Node, seen: Set<Node>): boolean {
    if (seen.has(fn)) return false;
    seen.add(fn);
    return [...(edges.get(fn) ?? [])].some(next => next === start || reaches(start, next, seen));
  }
  functions.forEach(fn => { if (reaches(fn, fn, new Set())) recursive.add(fn); });

  function fresh(fn: Node): boolean {
    let valid = fn.body.at(-1)?.type === "ReturnStatement";
    function inspect(node: Node): void {
      if (!node || typeof node !== "object" || node.type === "FunctionDeclaration") return;
      if (node.type === "ReturnStatement" && node.arguments[0]?.type !== "TableConstructorExpression") valid = false;
      children(node, inspect);
    }
    fn.body.forEach(inspect);
    return valid;
  }
  return {
    targets: call => targets.get(call),
    allowed: call => {
      const binding = call.base.type === "Identifier" ? bindings.bindingOf(call.base) : undefined;
      return complete && (!binding || binding.kind === "parameter" || factoryBinding(binding) || bindings.isKnownFunction(binding)) && targets.has(call) && targets.get(call) !== undefined && targets.get(call)!.every(fn => !recursive.has(fn));
    },
    parameterSources: binding => callbackFunctions.has(binding.owner) ? seeds.get(binding) : undefined,
    classTable: classes.table,
    classInstance: node => !!classes.instances(node)?.length,
    classCall: classes.globalClass,
    classSupported: call => {
      if (!complete || !classes.globalClass(call) || call.arguments[0]?.type !== "StringLiteral") return false;
      const factories = factoryOrigins(call);
      return !factories.unknown && !factories.implicitCtor && [...factories.functions].every(fresh);
    },
  };
}
