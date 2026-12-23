// A node's highlight (Overlay.highlightNode, inspect mode's hover), highlightRect and highlightQuad
// against Chrome's: the data Blink hands Chrome's overlay (Overlay.getHighlightObjectForTest:
// InspectorHighlight in inspector_highlight.cc, the box paths and the element info), and the pixels
// Chrome's overlay draws from it (inspector_overlay's drawHighlight), in DevTools' own colors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

const PAGE = `<style>body { margin: 0; font: 13px/16px Arial } #page > * { position: absolute }</style>
<div id=page>
<div id=full style="position:fixed;inset:0;width:100vw;height:100vh"></div>
<div id=box class="a b a" style="left:20px;top:40px;margin:10px;padding:5px;border:3px solid;width:100px;color:rgb(10,20,30);background:#fefefe">hello</div>
<div id=rot style="left:300px;top:60px;width:60px;transform:rotate(20deg)">text that wraps</div>
<div id=rotbox style="left:600px;top:60px;width:60px;height:30px;padding:3px;margin:4px;border:2px solid;transform:rotate(45deg)"></div>
<p id=para style="left:20px;top:200px;margin:0;width:200px">some <span id=inl style="padding:4px;margin:7px;border:1px solid">inline <b>x</b></span> text</p>
<button id=btn aria-label="Go" style="left:20px;top:260px">go</button>
<svg id=sv style="left:200px;top:260px" width=50 height=50><rect id=r x=5 y=5 width=20 height=20 /></svg>
<div id=flex style="left:400px;top:250px;display:flex;gap:4px;width:120px"><b class=m>1</b><b class=m>2</b></div>
<div id=hidden style="left:20px;top:330px;content-visibility:hidden;width:50px;height:20px"><b id=locked>x</b></div>
<div id=lockedgrid style="left:100px;top:330px;display:grid;content-visibility:hidden;width:50px;height:20px"><b id=ingrid>x</b></div>
<p style="left:200px;top:330px;margin:0">an <span id=cvinline style="content-visibility:hidden">inline</span> box</p>
</div>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });
    await t.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), PAGE);
    // Our session with accessibility.js, as <devtools-anywhere> gives it, for the label's name and role.
    await t.page.evaluate(base => {
      window.__session = window.DevtoolsAnywhere.createCdpSession({
        loadAccessibility: () => import(base + '/packages/devtools-anywhere/dist/accessibility.js'),
      });
    }, env.baseUrl);
    await t.chrome.send('DOM.enable');
    await t.chrome.send('Overlay.enable');
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

/** A node's id on a side, found by an expression for it. */
async function nodeId(side: Side, expression: string): Promise<number> {
  await side.send('DOM.getDocument', { depth: -1 });
  const { result } = await side.send('Runtime.evaluate', { expression });
  assert.ok(result.objectId, expression);
  return (await side.send('DOM.requestNode', { objectId: result.objectId })).nodeId;
}

const byId = (id: string) => `document.getElementById('${id}')`;

const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

/**
 * Our overlay's first drawHighlight call, once it made one; with `a11y`, once its label has the
 * accessible name and role (accessibility.js loads on the first one).
 */
async function drawn(a11y = false): Promise<Record<string, unknown>> {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
    await frames();
    const calls = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    const call = calls.find(c => c[0] === 'drawHighlight')?.[1] as Record<string, unknown> | undefined;
    const info = call?.['elementInfo'] as Record<string, unknown> | undefined;
    if (call && (!a11y || !info || info['showAccessibilityInfo'])) return call;
  }
  throw new Error('the overlay did not call drawHighlight');
}

const rgba = (r: number, g: number, b: number, a?: number): Protocol.DOM.RGBA => ({
  r,
  g,
  b,
  ...(a === undefined ? {} : { a }),
});

/** getHighlightObjectForTest's config (InspectorHighlight::DefaultConfig), with the styles. */
const DEFAULT: Protocol.Overlay.HighlightConfig = {
  showInfo: true,
  showStyles: true,
  showRulers: true,
  showExtensionLines: true,
  showAccessibilityInfo: true,
  contentColor: rgba(255, 0, 0, 0),
  paddingColor: rgba(0, 255, 0, 0),
  borderColor: rgba(0, 0, 255, 0),
  marginColor: rgba(255, 255, 255, 0),
  eventTargetColor: rgba(128, 128, 128, 0),
  shapeColor: rgba(0, 0, 0, 0),
  shapeMarginColor: rgba(128, 128, 128, 0),
  gridHighlightConfig: {},
  flexContainerHighlightConfig: {},
  flexItemHighlightConfig: {},
};

/**
 * Paths with their numbers rounded, to compare; without the content box's outline, which
 * getHighlightObjectForTest's config has and highlightNode's cannot (ToHighlightConfig reads none).
 */
const roundPaths = (paths: unknown) =>
  (paths as { path: unknown[]; outlineColor?: string }[]).map(({ path, ...rest }) => ({
    ...Object.fromEntries(Object.entries(rest).filter(([key]) => key !== 'outlineColor')),
    path: path.map(v => (typeof v === 'number' ? Math.round(v * 2) / 2 : v)),
  }));

const NODES: [string, string][] = [
  ['an element filling the viewport', byId('full')],
  ['a box with margin, border, padding and text', byId('box')],
  ['a rotated box: quads, and its untransformed size in the label', byId('rotbox')],
  ['an inline box over a line', byId('inl')],
  ['a button, keyboard focusable, with its name and role', byId('btn')],
  ['an SVG shape', byId('r')],
  ['a flex container', byId('flex')],
  ['a text node under a rotated ancestor', `${byId('rot')}.firstChild`],
  ['a text node in a line', `${byId('para')}.firstChild`],
  ['a node under content-visibility: hidden', byId('locked')],
  ['a node in a grid content-visibility hides: no grid drawn', byId('ingrid')],
  ['text in an inline box, which content-visibility does not lock', `${byId('cvinline')}.firstChild`],
];

for (const [what, expression] of NODES)
  test(`a node's highlight data is Blink's: ${what}`, async () => {
    const { highlight } = await t.chrome.send('Overlay.getHighlightObjectForTest', {
      nodeId: await nodeId(t.chrome, expression),
      includeStyle: true,
    });
    const chrome = highlight as Record<string, unknown>;
    await t.ours.send('Overlay.highlightNode', { nodeId: await nodeId(t.ours, expression), highlightConfig: DEFAULT });
    const ours = await drawn(true);
    await t.ours.send('Overlay.hideHighlight');
    assert.deepEqual(roundPaths(ours['paths']), roundPaths(chrome['paths']));
    for (const key of ['showRulers', 'showExtensionLines', 'showAccessibilityInfo', 'colorFormat'])
      assert.deepEqual(ours[key], chrome[key], key);
    assert.deepEqual(ours['elementInfo'], chrome['elementInfo']);
    for (const key of ['gridInfo', 'flexInfo', 'flexItemInfo'])
      assert.equal(key in ours, key in chrome, `${key} drawn as in Chrome`);
  });

/** DevTools' highlight on hovering a node in the Elements panel (OverlayModel's 'all' mode). */
const DEVTOOLS: Protocol.Overlay.HighlightConfig = {
  showInfo: true,
  showRulers: false,
  showStyles: false,
  showAccessibilityInfo: false,
  showExtensionLines: false,
  contrastAlgorithm: 'aa',
  contentColor: rgba(111, 168, 220, 0.66),
  paddingColor: rgba(147, 196, 125, 0.55),
  borderColor: rgba(255, 229, 153, 0.66),
  marginColor: rgba(246, 178, 107, 0.66),
  eventTargetColor: rgba(255, 196, 196, 0.66),
  shapeColor: rgba(96, 82, 177, 0.8),
  shapeMarginColor: rgba(96, 82, 127, 0.6),
  gridHighlightConfig: {},
  flexContainerHighlightConfig: {},
  flexItemHighlightConfig: {},
};

/** Inspect mode's, with the detailed tooltip: styles, contrast and accessibility. */
const DETAILED = { ...DEVTOOLS, showStyles: true, showAccessibilityInfo: true };

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/** Draws with `draw` on each side and compares the pixels Chrome's overlay covers. */
async function samePixels(what: string, draw: (side: Side) => Promise<unknown>, a11y = false) {
  await draw(t.chrome);
  await frames();
  const chrome = await shot();
  await t.chrome.send('Overlay.hideHighlight');
  await draw(t.ours);
  await drawn(a11y);
  const ours = await shot();
  await t.ours.send('Overlay.hideHighlight');
  await frames();
  // Hidden: nothing drawn, the drawing layer gone.
  assert.deepEqual(await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls()), []);
  const blank = await shot();
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  const covered = mismatches(chrome, blank, all);
  const missed = mismatches(chrome, ours, all, 48);
  assert.ok(covered > 100, `${what}: Chrome's highlight covers ${covered} pixels`);
  assert.ok(missed < covered / 50, `${what}: ${missed} of the ${covered} pixels differ`);
}

const PIXELS: [string, string, Protocol.Overlay.HighlightConfig][] = [
  ["DevTools' colors on an element filling the viewport, no padding or margin", byId('full'), DEVTOOLS],
  ["DevTools' colors on a box with margin, border and padding", byId('box'), DEVTOOLS],
  ["DevTools' colors on a text node under a rotated ancestor", `${byId('rot')}.firstChild`, DEVTOOLS],
  ["DevTools' colors on an inline box", byId('inl'), DEVTOOLS],
  ['the detailed tooltip of a button', byId('btn'), DETAILED],
  ['the detailed tooltip of a box with text, its contrast', byId('box'), DETAILED],
];

for (const [what, expression, highlightConfig] of PIXELS)
  test(`highlightNode draws as Chrome does: ${what}`, () =>
    samePixels(
      what,
      async side => side.send('Overlay.highlightNode', { nodeId: await nodeId(side, expression), highlightConfig }),
      highlightConfig.showAccessibilityInfo
    ));

test('highlightNode with a selector highlights its matches too, as Chrome does', () =>
  samePixels('selector', async side =>
    side.send('Overlay.highlightNode', {
      nodeId: await nodeId(side, byId('flex')),
      selector: '.m',
      highlightConfig: DEVTOOLS,
    })
  ));

test('highlightRect and highlightQuad draw as Chrome does', async () => {
  const color = rgba(111, 168, 220, 0.66);
  const outlineColor = rgba(9, 83, 148);
  await samePixels('rect', side =>
    side.send('Overlay.highlightRect', { x: 10, y: 20, width: 130, height: 40, color, outlineColor })
  );
  await samePixels('quad', side =>
    side.send('Overlay.highlightQuad', { quad: [50, 60, 250, 90, 220, 190, 40, 150], color, outlineColor })
  );
});

/** Our overlay's drawHighlight calls, all of them (a selector's matches have one each). */
const drawnHighlights = async () =>
  (await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls()))
    .filter(c => c[0] === 'drawHighlight')
    .map(c => c[1] as Record<string, unknown>);

/** Chrome's highlight data of a node, as Blink computes it now. */
async function chromeHighlight(expression: string): Promise<Record<string, unknown>> {
  const { highlight } = await t.chrome.send('Overlay.getHighlightObjectForTest', {
    nodeId: await nodeId(t.chrome, expression),
    includeStyle: true,
  });
  return highlight as Record<string, unknown>;
}

/** A highlight's box paths, rounded, by name: their geometry without the config's colors. */
const shapes = (paths: unknown) => roundPaths(paths).map(p => [Reflect.get(p, 'name'), p.path]);

/** Waits for one of our drawHighlight calls to have Chrome's paths (and label) for `expression`. */
async function followed(what: string, expression: string, label = true) {
  const chrome = await chromeHighlight(expression);
  const want = shapes(chrome['paths']);
  let last: unknown;
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
    await frames();
    const calls = await drawnHighlights();
    const call = calls.find(c => {
      try {
        assert.deepEqual(shapes(c['paths']), want);
        return true;
      } catch {
        return false;
      }
    });
    if (call) {
      if (label) assert.deepEqual(call['elementInfo'], chrome['elementInfo'], `${what}: the label`);
      return;
    }
    last = calls.map(c => shapes(c['paths']));
  }
  assert.fail(`${what}: the highlight did not follow the node: ${JSON.stringify(last)} != ${JSON.stringify(want)}`);
}

// Chrome draws the highlight again on every frame (FrameOverlay::UpdatePrePaint, from the frame
// view's prepaint): it follows a node a script or an animation moves or resizes, its label too.
test("a node's highlight follows the node as it changes, as Chrome's does", async () => {
  const box = byId('box');
  try {
    await t.ours.send('Overlay.highlightNode', { nodeId: await nodeId(t.ours, box), highlightConfig: DEFAULT });
    await drawn(true);
    await t.page.evaluate(() => {
      const el = document.getElementById('box') as HTMLElement;
      el.style.width = '160px';
      el.style.transform = 'translate(30px, 20px)';
    });
    await followed('resized and moved by a script', box);
    // A running animation: drawn anew as it goes.
    await t.page.evaluate(() => {
      const el = document.getElementById('box') as HTMLElement;
      el.style.transform = '';
      el.animate([{ translate: '0 0' }, { translate: '300px 0' }], { duration: 100000 });
    });
    const first = JSON.stringify((await drawnHighlights())[0]?.['paths']);
    let moved = false;
    for (const start = Date.now(); !moved && Date.now() - start < WAIT_LIMIT;) {
      await frames();
      moved = JSON.stringify((await drawnHighlights())[0]?.['paths']) !== first;
    }
    assert.ok(moved, 'the highlight moves with the animation');
  } finally {
    await t.ours.send('Overlay.hideHighlight');
    await t.page.evaluate(() => {
      const el = document.getElementById('box') as HTMLElement;
      for (const a of el.getAnimations()) a.cancel();
      el.style.width = '100px';
      el.style.transform = '';
    });
  }
});

test("a text node's highlight and a selector's matches follow their nodes too", async () => {
  try {
    const text = `${byId('para')}.firstChild`;
    await t.ours.send('Overlay.highlightNode', { nodeId: await nodeId(t.ours, text), highlightConfig: DEFAULT });
    await drawn(true);
    await t.page.evaluate(() => {
      (document.getElementById('para') as HTMLElement).style.top = '220px';
    });
    await followed('a text node moved', text);
    await t.ours.send('Overlay.highlightNode', {
      nodeId: await nodeId(t.ours, byId('flex')),
      selector: '.m',
      highlightConfig: DEVTOOLS,
    });
    await drawn();
    await t.page.evaluate(() => {
      (document.querySelectorAll('#flex .m')[1] as HTMLElement).style.paddingLeft = '25px';
    });
    // The matches' highlights have no label of their own.
    await followed('a match resized', `document.querySelectorAll('#flex .m')[1]`, false);
  } finally {
    await t.ours.send('Overlay.hideHighlight');
    await t.page.evaluate(() => {
      (document.getElementById('para') as HTMLElement).style.top = '200px';
      (document.querySelectorAll('#flex .m')[1] as HTMLElement).style.paddingLeft = '';
    });
  }
});

test("a still node's highlight is not drawn again on every frame", async () => {
  try {
    await t.ours.send('Overlay.highlightNode', { nodeId: await nodeId(t.ours, byId('box')), highlightConfig: DEFAULT });
    await drawn(true);
    await frames();
    // The calls the drawing layer last handed the package: the same array until it draws anew.
    await t.page.evaluate(() => {
      Object.assign(window, { __drawnBefore: window.__devtoolsAnywhereTest.overlay.drawnCalls() });
    });
    for (let i = 0; i < 5; i++) await frames();
    assert.ok(
      await t.page.evaluate(
        () => Reflect.get(window, '__drawnBefore') === window.__devtoolsAnywhereTest.overlay.drawnCalls()
      ),
      'nothing drawn again'
    );
  } finally {
    await t.ours.send('Overlay.hideHighlight');
  }
});
