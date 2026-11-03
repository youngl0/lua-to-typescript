type Node = any;
export interface Binding {
  name: string;
  emittedName: string;
  kind: "local" | "parameter" | "function" | "numeric-for" | "generic-for" | "self";
  writes: number;
  functionNode?: Node;
  sources: Array<Node | undefined>;
  owner?: Node;
}
interface Scope { parent?: Scope; names: Map<string, Binding>; owner?: Node }
export interface LexicalBindings {
  bindingOf(node: Node): Binding | undefined;
  isKnownFunction(binding: Binding): boolean;
  isUpvalue(node: Node): boolean;
  selfOf(node: Node): Binding | undefined;
}

const reserved = new Set(("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await undefined NaN Infinity arguments eval " +
  "luaAnd luaCall luaFieldCall luaMethodCall luaClass luaClassUnverified luaConcat luaFirst luaIsMultiple luaGet luaSet luaGetmetatable luaIpairs luaIterator luaLen luaMulti luaNot luaNumericFor luaOr luaPairs luaRawget luaRawset luaSetmetatable luaTable luaTonumber luaTostring luaTruthy luaType luaSelect luaUnpack luaValues luaWithValue luaArgs exports require module __filename __dirname Object").split(" "));

/** Resolve Lua bindings before emission. Initializers see the old scope; local functions see themselves. */
export function resolveBindings(ast: Node, reuseFunctionNames = false): LexicalBindings {
  const bindings = new WeakMap<Node, Binding>();
  const upvalues = new WeakSet<object>();
  const selves = new WeakMap<Node, Binding>();
  const functions = new Set<Binding>();
  let used = new Set<string>();
  let serial = 0;
  const child = (parent?: Scope): Scope => ({ parent, names: new Map(), owner: parent?.owner });
  function lookup(scope: Scope, name: string): Binding | undefined {
    return scope.names.get(name) ?? (scope.parent ? lookup(scope.parent, name) : undefined);
  }
  function declare(scope: Scope, node: Node, kind: Binding["kind"]): Binding {
    serial += 1;
    const name = node.name;
    // '$' cannot occur in Lua identifiers, so generated suffixes cannot capture source names.
    const emittedName = used.has(name) || reserved.has(name) ? `${name}$${serial}` : name;
    used.add(emittedName);
    const binding: Binding = { name, emittedName, kind, writes: 0, sources: [], owner: scope.owner };
    scope.names.set(name, binding);
    bindings.set(node, binding);
    return binding;
  }
  function reference(node: Node, scope: Scope, write = false): void {
    const binding = lookup(scope, node.name);
    if (binding) { bindings.set(node, binding); if (binding.owner !== scope.owner) upvalues.add(node); if (write) binding.writes += 1; }
  }
  function fn(node: Node, outer: Scope): void {
    const outerNames = used;
    if (reuseFunctionNames) used = new Set(used);
    const scope = child(outer);
    scope.owner = node;
    if (node.identifier?.type === "MemberExpression" && node.identifier.indexer === ":") {
      const self = declare(scope, { name: "self" }, "self");
      self.sources.push(undefined);
      selves.set(node, self);
    }
    for (const parameter of node.parameters) if (parameter.type === "Identifier") declare(scope, parameter, "parameter").sources.push(undefined);
    statements(node.body, scope);
    if (reuseFunctionNames) used = outerNames;
  }
  function expression(node: Node, scope: Scope): void {
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "Identifier": reference(node, scope); return;
      case "FunctionDeclaration": fn(node, scope); return;
      case "MemberExpression": expression(node.base, scope); return;
      case "TableKeyString": expression(node.value, scope); return;
      default:
        for (const [key, value] of Object.entries(node)) {
          if (["loc", "range", "comments", "globals"].includes(key)) continue;
          if (Array.isArray(value)) value.forEach(item => expression(item, scope));
          else if (value && typeof value === "object") expression(value, scope);
        }
    }
  }
  function statements(nodes: Node[], scope: Scope): void {
    for (const node of nodes) switch (node.type) {
      case "LocalStatement": {
        node.init.forEach((value: Node) => expression(value, scope));
        node.variables.forEach((variable: Node, index: number) => {
          const binding = declare(scope, variable, "local");
          binding.sources.push(node.init[index]);
          if (node.init[index]?.type === "FunctionDeclaration") { binding.functionNode = node.init[index]; functions.add(binding); }
        });
        break;
      }
      case "FunctionDeclaration": {
        if (node.isLocal) {
          const binding = declare(scope, node.identifier, "function");
          binding.functionNode = node;
          functions.add(binding);
          binding.sources.push(node);
        } else if (node.identifier?.type === "Identifier") { reference(node.identifier, scope, true); bindings.get(node.identifier)?.sources.push(node); }
        else expression(node.identifier, scope);
        fn(node, scope);
        break;
      }
      case "AssignmentStatement":
        node.variables.forEach((target: Node, index: number) => {
          if (target.type === "Identifier") { reference(target, scope, true); bindings.get(target)?.sources.push(node.init[index]); }
          else expression(target, scope);
        });
        node.init.forEach((value: Node) => expression(value, scope));
        break;
      case "IfStatement":
        node.clauses.forEach((clause: Node) => { expression(clause.condition, scope); statements(clause.body, child(scope)); });
        break;
      case "DoStatement": statements(node.body, child(scope)); break;
      case "WhileStatement": expression(node.condition, scope); statements(node.body, child(scope)); break;
      case "RepeatStatement": {
        const inner = child(scope);
        statements(node.body, inner);
        expression(node.condition, inner);
        break;
      }
      case "ForNumericStatement": {
        expression(node.start, scope); expression(node.end, scope); expression(node.step, scope);
        const inner = child(scope);
        declare(inner, node.variable, "numeric-for");
        statements(node.body, inner);
        break;
      }
      case "ForGenericStatement": {
        node.iterators.forEach((value: Node) => expression(value, scope));
        const inner = child(scope);
        node.variables.forEach((variable: Node) => declare(inner, variable, "generic-for").sources.push(undefined));
        statements(node.body, inner);
        break;
      }
      default: expression(node, scope);
    }
  }
  statements(ast.body, child());

  const edges = new Map<Binding, Set<Binding>>();
  for (const binding of functions) {
    const calls = new Set<Binding>();
    function inspect(value: any): void {
      if (!value || typeof value !== "object") return;
      if (["CallExpression", "TableCallExpression", "StringCallExpression"].includes(value.type) && value.base.type === "Identifier") {
        const callee = bindings.get(value.base);
        if (callee?.functionNode && !callee.writes) calls.add(callee);
      }
      for (const [key, item] of Object.entries(value)) {
        if (["loc", "range", "comments", "globals"].includes(key)) continue;
        if (Array.isArray(item)) item.forEach(inspect);
        else if (item && typeof item === "object") inspect(item);
      }
    }
    binding.functionNode.body.forEach(inspect);
    edges.set(binding, calls);
  }
  const recursive = new Set<Binding>(), visited = new Set<Binding>();
  const stack: Binding[] = [];
  function cycles(binding: Binding): void {
    const index = stack.indexOf(binding);
    if (index >= 0) { stack.slice(index).forEach(item => recursive.add(item)); return; }
    if (visited.has(binding)) return;
    stack.push(binding);
    edges.get(binding)?.forEach(cycles);
    stack.pop();
    visited.add(binding);
  }
  functions.forEach(cycles);
  return { bindingOf: node => bindings.get(node), isKnownFunction: binding => !!binding.functionNode && binding.writes === 0 && !recursive.has(binding), isUpvalue: node => upvalues.has(node), selfOf: node => selves.get(node) };
}
