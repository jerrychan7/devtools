import { Kind, tokenize } from '../core/lexer';

/**
 * The specifiers of a module's static imports and re-exports (`import 'x'`, `import a from 'x'`,
 * `export * from 'x'`): the modules the browser loads with it, which a worker's Resource Timing does
 * not list. Dynamic `import()` and `import.meta` are not static imports.
 */
export function staticImports(source: string): string[] {
  const tokens = tokenize(source, { module: true });
  const text = (i: number) => source.slice(tokens.starts[i], tokens.ends[i]);
  const specifiers: string[] = [];
  let inStatement = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens.depths[i] !== 0) continue;
    const kind = tokens.kinds[i];
    if (kind === Kind.Word && (text(i) === 'import' || text(i) === 'export')) {
      const next = i + 1 < tokens.length ? text(i + 1) : '';
      // Not import(…) nor import.meta.
      inStatement = next !== '(' && next !== '.';
      if (inStatement && tokens.kinds[i + 1] === Kind.String) {
        specifiers.push(unquote(text(i + 1)));
        inStatement = false;
      }
    } else if (inStatement && kind === Kind.Word && text(i) === 'from' && tokens.kinds[i + 1] === Kind.String) {
      specifiers.push(unquote(text(i + 1)));
      inStatement = false;
    } else if (kind === Kind.Punct && text(i) === ';') inStatement = false;
  }
  return specifiers;
}

/** A string literal's value, for the plain specifiers modules use (escapes left as they are). */
const unquote = (literal: string) => literal.slice(1, -1);
