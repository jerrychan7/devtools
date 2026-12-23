// The grid overlay against Chrome's: the data Blink gives Chrome's overlay
// (Overlay.getGridHighlightObjectsForTest), labels and areas included, for grids of every kind;
// the labels' pixels; and the grid in highlightNode's highlight. Its drawing, shared with flex, is
// tested in overlay-drawing.conformance.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

const STYLE = `<style>body { margin: 0 } .g { display: grid; position: absolute; border: 3px solid #ccc; padding: 5px }
  #em { grid-template-columns: 2em calc(10px + 5%) 1fr } #vv { --w: 40px; grid-template-columns: var(--w) 30px }</style>`;

/**
 * Explicit tracks with gaps (fr, minmax(), repeat(), auto, named lines), implicit ones before and
 * after, areas, alignment, right to left, the vertical writing modes, a scrolled container,
 * percentage and calc() gaps, subgrids, auto-fill and auto-fit, sizes in em or var(), rotated and
 * zoomed grids, uneven borders and padding, subgrids with their own margin, border and padding,
 * `justify-content: right`, auto-fill up to a min-width or a max-height (under border-box sizing too), an area's name as a line.
 */
const PAGE = `<div id=basic class=g style="left:10px;top:10px;width:400px;grid-template-columns:100px 1fr 120px;grid-template-rows:60px 80px;gap:10px 20px"><i>a</i><i>b</i><i>c</i><i>d</i></div>
<div id=fns class=g style="left:450px;top:10px;width:400px;grid-template-columns:repeat(2,50px) minmax(30px,1fr) auto;grid-template-rows:[top a] 20px [mid] repeat(2, [r] 30px) [end];gap:4px"><i>a</i></div>
<div id=implicit class=g style="left:10px;top:200px;width:300px;grid-template-columns:50px 50px;grid-auto-columns:40px;grid-auto-rows:25px"><i>a</i><i style="grid-column:4;grid-row:3">b</i><i style="grid-column:-5">c</i></div>
<div id=areas class=g style="left:350px;top:200px;width:300px;grid-template-areas:'head head' 'side main';grid-template-columns:[full-start] 80px [x y] 1fr [full-end];grid-template-rows:30px 40px;gap:6px"><i style="grid-area:head">h</i></div>
<div id=center class=g style="left:10px;top:330px;width:300px;height:120px;grid-template-columns:50px 50px;grid-template-rows:30px 30px;justify-content:center;align-content:space-between;column-gap:10px"></div>
<div id=between class=g style="left:350px;top:330px;width:300px;grid-template-columns:50px 50px 50px;justify-content:space-between"></div>
<div id=rtl dir=rtl class=g style="left:10px;top:480px;width:300px;grid-template-columns:50px 80px;grid-template-rows:20px;gap:5px"></div>
<div id=vrl class=g style="left:350px;top:480px;writing-mode:vertical-rl;height:200px;width:100px;grid-template-columns:40px 50px;grid-template-rows:20px 30px;gap:4px 8px"></div>
<div id=vlr class=g style="left:500px;top:480px;writing-mode:vertical-lr;height:200px;width:100px;grid-template-columns:40px 50px;grid-template-rows:20px 30px;gap:4px 8px"></div>
<div id=slr class=g style="left:650px;top:480px;writing-mode:sideways-lr;height:200px;width:100px;grid-template-columns:40px 50px;grid-template-rows:20px 30px;gap:4px 8px"></div>
<div id=scroll class=g style="left:700px;top:200px;width:150px;overflow:auto;grid-template-columns:repeat(4,80px);grid-template-rows:30px"></div>
<div id=pct class=g style="left:700px;top:300px;width:200px;height:100px;grid-template-columns:50px 50px;grid-template-rows:20px 20px;gap:10% calc(5% + 3px)"></div>
<div id=parent class=g style="left:10px;top:720px;width:400px;grid-template-columns:50px 60px 70px 80px;grid-template-rows:30px 30px;gap:5px"><div id=sub style="display:grid;grid-column:2/5;grid-row:1/3;grid-template-columns:subgrid;grid-template-rows:subgrid"><i>x</i></div></div>
<div id=edge class=g style="left:0;top:0;width:100px;grid-template-columns:50px 50px;grid-template-rows:20px"></div>
<div id=af class=g style="left:10px;top:850px;width:300px;grid-template-columns:[s] repeat(auto-fill,[a] 70px [b]) [e] 20px;grid-template-rows:2em"></div>
<div id=empty-parent><div id=empty class=g style="left:450px;top:720px;width:100px;height:50px"></div></div>
<div style="position:absolute;top:900px;width:1000px;height:900px"><div id=rtlc dir=rtl class=g style="left:10px;top:10px;width:300px;height:100px;padding:2px 11px 4px 7px;border-width:1px 6px 2px 4px;grid-template-columns:[a] 50px [b c] 80px [d];grid-template-rows:20px 30px;justify-content:center;align-content:end;gap:5px 9px;grid-template-areas:'x y' 'z z'"></div>
<div id=vrlp class=g style="left:350px;top:10px;writing-mode:vertical-rl;height:200px;width:100px;padding:1px 2px 13px 17px;border-width:1px 4px 6px 9px;grid-template-columns:40px 50px;grid-template-rows:[r] 20px 30px;gap:4px 8px;justify-content:space-around;grid-template-areas:'p q'"></div>
<div id=vlrp class=g style="left:500px;top:10px;writing-mode:vertical-lr;direction:rtl;height:200px;width:100px;padding:1px 2px 13px 17px;border-width:1px 4px 6px 9px;grid-template-columns:40px 50px;grid-template-rows:20px 30px;gap:4px 8px"></div>
<div id=lead class=g style="left:650px;top:10px;width:300px;grid-template-columns:[a] 40px [b] 40px [a];grid-template-rows:20px"><i style="grid-column:a -3">1</i><i style="grid-row:span 2 / 1">2</i></div>
<div id=fit class=g style="left:10px;top:250px;width:300px;grid-template-columns:repeat(auto-fit,minmax(60px,1fr));gap:5px"><i>1</i></div>
<div id=em class=g style="left:350px;top:250px;width:300px;font-size:20px"></div>
<div id=vv class=g style="left:700px;top:250px;width:100px"></div>
<div id=rowpct class=g style="left:10px;top:330px;width:300px;grid-template-rows:20px 20px;row-gap:10%"><i>a</i></div>
<div id=afrows class=g style="left:350px;top:330px;width:300px;max-height:100px;grid-template-rows:repeat(auto-fill,30px);gap:6px"></div>
<div id=rot class=g style="left:700px;top:330px;width:150px;transform:rotate(20deg) scale(1.2);grid-template-columns:40px [m] 60px;grid-template-rows:20px 20px;gap:4px;grid-template-areas:'k k' 'l m'"></div>
<div id=zm class=g style="left:10px;top:480px;width:200px;zoom:1.5;grid-template-columns:40px 60px;grid-template-rows:20px;gap:4px"></div>
<div id=parent2 class=g style="left:350px;top:480px;width:400px;grid-template-columns:50px 60px 70px 80px;grid-template-rows:30px 30px;gap:5px 9px;justify-content:space-between"><div id=sub2 style="display:grid;grid-column:2/4;grid-row:1/3;grid-template-columns:subgrid [x] [] [y];grid-template-rows:subgrid;column-gap:2px"><i>x</i></div></div>
<div id=scrollc class=g style="left:10px;top:620px;width:150px;height:60px;overflow:scroll;grid-template-columns:repeat(4,80px);grid-template-rows:30px;justify-content:end;align-content:center"></div><div id=p3 class=g style="left:10px;top:720px;width:400px;grid-template-columns:50px 60px 70px 80px;grid-template-rows:30px 30px 30px;gap:6px"><div id=s3 style="display:grid;grid-column:1/4;grid-row:1/4;grid-template-columns:subgrid;grid-template-rows:subgrid;padding:4px 7px;border:2px solid;margin:3px"><i>x</i><div id=s4 style="display:grid;grid-column:2/4;grid-row:2/3;grid-template-columns:subgrid;grid-template-rows:subgrid"></div></div></div>
<div id=jr class=g style="left:800px;top:720px;width:150px;grid-template-columns:50px;justify-content:right"></div>
<div id=jrr dir=rtl class=g style="left:800px;top:750px;width:150px;grid-template-columns:50px;justify-content:right"></div>
<div id=mw class=g style="display:inline-grid;left:800px;top:780px;min-width:150px;grid-template-columns:repeat(auto-fill,50px)"></div>
<div id=bare class=g style="left:450px;top:800px;width:300px;grid-template-columns:[a] 50px 50px;grid-template-areas:'. a'"><i style="grid-column:span 3 / a">x</i></div>
<div id=mwb class=g style="display:inline-grid;left:800px;top:820px;box-sizing:border-box;min-width:160px;padding:0 10px;border:0;grid-template-columns:repeat(auto-fill,50px)"></div>
<div id=mxb class=g style="left:800px;top:860px;box-sizing:border-box;max-height:160px;padding:10px 0;border:0;width:100px;grid-template-rows:repeat(auto-fill,50px)"></div>
<div id=lead2 class=g style="left:450px;top:720px;width:300px;grid-template-columns:40px 40px;gap:4px"><i style="grid-column:span 3 / 2">a</i><i style="grid-column:x -2">b</i></div>
</div>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 1000, height: 1800, deviceScaleFactor: 1 });
    await t.page.evaluate(
      (style, html) => {
        document.head.insertAdjacentHTML('beforeend', style);
        document.body.insertAdjacentHTML('beforeend', html);
        const scrolled = document.getElementById('scroll');
        if (scrolled) scrolled.scrollLeft = 30;
      },
      STYLE,
      PAGE
    );
    for (const side of [t.chrome, t.ours]) {
      await side.send('DOM.enable');
      await side.send('Overlay.enable');
    }
  },
  () => env?.close()
);

const red = (a = 1) => ({ r: 255, g: 0, b: 0, a });
/** What DevTools sends for a grid with every label and the areas on (OverlayPersistentHighlighter). */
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
  areaBorderColor: red(),
  showGridExtensionLines: true,
  showPositiveLineNumbers: true,
  showNegativeLineNumbers: true,
  showAreaNames: true,
  showLineNames: true,
  showTrackSizes: true,
};

/** A node's id on a side, by its id attribute. */
async function nodeId(side: Side, id: string): Promise<number> {
  const { root } = await side.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` });
  return nodeId;
}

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

/** Line names sorted: Blink lists the names of a line in its hash maps' order (roadmap). */
const sorted = (value: unknown, key = ''): unknown =>
  Array.isArray(value)
    ? (key.endsWith('LineNameOffsets')
        ? [...value].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
        : value
      ).map(v => sorted(v))
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sorted(v, k)]))
      : value;

/**
 * Where two values differ, numbers within a quarter of a pixel (Blink's are LayoutUnits, of 1/64
 * px), or null for nowhere.
 */
function differ(a: unknown, b: unknown, at = ''): string | null {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 0.25 ? null : `${at}: ${a} ≠ ${b}`;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${at}: ${a.length} items ≠ ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = differ(a[i], b[i], `${at}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      const d = differ(Reflect.get(a, key), Reflect.get(b, key), `${at}.${key}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : `${at}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`;
}

/** The data but the config, which Chrome's test method gives as its own. */
const data = (info: unknown) => {
  const { gridHighlightConfig: _, ...rest } = Object(info) as Record<string, unknown>;
  return sorted(rest);
};

test('the grid data is what Blink gives Chrome, labels and areas included', async () => {
  const ids: string[] = await t.page.evaluate(() =>
    [...document.querySelectorAll('[id]')].filter(el => getComputedStyle(el).display.endsWith('grid')).map(el => el.id)
  );
  assert.ok(ids.length >= 30);
  for (const id of ids) {
    const { highlights } = await t.chrome.send('Overlay.getGridHighlightObjectsForTest', {
      nodeIds: [await nodeId(t.chrome, id)],
    });
    const chrome: unknown = Reflect.get(highlights, 'gridHighlights')?.[0];
    await t.ours.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [{ nodeId: await nodeId(t.ours, id), gridHighlightConfig: GRID }],
    });
    const [call] = await drawn(1);
    await t.ours.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
    assert.equal(differ(data(call?.[1]), data(chrome), id), null);
  }
});

test('the config goes to the overlay as Blink gives it back: transparent colors left out, the cell border for lines', async () => {
  const id = await nodeId(t.ours, 'basic');
  await t.ours.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: [
      {
        nodeId: id,
        gridHighlightConfig: {
          cellBorderColor: red(0.5),
          cellBorderDash: true,
          gridBorderColor: { r: 0, g: 0, b: 0, a: 0 },
        },
      },
    ],
  });
  const [call] = await drawn(1);
  assert.deepEqual(call?.[1]['gridHighlightConfig'], {
    gridBorderDash: false,
    rowLineDash: true,
    columnLineDash: true,
    showGridExtensionLines: false,
    showPositiveLineNumbers: false,
    showNegativeLineNumbers: false,
    showAreaNames: false,
    showLineNames: false,
    rowLineColor: 'rgba(255, 0, 0, 0.5)',
    columnLineColor: 'rgba(255, 0, 0, 0.5)',
  });
  // Without the labels asked for, none of their data.
  assert.deepEqual(
    Object.keys(call?.[1] ?? {}).filter(key => /Line|TrackSizes|areaNames/.test(key)),
    []
  );
  await t.ours.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
});

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

test("the labels and areas look like Chrome's", async () => {
  const ids = ['basic', 'areas', 'rtl', 'vrl', 'rtlc'];
  // Line numbers, not names: Blink lists the names of a line in its hash maps' order (roadmap).
  const config = { ...GRID, showLineNames: false };
  const show = async (side: Side, on: boolean) => {
    // From one document: each DOM.getDocument gives new ids.
    const { root } = await side.send('DOM.getDocument', { depth: -1 });
    const configs = [];
    for (const id of on ? ids : []) {
      const { nodeId } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` });
      configs.push({ nodeId, gridHighlightConfig: config });
    }
    await side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: configs });
  };
  await show(t.chrome, true);
  await frames();
  const chrome = await shot();
  await show(t.chrome, false);
  await show(t.ours, true);
  await drawn(ids.length);
  const ours = await shot();
  await show(t.ours, false);
  await frames();
  const none = await shot();
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  const covered = mismatches(chrome, none, all);
  const missed = mismatches(chrome, ours, all, 48);
  assert.ok(covered > 20000, `Chrome's overlay covers ${covered} pixels`);
  assert.ok(missed < covered / 50, `${missed} of the ${covered} pixels differ`);
});

test("highlightNode draws a grid container's grid as Chrome does, over the boxes, and only for a grid", async () => {
  const none = { r: 0, g: 0, b: 0, a: 0 };
  const config = (side: Side, id: string, legacy: false | Protocol.DOM.RGBA = false) =>
    nodeId(side, id).then(nodeId => ({
      nodeId,
      highlightConfig: {
        contentColor: { r: 0, g: 0, b: 255, a: 0.3 },
        paddingColor: none,
        borderColor: none,
        marginColor: none,
        ...(legacy ? { cssGridColor: legacy } : { gridHighlightConfig: GRID }),
      },
    }));
  for (const [id, legacy] of [
    ['basic', false],
    ['areas', red()],
    // Without an alpha: opaque, as in Chrome.
    ['center', { r: 0, g: 0, b: 0 }],
  ] as const) {
    await t.chrome.send('Overlay.highlightNode', await config(t.chrome, id, legacy));
    await frames();
    const chrome = await shot();
    await t.chrome.send('Overlay.hideHighlight');
    await t.ours.send('Overlay.highlightNode', await config(t.ours, id, legacy));
    await drawn(1);
    const ours = await shot();
    await t.ours.send('Overlay.hideHighlight');
    await frames();
    const blank = await shot();
    const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
    const covered = mismatches(chrome, blank, all);
    const missed = mismatches(chrome, ours, all, 48);
    assert.ok(covered > 5000, `${id}: Chrome's highlight covers ${covered} pixels`);
    assert.ok(missed < covered / 50, `${id}: ${missed} of the ${covered} pixels differ`);
  }
  // Hidden with the highlight; none for an element that is no grid.
  assert.equal(
    await t.page.evaluate(
      () => document.querySelectorAll('[data-devtools-anywhere="overlay-highlight-drawing"]').length
    ),
    0
  );
  await t.ours.send('Overlay.highlightNode', await config(t.ours, 'empty-parent'));
  const [[name, data] = ['', {}]] = await drawn(1);
  assert.equal(name, 'drawHighlight');
  assert.equal(data['gridInfo'], undefined);
  await t.ours.send('Overlay.hideHighlight');
});

/** Our grid data for an element, or undefined when we draw none. */
async function ourGrid(id: string): Promise<unknown> {
  await t.ours.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: [{ nodeId: await nodeId(t.ours, id), gridHighlightConfig: GRID }],
  });
  let call: [string, Record<string, unknown>] | undefined;
  for (let i = 0; i < 30 && !call; i++) {
    await frames();
    [call] = (await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls())) as [
      string,
      Record<string, unknown>,
    ][];
  }
  await t.ours.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
  await frames();
  return call?.[1];
}

const chromeGrid = async (id: string): Promise<unknown> =>
  Reflect.get(
    (await t.chrome.send('Overlay.getGridHighlightObjectsForTest', { nodeIds: [await nodeId(t.chrome, id)] }))
      .highlights,
    'gridHighlights'
  )?.[0];

test("subgrids in scrolled, zoomed, transformed parents, or through display: contents, and authored sizes are Blink's", async () => {
  await t.page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>#cached { grid-template-columns: 2em 10px } .vt { grid-template-columns: 1fr 1fr }</style>
<div style="position:absolute;top:1850px;left:0;width:1000px;height:600px">
<div id=zp class=g style="left:10px;top:10px;width:300px;zoom:1.5;transform:rotate(10deg);grid-template-columns:50px 60px 70px;grid-template-rows:30px;gap:5px"><div id=zs style="display:grid;grid-column:2/4;grid-template-columns:subgrid;margin-left:3px"><i>x</i></div></div>
<div id=scp class=g style="left:10px;top:150px;width:150px;overflow:auto;grid-template-columns:repeat(4,80px);grid-template-rows:30px;gap:4px"><div id=scs style="display:grid;grid-column:2/4;grid-template-columns:subgrid"></div></div>
<div id=cp class=g style="left:300px;top:150px;width:300px;grid-template-columns:50px 60px 70px;grid-template-rows:30px;gap:5px"><div style="display:contents"><div id=cs style="display:grid;grid-column:2/4;grid-template-columns:subgrid"></div></div></div>
<div id=vt class="g vt" style="left:10px;top:250px;width:200px;--c:40px 30px;grid-template:auto / var(--c)"></div>
<div id=cached class=g style="left:300px;top:250px;width:200px;font-size:16px"></div>
<div id=sh style="position:absolute;left:10px;top:350px"><div id=ss style="display:grid;grid-column:2/4;grid-template-columns:subgrid"></div></div>
</div>`
    );
    const scrolled = document.getElementById('scp');
    if (scrolled) scrolled.scrollLeft = 25;
  });
  // A slotted subgrid: its parent grid is in the shadow tree, past the slot.
  await t.page.evaluate(() => {
    const root = document.getElementById('sh')?.attachShadow({ mode: 'open' });
    if (root)
      root.innerHTML =
        '<div style="display:grid;width:300px;grid-template-columns:50px 60px 70px;grid-template-rows:30px;column-gap:7px"><slot></slot></div>';
  });
  for (const id of ['zs', 'scs', 'cs', 'vt', 'cached', 'ss']) {
    const chrome = await chromeGrid(id);
    assert.ok(chrome, id);
    assert.equal(differ(data(await ourGrid(id)), data(chrome), id), null);
  }
  // A rule edited to a value of the same computed size: the authored one read again.
  await t.page.evaluate(() => {
    const sheet = [...document.styleSheets].find(s => s.ownerNode?.textContent?.includes('#cached'));
    const rule = sheet?.cssRules[0] as CSSStyleRule | undefined;
    rule?.style.setProperty('grid-template-columns', '32px 10px');
  });
  await ourGrid('cached');
  // The authored value is read again a second after it was (KEEP_MS, grid-layout.ts), which nothing tells.
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(differ(data(await ourGrid('cached')), data(await chromeGrid('cached')), 'cached, edited'), null);
});

test('an element Blink lays out otherwise is no grid container, as in Chrome', async () => {
  const tags = ['img', 'input', 'textarea', 'video', 'canvas', 'iframe', 'progress', 'select', 'svg', 'fieldset'];
  await t.page.evaluate(tags => {
    for (const tag of tags) {
      const el =
        tag === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', 'svg') : document.createElement(tag);
      el.id = `no-${tag}`;
      el.setAttribute('style', 'display:grid;width:30px;height:20px;grid-template-columns:10px 10px');
      document.body.append(el);
    }
  }, tags);
  for (const tag of tags.slice(0, -1)) {
    assert.equal(await chromeGrid(`no-${tag}`), undefined, `Chrome: ${tag}`);
    assert.equal(await ourGrid(`no-${tag}`), undefined, tag);
  }
  // A fieldset is one to the persistent overlay (its anonymous content box's grid), not to a highlight.
  const fieldset = await chromeGrid('no-fieldset');
  assert.ok(fieldset, 'Chrome: fieldset');
  assert.equal(differ(data(await ourGrid('no-fieldset')), data(fieldset), 'fieldset'), null);
});

test("a scroller's grid leaves out its classic scrollbars as in Chrome, on the left too", async () => {
  // A browser of its own that shows scrollbars (the tests' default hides them).
  const shown = await launch([], { ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    const page = await openPage(shown, [], undefined, { testBundle: true });
    await page.page.setViewport({ width: 900, height: 700, deviceScaleFactor: 1 });
    await page.page.evaluate(() =>
      document.body.insertAdjacentHTML(
        'beforeend',
        ['', 'direction:rtl', 'scrollbar-gutter:stable both-edges;overflow:auto']
          .map(
            (extra, i) =>
              `<div id=s${i} style="display:grid;overflow:scroll;width:200px;height:90px;margin:8px;border:3px solid;padding:4px;grid-template-columns:repeat(3,50px);grid-template-rows:20px 20px;gap:5px;justify-content:end;align-content:center;${extra}"></div>`
          )
          .join('')
      )
    );
    for (const side of [page.chrome, page.ours]) {
      await side.send('DOM.enable');
      await side.send('Overlay.enable');
    }
    await page.page.bringToFront();
    await page.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    for (const id of ['s0', 's1', 's2']) {
      const ids = await Promise.all(
        [page.chrome, page.ours].map(async side => {
          const { root } = await side.send('DOM.getDocument', { depth: -1 });
          return (await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` })).nodeId;
        })
      );
      const { highlights } = await page.chrome.send('Overlay.getGridHighlightObjectsForTest', {
        nodeIds: [ids[0] ?? 0],
      });
      const chrome: unknown = Reflect.get(highlights, 'gridHighlights')?.[0];
      await page.ours.send('Overlay.setShowGridOverlays', {
        gridNodeHighlightConfigs: [{ nodeId: ids[1] ?? 0, gridHighlightConfig: GRID }],
      });
      let ours: unknown;
      for (const start = Date.now(); !ours && Date.now() - start < WAIT_LIMIT;) {
        await page.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        ours = (await page.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls()))[0]?.[1];
      }
      await page.ours.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
      assert.equal(differ(data(ours), data(chrome), id), null);
    }
  } finally {
    await shown.close();
  }
});
