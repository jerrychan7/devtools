// The grid and flex overlays, drawn by Chrome's own overlay code (drawing.ts) from the data we
// compute (highlights/): the data against what Blink gives Chrome's overlay
// (Overlay.getGridHighlightObjectsForTest, Overlay.getHighlightObjectForTest), and the pixels
// against Chrome's own overlay. The page loads the tests' bundle by its URL, so that the overlay
// loads inspector-overlay.js from next to it, as on a real page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

const PAGE = `<style>
  body { margin: 0 }
  .g { display: grid; grid-template-columns: 100px 1fr 120px; grid-template-rows: 60px 80px; gap: 10px 20px;
       width: 400px; padding: 5px; border: 3px solid #ccc; position: absolute }
</style>
<div id=g class=g style="left:10px;top:10px"><i>a</i><i>b</i><i>c</i><i>d</i></div>
<div id=r class=g style="left:470px;top:40px;width:300px;transform:rotate(8deg)"><i>a</i></div>
<div id=f style="position:absolute;left:10px;top:250px;display:flex;flex-wrap:wrap;justify-content:space-between;
  gap:12px 7px;width:300px;padding:4px;border:2px solid"><b style="width:120px;margin:3px">x</b><b
  style="width:100px">y</b><b style="width:90px">z</b><b style="position:absolute">abs</b></div>
<div id=c style="position:absolute;left:10px;top:380px;display:flex;flex-direction:column;align-items:center;
  height:120px;width:200px;gap:9px"><b>p</b><b>q</b></div>
<div id=z class=g style="left:250px;top:400px;zoom:0.5"><i>a</i></div>
<div id=a style="position:absolute;left:250px;top:250px;display:flex;width:200px;height:120px">
  <b style="height:10px;width:30px;align-self:flex-start"></b><b style="height:10px;width:30px;align-self:flex-end"></b>
  <b style="height:100px;width:30px"></b><b style="width:0;height:0"></b></div>
<div id=rtl dir=rtl style="position:absolute;left:600px;top:250px;display:flex;flex-wrap:wrap;width:150px;gap:4px">
  <b style="width:60px">1</b><b style="width:60px">2</b><b style="width:60px">3</b></div>
<div id=n style="position:absolute;left:600px;top:330px;display:flex;width:150px"><b style="width:60px">1</b><b
  style="width:60px;margin-left:-20px">2</b></div>
<div id=v style="position:absolute;left:780px;top:250px;display:flex;flex-direction:column;flex-wrap:wrap;
  writing-mode:vertical-rl;width:100px;height:60px"><b style="width:40px">1</b><b style="width:40px">2</b><b
  style="width:40px">3</b></div>
<div id=m style="position:absolute;left:600px;top:400px;display:flex;flex-wrap:wrap;width:100px;row-gap:0"><b
  style="width:60px;height:20px;margin-bottom:-15px">1</b><b style="width:60px;height:20px;margin-top:-15px">2</b><b
  style="width:60px;height:20px;margin:-8px 0">3</b></div>
<iframe id=fr style="position:absolute;left:420px;top:320px;width:300px;height:200px;border:4px solid;padding:6px"
  srcdoc="<body style=margin:0><div id=ig style='display:grid;grid-template-columns:50px 70px;grid-template-rows:30px 30px;gap:5px;margin:7px'><i>a</i></div>"></iframe>`;

/** Opens PAGE, then puts `head` first in its head (style sheets, a CSP), once its iframe is loaded. */
async function open(head = ''): Promise<TestPage> {
  assert.ok(env);
  const page = await openPage(env, [], undefined, { testBundle: true });
  await page.page.setViewport({ width: 900, height: 600, deviceScaleFactor: 1 });
  await page.page.evaluate(
    async (html, head) => {
      document.body.insertAdjacentHTML('beforeend', html);
      const frame = document.getElementById('fr');
      await new Promise(resolve => frame?.addEventListener('load', resolve, { once: true }));
      document.head.insertAdjacentHTML('afterbegin', head);
    },
    PAGE,
    head
  );
  await page.chrome.send('DOM.enable');
  await page.chrome.send('Overlay.enable');
  await page.ours.send('Overlay.enable');
  return page;
}

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await open();
  },
  () => env?.close()
);

const red = (a = 1) => ({ r: 255, g: 0, b: 0, a });
/** What DevTools sends for a grid (OverlayPersistentHighlighter), less the labels, not drawn yet. */
const GRID: Protocol.Overlay.GridHighlightConfig = {
  gridBorderColor: red(),
  rowLineColor: red(),
  columnLineColor: red(),
  rowLineDash: true,
  columnLineDash: true,
  rowGapColor: red(0.3),
  columnGapColor: red(0.3),
  rowHatchColor: red(0.8),
  columnHatchColor: red(0.8),
  showGridExtensionLines: true,
};
const purple = { r: 156, g: 39, b: 176, a: 1 };
/** What DevTools sends for a flex container (OverlayPersistentHighlighter). */
const FLEX: Protocol.Overlay.FlexContainerHighlightConfig = {
  containerBorder: { color: purple, pattern: 'dashed' },
  itemSeparator: { color: purple, pattern: 'dotted' },
  lineSeparator: { color: purple, pattern: 'dashed' },
  mainDistributedSpace: { hatchColor: purple },
  crossDistributedSpace: { hatchColor: purple },
  rowGapSpace: { hatchColor: purple },
  columnGapSpace: { hatchColor: purple },
  crossAlignment: { color: { r: 0, g: 0, b: 0, a: 1 } },
};

/**
 * Nodes' ids on a side, found by their id attributes in the page or its iframe, from one document
 * (each DOM.getDocument gives new ids).
 */
async function nodeIds(side: Side, ids: string[]): Promise<number[]> {
  const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
  return ids.map(id => {
    const find = (n: Protocol.DOM.Node): Protocol.DOM.Node | undefined => {
      const attributes = n.attributes ?? [];
      for (let i = 0; i < attributes.length; i += 2) if (attributes[i] === 'id' && attributes[i + 1] === id) return n;
      return [...(n.children ?? []), ...(n.contentDocument ? [n.contentDocument] : [])].map(find).find(Boolean);
    };
    const node = find(root);
    assert.ok(node, `#${id}`);
    return node.nodeId;
  });
}

/** Waits for the next frames. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

/** What our overlay drew last, once it drew `count` calls (inspector-overlay.js loads first). */
async function drawn(count: number): Promise<[string, Record<string, unknown>][]> {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
    await frames();
    const calls = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    if (calls.length === count) return calls as [string, Record<string, unknown>][];
  }
  throw new Error(`the overlay did not draw ${count} calls`);
}

async function showOurs(grids: string[], flexes: string[]) {
  const ids = await nodeIds(t.ours, [...grids, ...flexes]);
  await t.ours.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: grids.map((_, i) => ({ nodeId: ids[i] ?? 0, gridHighlightConfig: GRID })),
  });
  await t.ours.send('Overlay.setShowFlexOverlays', {
    flexNodeHighlightConfigs: flexes.map((_, i) => ({
      nodeId: ids[grids.length + i] ?? 0,
      flexContainerHighlightConfig: FLEX,
    })),
  });
}

async function showChrome(grids: string[], flexes: string[]) {
  const ids = await nodeIds(t.chrome, [...grids, ...flexes]);
  await t.chrome.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: grids.map((_, i) => ({ nodeId: ids[i] ?? 0, gridHighlightConfig: GRID })),
  });
  await t.chrome.send('Overlay.setShowFlexOverlays', {
    flexNodeHighlightConfigs: flexes.map((_, i) => ({
      nodeId: ids[grids.length + i] ?? 0,
      flexContainerHighlightConfig: FLEX,
    })),
  });
}

/** The numbers of a path, rounded to a tenth of a pixel, with its commands. */
const round = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(round)
    : typeof value === 'number'
      ? Math.round(value * 10) / 10
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, round(v)]))
        : value;

const pick = (from: unknown, keys: string[]) =>
  round(Object.fromEntries(keys.map(key => [key, typeof from === 'object' && from ? Reflect.get(from, key) : null])));

const GRID_KEYS = ['rotationAngle', 'rows', 'rowGaps', 'columns', 'columnGaps', 'gridBorder'];
const FLEX_KEYS = ['containerBorder', 'isHorizontalFlow', 'isReverse', 'alignItemsStyle', 'mainGap', 'crossGap'];

test('the grid data is what Blink gives Chrome: in the page, rotated, zoomed, in an iframe', async () => {
  const ids = ['g', 'r', 'z', 'ig'];
  // One at a time: Chrome does not give them in the order asked.
  const chrome: unknown[] = [];
  for (const id of ids) {
    const { highlights } = await t.chrome.send('Overlay.getGridHighlightObjectsForTest', {
      nodeIds: await nodeIds(t.chrome, [id]),
    });
    chrome.push(Reflect.get(highlights, 'gridHighlights')?.[0]);
  }
  await showOurs(ids, []);
  const ours = await drawn(ids.length);
  ids.forEach((id, i) => {
    assert.equal(ours[i]?.[0], 'drawGridHighlight');
    assert.deepEqual(pick(ours[i]?.[1], GRID_KEYS), pick(chrome[i], GRID_KEYS), id);
  });
  await showOurs([], []);
});

test('the flex data is what Blink gives Chrome: lines, items, axes, gaps', async () => {
  // Wrapping; a column; items aligned apart, one empty; right to left; a negative margin; vertical;
  // lines whose items' negative cross margins pull them into each other.
  for (const id of ['f', 'c', 'a', 'rtl', 'n', 'v', 'm']) {
    const [node = 0] = await nodeIds(t.chrome, [id]);
    const { highlight } = await t.chrome.send('Overlay.getHighlightObjectForTest', { nodeId: node });
    const chrome: unknown = Reflect.get(highlight, 'flexInfo')?.[0];
    await showOurs([], [id]);
    const [call] = await drawn(1);
    assert.equal(call?.[0], 'drawFlexContainerHighlight');
    assert.deepEqual(pick(call?.[1], FLEX_KEYS), pick(chrome, FLEX_KEYS), id);
    const borders = (info: unknown) =>
      round((Reflect.get(Object(info), 'lines') as { itemBorder: unknown }[][]).map(l => l.map(i => i.itemBorder)));
    assert.deepEqual(borders(call?.[1]), borders(chrome), `${id} lines`);
    await showOurs([], []);
  }
});

test('a node that is no grid or flex container, or no element, is left out as in Chrome', async () => {
  const { root } = await t.ours.send('DOM.getDocument', { depth: -1 });
  const find = (n: Protocol.DOM.Node): Protocol.DOM.Node | undefined =>
    n.nodeValue === 'a' ? n : (n.children ?? []).map(find).find(Boolean);
  const text = find(root)?.nodeId ?? 0;
  const { nodeId: body } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'body' });
  const { nodeId: g } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#g' });
  await t.ours.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: [body, text, g].map(nodeId => ({ nodeId, gridHighlightConfig: GRID })),
  });
  await t.ours.send('Overlay.setShowFlexOverlays', {
    flexNodeHighlightConfigs: [body, g].map(nodeId => ({ nodeId, flexContainerHighlightConfig: FLEX })),
  });
  // #g alone is drawn, as a grid.
  assert.deepEqual(
    (await drawn(1)).map(([name]) => name),
    ['drawGridHighlight']
  );
  await showOurs([], []);
});

/** A screenshot of the page, as PNG pixels. */
const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/**
 * Shows the overlays on Chrome, then on ours, which draws `count` of them: how many pixels
 * Chrome's covers, and how many of the screenshot differ between the two (beyond antialiasing).
 */
async function compare(grids: string[], flexes: string[], count = grids.length + flexes.length) {
  await showChrome(grids, flexes);
  await frames();
  const chrome = await shot();
  await showChrome([], []);
  await showOurs(grids, flexes);
  await drawn(count);
  const ours = await shot();
  await showOurs([], []);
  await frames();
  const none = await shot();
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  return { covered: mismatches(chrome, none, all), missed: mismatches(chrome, ours, all, 48) };
}

test("the overlays look like Chrome's", async () => {
  const { covered, missed } = await compare(['g', 'ig'], ['f', 'c']);
  assert.ok(covered > 5000, `Chrome's overlay covers ${covered} pixels`);
  assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
});

test("neither a strict CSP with Trusted Types nor the page's styles keep the overlays from being drawn", async () => {
  const main = t;
  // Styles that would hide, move or tint an iframe of ours, the page dark; then a CSP that allows
  // no inline script or style and requires Trusted Types for every HTML sink.
  t = await open(
    `<style>
      :root { color-scheme: dark } iframe { display: none !important }
      @layer x { iframe { visibility: hidden !important; opacity: 0 !important; width: 1px !important } }
      html > iframe { position: static !important; transform: scale(0.5) !important; filter: invert(1) !important }
    </style>` +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self';` +
      ` require-trusted-types-for 'script'">`
  );
  try {
    await t.page.evaluate(() => {
      window.__violations = [];
      document.addEventListener('securitypolicyviolation', e => window.__violations.push(e.violatedDirective));
    });
    // The page's iframe is hidden too: the grid in it is not drawn, as in Chrome.
    const { covered, missed } = await compare(['g', 'ig'], ['f', 'c'], 3);
    assert.ok(covered > 5000, `Chrome's overlay covers ${covered} pixels`);
    assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
    // The overlay's iframe has the page's CSP: a redraw there (a resize) must not violate it either.
    await showOurs(['g'], []);
    await drawn(1);
    await t.page.evaluate(() => {
      const el = document.querySelector('[data-devtools-anywhere="overlay-drawing"]')?.shadowRoot?.firstElementChild;
      const doc = el instanceof HTMLIFrameElement ? el.contentDocument : null;
      doc?.addEventListener('securitypolicyviolation', e =>
        window.__violations.push(`overlay: ${e.violatedDirective}`)
      );
    });
    await t.page.setViewport({ width: 880, height: 600, deviceScaleFactor: 1 });
    await frames();
    await frames();
    await t.page.setViewport({ width: 900, height: 600, deviceScaleFactor: 1 });
    await showOurs([], []);
    assert.deepEqual(await t.page.evaluate(() => window.__violations), []);
  } finally {
    await t.page.close();
    t = main;
  }
});

test('the iframe goes when nothing is drawn, and comes back when the page takes it out', async () => {
  const frame = () =>
    t.page.evaluate(() => document.querySelectorAll('[data-devtools-anywhere="overlay-drawing"]').length);
  await showOurs(['g'], []);
  await drawn(1);
  assert.equal(await frame(), 1);
  // The page empties its root, as some apps do on navigation.
  await t.page.evaluate(() => document.querySelector('[data-devtools-anywhere="overlay-drawing"]')?.remove());
  await frames();
  await drawn(1);
  assert.equal(await frame(), 1);
  // Moved: a new document, which the package goes into again.
  await t.page.evaluate(() => {
    const el = document.querySelector('[data-devtools-anywhere="overlay-drawing"]')?.shadowRoot?.firstElementChild;
    if (el) document.body.append(el);
  });
  await frames();
  await frames();
  assert.equal(
    await t.page.evaluate(() => {
      const el = document.querySelector('[data-devtools-anywhere="overlay-drawing"]')?.shadowRoot?.firstElementChild;
      return el instanceof HTMLIFrameElement && !!el.contentWindow && 'dispatch' in el.contentWindow;
    }),
    true
  );
  await showOurs([], []);
  await frames();
  assert.equal(await frame(), 0);
  assert.deepEqual(await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls()), []);
});

test('a draw that fails while the page has no root is tried again once the root is back', async () => {
  // A hinge has no element of the page: it is drawn while the page has no root, and fails.
  await t.ours.send('Overlay.setShowHinge', { hingeConfig: { rect: { x: 10, y: 10, width: 20, height: 100 } } });
  await drawn(1);
  await t.page.evaluate(() => {
    window.__root = document.documentElement;
    document.documentElement.remove();
  });
  await frames();
  await frames();
  await t.page.evaluate(() => document.append(window.__root));
  // Tried again a while after the failure (drawing.ts's RETRY_AFTER), not never.
  await t.page.waitForFunction(
    () => document.querySelector('[data-devtools-anywhere="overlay-device"]')?.shadowRoot?.firstElementChild
  );
  await t.ours.send('Overlay.setShowHinge', {});
  await drawn(0);
});

test('a failed load of inspector-overlay.js is tried again while an overlay is shown', async () => {
  const main = t;
  t = await open();
  try {
    // The first request fails: Chrome does not keep a dynamic import's failed fetch, so the
    // next try (drawing.ts's RETRY_AFTER) fetches the file again.
    let failed = 0;
    await t.page.setRequestInterception(true);
    t.page.on('request', request => {
      if (request.url().endsWith('/inspector-overlay.js') && !failed++) void request.respond({ status: 404 });
      else void request.continue();
    });
    await showOurs(['g'], []);
    await drawn(1);
    assert.equal(failed > 1, true);
  } finally {
    await t.page.close();
    t = main;
  }
});

test("the labels' platform is the browser's, not an emulated user agent's", async () => {
  // Chrome picks the overlay's platform when it is built (inspector_overlay_agent.cc, setPlatform),
  // whatever Emulation.setUserAgentOverride gives the page's navigator.
  const real = await t.page.evaluate(() => navigator.platform);
  const expected = /^Mac|iPhone|iPad/.test(real) ? 'mac' : real.startsWith('Win') ? 'windows' : 'linux';
  const other = expected === 'windows' ? 'MacIntel' : 'Win32';
  await t.ours.send('Emulation.setUserAgentOverride', { userAgent: 'test', platform: other });
  try {
    assert.equal(await t.page.evaluate(() => navigator.platform), other);
    await showOurs(['g'], []);
    await drawn(1);
    const classes = await t.page.evaluate(() => {
      const el = document.querySelector('[data-devtools-anywhere="overlay-drawing"]')?.shadowRoot?.firstElementChild;
      return el instanceof HTMLIFrameElement ? [...(el.contentDocument?.body.classList ?? [])] : [];
    });
    assert.deepEqual(
      classes.filter(c => c.startsWith('platform-')),
      [`platform-${expected}`]
    );
  } finally {
    await t.ours.send('Emulation.setUserAgentOverride', { userAgent: '' });
    await showOurs([], []);
    await drawn(0);
  }
});

test('hovering from a grid to another element and back keeps the drawing iframe', async () => {
  const [grid, plain] = await nodeIds(t.ours, ['g', 'f']);
  const config = { gridHighlightConfig: GRID, contentColor: red(0.2) };
  const iframe = () =>
    t.page.evaluate(() => {
      const el = document.querySelector('[data-devtools-anywhere="overlay-highlight-drawing"]')?.shadowRoot
        ?.firstElementChild as (HTMLIFrameElement & { __mark?: number }) | null | undefined;
      if (el && !el.__mark) el.__mark = Math.random();
      return el?.__mark ?? 0;
    });
  await t.ours.send('Overlay.highlightNode', { nodeId: grid ?? 0, highlightConfig: config });
  await drawn(1);
  const first = await iframe();
  assert.ok(first);
  // Chrome's overlay page stays the same; ours is not rebuilt either.
  await t.ours.send('Overlay.highlightNode', { nodeId: plain ?? 0, highlightConfig: config });
  await drawn(1);
  assert.equal(await iframe(), first);
  await t.ours.send('Overlay.highlightNode', { nodeId: grid ?? 0, highlightConfig: config });
  await drawn(1);
  assert.equal(await iframe(), first);
  // Hidden: the iframe goes.
  await t.ours.send('Overlay.hideHighlight');
  await frames();
  assert.equal(await iframe(), 0);
});

test('a hover drawing the page takes out is drawn again at once, not at the next scroll', async () => {
  const [grid] = await nodeIds(t.ours, ['g']);
  await t.ours.send('Overlay.highlightNode', {
    nodeId: grid ?? 0,
    highlightConfig: { gridHighlightConfig: GRID, contentColor: red(0.2) },
  });
  await drawn(1);
  const installed = () =>
    t.page.evaluate(() => {
      const el = document.querySelector('[data-devtools-anywhere="overlay-highlight-drawing"]')?.shadowRoot
        ?.firstElementChild;
      return el instanceof HTMLIFrameElement && !!el.contentWindow && 'dispatch' in el.contentWindow;
    });
  assert.equal(await installed(), true);
  await t.page.evaluate(() => document.querySelector('[data-devtools-anywhere="overlay-highlight-drawing"]')?.remove());
  // Put back by the top layer's observer, as a new document: the package goes in again and draws,
  // with no scroll or resize.
  for (const start = Date.now(); !(await installed()) && Date.now() - start < WAIT_LIMIT;) await frames();
  assert.equal(await installed(), true);
  await t.ours.send('Overlay.hideHighlight');
  await frames();
});

test("the overlays' frame loops and window listeners go past the page's wrappers", async () => {
  // As zone.js does: the page wraps the functions after the agent took the browser's.
  await t.page.evaluate(() => {
    window.__violations = [];
    const seen = window.__violations;
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = function (cb) {
      seen.push('requestAnimationFrame');
      return raf.call(this, cb);
    };
    const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, ...rest: never[]) {
      if (this === window || this === document || this === window.visualViewport) seen.push(`addEventListener ${type}`);
      return Reflect.apply(add, this, [type, ...rest]);
    } as typeof add;
    window.__restore = () => {
      window.requestAnimationFrame = raf;
      EventTarget.prototype.addEventListener = add;
    };
  });
  try {
    const [grid, iso] = await nodeIds(t.ours, ['g', 'c']);
    await t.ours.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [{ nodeId: grid ?? 0, gridHighlightConfig: GRID }],
    });
    await t.ours.send('Overlay.setShowIsolatedElements', {
      isolatedElementHighlightConfigs: [{ nodeId: iso ?? 0, isolationModeHighlightConfig: { maskColor: red(0.2) } }],
    });
    await t.ours.send('Overlay.highlightNode', { nodeId: grid ?? 0, highlightConfig: { contentColor: red(0.2) } });
    await t.ours.send('Overlay.setShowViewportSizeOnResize', { show: true });
    await t.ours.send('Overlay.setShowWindowControlsOverlay', {
      windowControlsOverlayConfig: { showCSS: false, selectedPlatform: 'Linux', themeColor: '#000' },
    });
    await t.ours.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: { contentColor: red(0.2) } });
    await t.ours.send('Overlay.setShowFPSCounter', { show: true });
    await t.ours.send('Overlay.setShowScrollBottleneckRects', { show: true });
    await t.ours.send('Overlay.setShowLayoutShiftRegions', { result: true });
    // A layout shift for its region to fade.
    await t.page.evaluate(() => document.getElementById('c')?.style.setProperty('top', '390px'));
    await t.page.mouse.move(100, 100);
    await frames();
    await frames();
    // The page's own wrappers are called by the test's frames() only.
    assert.deepEqual(
      (await t.page.evaluate(() => window.__violations)).filter(call => call !== 'requestAnimationFrame'),
      []
    );
    const rafs = await t.page.evaluate(() => window.__violations.length);
    await frames();
    assert.equal(await t.page.evaluate(() => window.__violations.length), rafs + 2);
  } finally {
    await t.ours.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} });
    await t.ours.send('Overlay.setShowFPSCounter', { show: false });
    await t.ours.send('Overlay.setShowScrollBottleneckRects', { show: false });
    await t.ours.send('Overlay.setShowLayoutShiftRegions', { result: false });
    await t.page.evaluate(() => document.getElementById('c')?.style.setProperty('top', '380px'));
    await t.ours.send('Overlay.setShowWindowControlsOverlay', {});
    await t.ours.send('Overlay.setShowViewportSizeOnResize', { show: false });
    await t.ours.send('Overlay.hideHighlight');
    await t.ours.send('Overlay.setShowIsolatedElements', { isolatedElementHighlightConfigs: [] });
    await showOurs([], []);
    await t.page.evaluate(() => window.__restore());
  }
});
