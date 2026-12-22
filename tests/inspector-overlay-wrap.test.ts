// The build's wrapping of Chrome's overlay drawing code (packages/devtools-anywhere/scripts/
// inspector-overlay.ts): which globals it takes from the iframe's window, by scope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrapInspectorOverlay } from '../packages/devtools-anywhere/scripts/inspector-overlay.ts';

/** The names the wrapper takes from the window, for `source` plus the globals it must read. */
function names(source: string): string[] {
  const out = wrapInspectorOverlay(`${source}\nwindow; document; CSSStyleSheet; DOMMatrix; Path2D;`);
  const match = /^const NAMES = (.*);$/m.exec(out);
  assert.ok(match?.[1]);
  return JSON.parse(match[1]) as string[];
}

test('a global the code also declares somewhere else is still taken from the window', () => {
  const taken = names(`
    function a() { var getComputedStyle = 1; return getComputedStyle; }
    getComputedStyle(document.body);
    { let devicePixelRatio = 2; devicePixelRatio; }
    devicePixelRatio;
    try {} catch (innerWidth) { innerWidth; }
    innerWidth;
    class B { m(location) { return location; } }
    location;
  `);
  for (const name of ['getComputedStyle', 'devicePixelRatio', 'innerWidth', 'location'])
    assert.ok(taken.includes(name), name);
});

test('names declared where they are read are not taken, hoisted ones included', () => {
  const taken = names(`
    function f() { g(); h; function g() {} var h = 1; }
    const k = () => { let m = 1; return [m, n => n]; };
    for (let i = 0; i < 1; i++) i;
    for (const p of []) p;
    (function q() { q; })();
    class C { static s = C; }
    var { r, t: [u] = [] } = {};
    label: for (;;) break label;
  `);
  for (const name of ['f', 'g', 'h', 'k', 'm', 'n', 'i', 'p', 'q', 'C', 'r', 'u', 'label'])
    assert.ok(!taken.includes(name), name);
});
