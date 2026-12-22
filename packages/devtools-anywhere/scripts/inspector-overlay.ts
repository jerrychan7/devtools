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

/** A scope: the names declared in it, and whether it is a function's (where `var` goes). */
interface Scope {
  names: Set<string>;
  parent: Scope | null;
  fn: boolean;
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const BLOCKS = new Set([
  'BlockStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'SwitchStatement',
  'StaticBlock',
]);

/** Whether the identifier `key` of `parent` is a reference (or a binding), not a property name or label. */
function isReference(parent: AnyNode, key: string): boolean {
  const t = parent.type;
  if (t === 'MemberExpression' && key === 'property' && !parent['computed']) return false;
  if ((t === 'Property' || t === 'MethodDefinition' || t === 'PropertyDefinition') && key === 'key')
    if (!parent['computed'] && !(t === 'Property' && parent['shorthand'])) return false;
  if (t === 'LabeledStatement' || t === 'BreakStatement' || t === 'ContinueStatement') return false;
  return t !== 'MetaProperty';
}

/**
 * The identifiers the code reads where nothing in scope declares them: the globals it uses. By
 * scope, so that a global the code also declares elsewhere (a local `document`) is still one.
 * Function declarations are taken as hoisted to their function, as in sloppy code.
 */
function freeIdentifiers(program: AnyNode): string[] {
  const root: Scope = { names: new Set(), parent: null, fn: true };
  const refs: [string, Scope][] = [];
  const fnOf = (scope: Scope) => {
    let s = scope;
    while (!s.fn && s.parent) s = s.parent;
    return s;
  };
  const stack: [AnyNode, AnyNode | null, string, Scope][] = [[program, null, '', root]];
  for (let next; (next = stack.pop());) {
    const [n, parent, key, scope] = next;
    let inner = scope;
    const id = isNode(n['id']) ? n['id'] : null;
    if (FUNCTIONS.has(n.type)) {
      if (n.type === 'FunctionDeclaration' && id) fnOf(scope).names.add(String(id['name']));
      inner = { names: new Set(), parent: scope, fn: true };
      if (n.type === 'FunctionExpression' && id) inner.names.add(String(id['name']));
      for (const p of Array.isArray(n['params']) ? n['params'] : []) if (isNode(p)) bindings(p, inner.names);
    } else if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') {
      if (n.type === 'ClassDeclaration' && id) scope.names.add(String(id['name']));
      // The class's name is in scope inside it.
      inner = { names: new Set(id ? [String(id['name'])] : []), parent: scope, fn: false };
    } else if (n.type === 'VariableDeclaration') {
      const target = n['kind'] === 'var' ? fnOf(scope) : scope;
      for (const d of Array.isArray(n['declarations']) ? n['declarations'] : [])
        if (isNode(d) && isNode(d['id'])) bindings(d['id'], target.names);
    } else if (n.type === 'CatchClause') {
      inner = { names: new Set(), parent: scope, fn: false };
      if (isNode(n['param'])) bindings(n['param'], inner.names);
    } else if (BLOCKS.has(n.type) && !(parent && FUNCTIONS.has(parent.type) && key === 'body')) {
      // A function's body shares its parameters' scope.
      inner = { names: new Set(), parent: scope, fn: false };
    } else if (n.type === 'Identifier' && parent && isReference(parent, key)) {
      refs.push([String(n['name']), scope]);
    }
    for (const [k, value] of Object.entries(n))
      for (const v of Array.isArray(value) ? value : [value]) if (isNode(v)) stack.push([v, n, k, inner]);
  }
  const free = new Set<string>();
  for (const [name, scope] of refs) {
    let s: Scope | null = scope;
    while (s && !s.names.has(name)) s = s.parent;
    if (!s && !NOT_PARAMETERS.has(name)) free.add(name);
  }
  return [...free].sort();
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
