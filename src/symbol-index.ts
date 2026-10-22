import { parseAnalysisSource } from './analysis-parser.js';

export interface LuaSymbolRange {
  names: string[];
  kind: string;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  references: string[];
  dynamicAccess: boolean;
}

/** Exact top-level AST ranges, including complete nested closures. No source rewriting. */
export function indexLuaSymbols(source: string): LuaSymbolRange[] {
  const { ast } = parseAnalysisSource(source);
  function name(node: any): string | undefined {
    if (node?.type === 'Identifier') return node.name;
    if (node?.type === 'MemberExpression') {
      const base = name(node.base);
      return base ? base + '.' + node.identifier.name : undefined;
    }
    return undefined;
  }
  return ast.body.map((statement: any) => {
    const names = statement.type === 'FunctionDeclaration' ? [name(statement.identifier)] :
      (statement.variables ?? []).map(name);
    const references = new Set<string>();
    let dynamicAccess = false;
    function visit(node: any): void {
      if (!node || typeof node !== 'object') return;
      const symbol = name(node);
      if (symbol) references.add(symbol);
      // Literal bracket keys can also name methods; retain the enclosing module
      // conservatively until computed references have explicit resolution.
      if (node.type === 'IndexExpression') dynamicAccess = true;
      for (const [key, value] of Object.entries(node)) {
        if (['loc', 'range', 'comments'].includes(key)) continue;
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    }
    visit(statement);
    return { names: names.filter((value: unknown): value is string => typeof value === 'string'), kind: statement.type,
      start: statement.range[0], end: statement.range[1], startLine: statement.loc.start.line, endLine: statement.loc.end.line,
      references: [...references].sort(), dynamicAccess };
  });
}
