import { parse } from "luaparse";

/** Recover expression parentheses without rewriting source/ranges or patching parser globals. */
export function expressionParentheses(source: string, ast: any): WeakSet<object> {
  // The lexer skips comments and treats strings/long strings as single tokens.
  const lexer = parse(source.replace(/^#![^\r\n]*/, line => " ".repeat(line.length)), { wait: true, luaVersion: "5.1", comments: false, ranges: true });
  const tokens: any[] = [];
  for (;;) { const token = lexer.lex(); if (token.type === 1) break; tokens.push(token); }
  const opens: number[] = [];
  const pairs = new Map<number, number>();
  tokens.forEach((token, index) => {
    if (token.value === "(" && token.type === 32) opens.push(index);
    if (token.value === ")" && token.type === 32) { const open = opens.pop(); if (open != null) pairs.set(open, index); }
  });
  const byStart = new Map(tokens.map((token, i) => [token.range[0], i]));
  const byEnd = new Map(tokens.map((token, i) => [token.range[1], i]));
  const callOpens = new Set<number>();
  function walk(node: any, action: (node: any) => void): void {
    if (!node || typeof node !== "object") return;
    action(node);
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "range", "comments", "globals"].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(child => walk(child, action));
      else if (value && typeof value === "object") walk(value, action);
    }
  }
  const closeToOpen = new Map([...pairs].map(([open, close]) => [close, open]));
  walk(ast, node => {
    if (node.type === "CallExpression") {
      const close = byEnd.get(node.range[1]);
      const open = close == null ? undefined : closeToOpen.get(close);
      if (open != null) callOpens.add(open);
    }
  });
  const result = new WeakSet<object>();
  walk(ast, node => {
    if (!node.range || !["CallExpression", "TableCallExpression", "StringCallExpression", "VarargLiteral"].includes(node.type)) return;
    const first = byStart.get(node.range[0]), last = byEnd.get(node.range[1]);
    if (first == null || last == null) return;
    const open = first - 1;
    if (!callOpens.has(open) && pairs.get(open) === last + 1) result.add(node);
  });
  return result;
}
