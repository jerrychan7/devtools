// Makes Chrome's overlay drawing code (inspector_overlay's main.js, copied by the frontend build:
// src/cdp-agent/domains/overlay/inspector-overlay/README.md) into inspector-overlay.js, the
// module the overlay loads on demand to draw in its own iframe (domains/overlay/drawing.ts).
//
// The package is a script written for a window of its own: it reads `window`, `document`,
// `CSSStyleSheet` and the like as globals. Loaded as a module of the page, those would be the
// page's, and a style sheet made in the page cannot be adopted by the iframe's document. Chrome's
// overlay is a `with (win)` away, which a module (strict code) cannot have: the package's free
// identifiers become the parameters of a function instead, called with the iframe window's
// properties of those names. It is also made fit for pages that require Trusted Types: its only
// HTML sinks, `x.innerHTML = ''`, become `x.replaceChildren()`; any other sink fails the build.
import { parse, type Node } from 'acorn';

/** Identifiers the wrapper may not take as parameters (strict mode), or need not. */
const NOT_PARAMETERS = new Set(['arguments', 'eval', 'undefined', 'NaN', 'Infinity']);

/** Ways of writing HTML or script that Trusted Types guards, by property name. */
const SINKS = new Set([
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'setHTMLUnsafe',
  'createContextualFragment',
  'parseFromString',
  'srcdoc',
  'write',
  'writeln',
]);

type AnyNode = Node & Record<string, unknown>;

const isNode = (value: unknown): value is AnyNode =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string';

/** Calls `visit` on each node under `node`, with its parent and the key it is under. */
function walk(node: AnyNode, visit: (node: AnyNode, parent: AnyNode | null, key: string) => void) {
  const stack: [AnyNode, AnyNode | null, string][] = [[node, null, '']];
  for (let next; (next = stack.pop());) {
    const [n, parent, key] = next;
    visit(n, parent, key);
    for (const [k, value] of Object.entries(n)) {
      for (const v of Array.isArray(value) ? value : [value]) if (isNode(v)) stack.push([v, n, k]);
    }
  }
}

/** The names a pattern (a parameter, a declarator's id, …) binds; not those its defaults or computed keys read. */
function bindings(pattern: AnyNode, out: Set<string>) {
  const at = (value: unknown) => isNode(value) && bindings(value, out);
  switch (pattern.type) {
    case 'Identifier':
      out.add(String(pattern['name']));
      break;
    case 'AssignmentPattern':
      at(pattern['left']);
      break;
    case 'RestElement':
      at(pattern['argument']);
      break;
    case 'ArrayPattern':
      for (const element of Array.isArray(pattern['elements']) ? pattern['elements'] : []) at(element);
      break;
    case 'ObjectPattern':
      for (const p of Array.isArray(pattern['properties']) ? pattern['properties'] : [])
        if (isNode(p)) at(p.type === 'Property' ? p['value'] : p['argument']);
      break;
  }
}

/** The identifiers the code reads that nothing in it declares: the globals it uses. */
function freeIdentifiers(program: AnyNode): string[] {
  const bound = new Set<string>();
  const used = new Set<string>();
  walk(program, (n, parent, key) => {
    switch (n.type) {
      case 'VariableDeclarator':
        if (isNode(n['id'])) bindings(n['id'], bound);
        break;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        if (isNode(n['id'])) bound.add(String(n['id']['name']));
        for (const p of Array.isArray(n['params']) ? n['params'] : []) if (isNode(p)) bindings(p, bound);
        break;
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (isNode(n['id'])) bound.add(String(n['id']['name']));
        break;
      case 'CatchClause':
        if (isNode(n['param'])) bindings(n['param'], bound);
        break;
      case 'Identifier': {
        if (!parent) break;
        const t = parent.type;
        if (t === 'MemberExpression' && key === 'property' && !parent['computed']) break;
        if ((t === 'Property' || t === 'MethodDefinition' || t === 'PropertyDefinition') && key === 'key')
          if (!parent['computed'] && !(t === 'Property' && parent['shorthand'])) break;
        if (t === 'LabeledStatement' || t === 'BreakStatement' || t === 'ContinueStatement') break;
        if (t === 'MetaProperty') break;
        used.add(String(n['name']));
        break;
      }
    }
  });
  return [...used].filter(name => !bound.has(name) && !NOT_PARAMETERS.has(name)).sort();
}

/** The name of a non-computed member's property, or of a computed one given as a string. */
function propertyName(n: AnyNode): string | null {
  const p = n['property'];
  if (!isNode(p)) return null;
  if (!n['computed'] && p.type === 'Identifier') return String(p['name']);
  if (n['computed'] && p.type === 'Literal' && typeof p['value'] === 'string') return p['value'];
  return null;
}

/** inspector-overlay.js, the module made of the package's main.js (see the top of this file). */
export function wrapInspectorOverlay(source: string): string {
  const program: unknown = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  if (!isNode(program)) throw new Error('inspector_overlay could not be parsed');
  const edits: { start: number; end: number; text: string }[] = [];
  const sinks: { name: string; at: number }[] = [];
  walk(program, n => {
    if (n.type === 'AssignmentExpression' && n['operator'] === '=' && isNode(n['left']) && isNode(n['right'])) {
      const { left, right } = n;
      if (left.type === 'MemberExpression' && propertyName(left) === 'innerHTML' && isNode(left['object']))
        if (right.type === 'Literal' && right['value'] === '') {
          const object = left['object'];
          edits.push({
            start: n.start,
            end: n.end,
            text: `${source.slice(object.start, object.end)}.replaceChildren()`,
          });
          return;
        }
    }
    if (n.type === 'MemberExpression') {
      const name = propertyName(n);
      if (name !== null && SINKS.has(name)) sinks.push({ name, at: n.start });
    }
  });
  // The members of the assignments replaced above go with them.
  const left = sinks.filter(({ at }) => !edits.some(e => at >= e.start && at < e.end));
  if (left.length)
    throw new Error(
      `inspector_overlay writes HTML in a way not made fit for Trusted Types: ${left.map(s => `${s.name} at ${s.at}`).join(', ')}`
    );
  let code = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, e.start) + e.text + code.slice(e.end);

  const names = freeIdentifiers(program);
  for (const needed of ['window', 'document', 'CSSStyleSheet', 'DOMMatrix', 'Path2D'])
    if (!names.includes(needed))
      throw new Error(`inspector_overlay no longer reads the global ${needed}: check the wrapper`);
  return (
    '// Chrome DevTools inspector_overlay (BSD-3-Clause, The Chromium Authors), made into a module run\n' +
    "// against another window by devtools-anywhere's scripts/inspector-overlay.ts.\n" +
    `const NAMES = ${JSON.stringify(names)};\n` +
    `function run(${names.join(', ')}) {\n${code}\n}\n` +
    '/** Runs the package in `win`, whose `dispatch` then draws. */\n' +
    'export function install(win) {\n  run(...NAMES.map(name => win[name]));\n}\n'
  );
}
