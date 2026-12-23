// The flex overlay's data against what Blink gives Chrome's overlay (Overlay.getHighlightObjectForTest):
// the items Blink lays out (display: contents children's, anonymous text, ::before and ::after),
// their baselines, and a flex item's base size. The lines, axes and gaps of the common cases, and
// the pixels, are in overlay-drawing.conformance.test.ts.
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
  body { margin: 0; font: 16px/20px sans-serif }
  .x { display: flex; width: 300px; margin: 5px; border: 1px solid }
  .x > b, .x > span > b { display: block }
  #pseudo::before { content: 'before'; margin-left: 4px } #pseudo::after { content: 'aft'; flex: 1 }
  #pseudo2::before { content: ''; width: 20px; height: 10px; align-self: center }
  #pseudo3::after { content: 'z'; width: 30px; order: -1 }
  #col::before { content: ''; width: 20px; height: 10px; align-self: flex-start }
  #col::after { content: ''; width: 30px; height: 10px; align-self: flex-end }
  .c { flex-direction: column; align-items: baseline; height: 90px } .c > b { margin: 2px 7px 4px 3px; padding: 1px 2px 3px 5px; border: 1px solid }
</style>
<div id=base class=x style="align-items:baseline"><b style="font-size:30px;padding-top:7px">A</b><b
  style="margin-top:9px">b</b><b style="width:30px;height:30px"></b><b style="font:30px/normal serif">C</b><b
  style="line-height:normal;font-size:13px">E</b><b><span style="font-size:10px">s</span></b></div>
<div id=normal class=x><b>a</b><b style="padding:3px;border-top:5px solid">b</b><b style="font-size:24px">c</b></div>
<div id=last class=x style="align-items:last baseline"><b>1</b><b style="font-size:30px">2</b></div>
<div id=column class=x style="align-items:baseline;flex-direction:column"><b style="font-size:30px">A</b><b>b</b></div>
<div id=vertical class=x style="writing-mode:vertical-rl;height:100px;width:auto;align-items:baseline"><b>A</b><b
  style="font-size:30px;margin-right:4px">B</b><b style="width:30px"></b></div>
<div id=wrap class=x style="align-items:baseline;flex-wrap:wrap;width:60px"><b style="width:50px">a</b><b
  style="width:50px;font-size:24px">b</b></div>
<div id=controls class=x style="align-items:baseline"><img style="width:20px;height:20px"><b
  style="padding:3px"><input></b><b><img style="width:10px;height:10px">z</b></div>
<div id=contents class=x><b>a</b><span style="display:contents"><b>c1</b><b>c2</b></span><b>d</b></div>
<div id=text class=x>hello <b>x</b> world</div>
<div id=text2 class=x style="width:100px;align-items:center;height:80px;line-height:30px">some longer text wrapping <b>x</b></div>
<div id=pseudo class=x style="justify-content:space-between"><b>m</b><b>n</b></div>
<div id=pseudo2 class=x style="height:40px;justify-content:center;gap:3px"><b>m</b></div>
<div id=pseudo3 class=x style="flex-direction:row-reverse"><b>m</b></div>
<div id=cross class=x style="flex-wrap:wrap;width:100px;row-gap:0"><b style="width:60px;height:20px;margin-bottom:-15px">1</b><b
  style="width:60px;height:20px;margin-top:-15px">2</b></div>
<div id=order class=x style="flex-wrap:wrap;width:100px"><b style="order:2;width:60px">a</b><b style="width:60px">b</b><b style="width:30px">c</b></div>
<div id=reverse class=x style="flex-direction:row-reverse;flex-wrap:wrap;width:100px"><b style="width:60px">a</b><b style="width:30px">b</b><b style="width:20px">c</b></div>
<button id=button style="display:flex;width:200px"><b>1</b><b>2</b></button>
<img id=img style="display:flex;width:20px;height:20px"><input id=input style="display:flex"><textarea id=textarea style="display:flex"></textarea><video id=video style="display:flex;width:20px;height:20px"></video><canvas id=canvas style="display:flex;width:20px;height:20px"></canvas>
<div id=nowrap class=x><b>1</b><b style="position:relative;left:-40px">2</b><b style="transform:translateX(-120%)">3</b></div>
<div id=moved class=x style="align-items:baseline;flex-wrap:wrap;width:200px"><b>1</b><b style="translate:calc(50% + 4px) 20px">2</b><b style="transform:translate3d(-30px,0,0)">3</b><b style="rotate:z 20deg">4</b></div>
<div id=host class=x></div>
<fieldset id=fieldset style="display:flex;width:200px"><b>1</b><b>2</b></fieldset>
<style>#scroll::-webkit-scrollbar { width: 15px; height: 15px; background: #eee }</style>
<div id=scroll class=x style="overflow:scroll;height:50px"><b style="height:100px;width:400px;flex:none">1</b></div>
<div id=webkit style="display:-webkit-box;width:200px"><b>1</b><b>2</b></div>
<div id=items class=x style="height:60px"><b id=basis style="flex:1 1 50px">1</b><b id=width
  style="width:70px;padding:5px;border:2px solid">2</b><b id=border style="box-sizing:border-box;flex:0 0 80px;padding:6px">3</b><b
  id=content>c</b><b id=percent style="flex:1">p</b><b id=em style="width:calc(10px + 2em)">e</b><div id=gridItem style="display:grid;grid-template-columns:20px 20px;gap:4px;flex:0 0 60px;border:2px solid"><i>a</i><i>b</i></div><div id=both class=x
  style="flex:0 0 60px">n</div></div>
<div class=x style="zoom:2;height:50px"><b id=zbasis style="flex:0 0 30px">a</b><b id=zwidth style="width:20px;padding:2px">b</b></div>
<div id=gaps class=x style="flex-wrap:wrap;column-gap:10%;row-gap:calc(5px + 2%);height:100px"><b style="width:100px">a</b><b style="width:100px">b</b><b style="width:100px">c</b></div>
<div id=gaps2 class=x style="flex-wrap:wrap;column-gap:2em;row-gap:12%"><b style="width:100px">a</b><b style="width:100px">b</b><b style="width:100px">c</b></div>
<div id=zoomed class=x style="zoom:1.5;gap:4px 6px;align-items:baseline;flex-wrap:wrap;width:100px"><b>a</b><b style="font-size:30px;padding-top:3px">b</b><b style="width:60px">c</b></div>
<div id=col class=x style="flex-direction:column;height:80px"><b>m</b></div>
<div id=colrtl class=x style="flex-direction:column;height:80px;direction:rtl"><b>m</b></div>
<div id=colb class="x c"><b>m</b><b style="font-size:30px">n</b></div>
<div id=colbr class="x c" style="direction:rtl"><b>m</b></div>
<div id=colbw class="x c" style="flex-wrap:wrap-reverse"><b>m</b></div>
<div id=colv class="x c" style="writing-mode:vertical-rl;width:200px;height:auto"><b>m</b></div>
<div id=colvr class="x c" style="writing-mode:vertical-lr;direction:rtl;width:200px;height:auto"><b>m</b></div>
<svg id=svg style="display:flex;width:50px;height:20px"><rect width=10 height=10 /></svg><progress id=progress style="display:flex"></progress><audio id=audio controls style="display:flex"></audio><meter id=meter style="display:flex"></meter>
<details id=details open style="display:flex"><summary>s</summary><b>x</b></details>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 900, height: 1300, deviceScaleFactor: 1 });
    await t.page.evaluate(html => {
      document.body.insertAdjacentHTML('beforeend', html);
      // A web component: its shadow tree's children, and a slot's assigned ones, are the items.
      const host = document.getElementById('host');
      host?.insertAdjacentHTML('beforeend', '<b id=slotted>s</b>');
      const root = host?.attachShadow({ mode: 'open' });
      if (root) root.innerHTML = '<b style="display:block">a</b><slot></slot><b style="display:block">z</b>';
    }, PAGE);
    await t.chrome.send('DOM.enable');
    await t.chrome.send('Overlay.enable');
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

/** A node's id on a side, found by its id attribute. */
async function nodeId(side: Side, id: string): Promise<number> {
  const { root } = await side.send('DOM.getDocument', { depth: -1 });
  const find = (n: Protocol.DOM.Node): Protocol.DOM.Node | undefined => {
    const attributes = n.attributes ?? [];
    for (let i = 0; i < attributes.length; i += 2) if (attributes[i] === 'id' && attributes[i + 1] === id) return n;
    return (n.children ?? []).map(find).find(Boolean);
  };
  const node = find(root);
  assert.ok(node, `#${id}`);
  return node.nodeId;
}

const red = { r: 255, g: 0, b: 0, a: 1 };
// With the cross alignment drawn: the baselines are worked out only for it, the one part of
// Chrome's overlay that reads them; without it ours are 0, which draws the same.
const FLEX: Protocol.Overlay.FlexContainerHighlightConfig = {
  containerBorder: { color: red, pattern: 'dashed' },
  crossAlignment: { color: red },
};

/** Chrome's highlight data for a node: its flexInfo and flexItemInfo. */
async function chromeData(id: string) {
  const { highlight } = await t.chrome.send('Overlay.getHighlightObjectForTest', {
    nodeId: await nodeId(t.chrome, id),
  });
  return {
    flex: Reflect.get(highlight, 'flexInfo')?.[0] as Record<string, unknown> | undefined,
    item: Reflect.get(highlight, 'flexItemInfo')?.[0] as Record<string, unknown> | undefined,
  };
}

/** Waits for the next frames. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

/** The call our overlay's drawing layer made last, once it made one named `name`. */
async function drawn(name: string): Promise<Record<string, unknown>> {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
    await frames();
    const [call] = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    if (call?.[0] === name) return call[1] as Record<string, unknown>;
  }
  throw new Error(`the overlay did not call ${name}`);
}

/** Ours: what the persistent overlay draws for a flex container, the highlight for a flex item. */
async function ourData(id: string) {
  const node = await nodeId(t.ours, id);
  const { display } = await t.page.evaluate(
    id => ({ display: getComputedStyle(document.getElementById(id) as Element).display }),
    id
  );
  let flex: Record<string, unknown> | undefined;
  if (display.endsWith('flex')) {
    await t.ours.send('Overlay.setShowFlexOverlays', {
      flexNodeHighlightConfigs: [{ nodeId: node, flexContainerHighlightConfig: FLEX }],
    });
    // None drawn for an element that is no flex container to Chrome.
    for (let i = 0; i < 30 && !flex; i++) {
      await frames();
      const [call] = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
      if (call?.[0] === 'drawFlexContainerHighlight') flex = call[1] as Record<string, unknown>;
    }
    await t.ours.send('Overlay.setShowFlexOverlays', { flexNodeHighlightConfigs: [] });
  }
  await t.ours.send('Overlay.highlightNode', {
    nodeId: node,
    highlightConfig: { flexItemHighlightConfig: { baseSizeBorder: { color: red } } },
  });
  // The highlight's flexItemInfo: none for an element that is no flex item to Chrome.
  let item: Record<string, unknown> | undefined;
  for (let i = 0, done = false; i < 30 && !done; i++) {
    await frames();
    const [call] = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    done = call?.[0] === 'drawHighlight';
    if (done) item = (Reflect.get(Object(call?.[1]), 'flexItemInfo') as Record<string, unknown>[] | undefined)?.[0];
  }
  await t.ours.send('Overlay.hideHighlight');
  await frames();
  return { flex, item };
}

/** A path's numbers rounded to `step`, so that a measured box may be off by less. */
const round = (value: unknown, step: number): unknown =>
  Array.isArray(value)
    ? value.map(v => round(v, step))
    : typeof value === 'number'
      ? Math.round(value / step) * step
      : value;

type Line = { itemBorder: unknown; baseline: number }[];
const lines = (info: Record<string, unknown> | undefined, step: number) =>
  (Reflect.get(info ?? {}, 'lines') as Line[] | undefined)?.map(line =>
    line.map(item => ({ itemBorder: round(item.itemBorder, step), baseline: item.baseline }))
  );

for (const [id, what, step] of [
  ['base', 'baseline alignment: text, padding, margins, no content, another font, a nested span', 0.1],
  ['normal', "each item's own first baseline when not aligned by it", 0.1],
  ['last', 'last baseline, from the block-end edge', 0.1],
  ['column', 'no baselines in a column', 0.1],
  ['vertical', 'central baselines in vertical writing, from the block-start edge', 0.1],
  ['wrap', 'baselines by line', 0.1],
  ['controls', 'an image, a form control and an image before text', 0.1],
  ['contents', "a display: contents child's children", 0.1],
  ['text', 'runs of text as anonymous items, stretched', 1],
  ['text2', 'an anonymous item of several lines, centered', 1],
  ['pseudo', '::before and ::after, spaced between', 1],
  ['pseudo2', 'an empty ::before, centered on both axes', 1],
  ['pseudo3', 'an ::after ordered first, reversed', 1],
  ['cross', "lines whose items' cross margins overlap", 0.1],
  ['button', 'a button', 0.1],
  ['order', 'items moved by order, over lines', 0.1],
  ['reverse', 'a reversed row over lines', 0.1],
  ['nowrap', 'one line, whatever relative offsets and transforms do', 0.1],
  // A transformed item is placed from whole-pixel offsets: within half a pixel.
  ['moved', 'baselines and lines of moved items: percentages, 3D, rotations', 0.5],
  ['host', "a shadow tree's children and a slot's assigned ones", 0.1],
  ['zoomed', 'baselines under zoom', 0.1],
  // Pseudo-elements are placed from their used sizes, to a pixel (as #pseudo and the like).
  ['col', '::before and ::after aligned to either side of a column', 1],
  ['colrtl', '::before aligned to the start of a right-to-left column', 1],
  ['colb', "a column's baselines: the left border edge's", 0.1],
  ['colbr', "a column's baselines right to left: from the right", 0.1],
  ['colbw', "a column's baselines over wrap-reverse lines: from the right", 0.1],
  // The boxes of vertical text items round across a 0.5px step; the baselines are compared exactly.
  ['colv', "a vertical column's baselines: the border box's middle", 1],
  ['colvr', "a vertical column's baselines right to left: still from the top", 1],
] as const) {
  test(`the flex data is Blink's: ${what} (#${id})`, async () => {
    const chrome = await chromeData(id);
    const ours = await ourData(id);
    assert.ok(chrome.flex && ours.flex, id);
    assert.deepEqual(round(ours.flex['containerBorder'], 0.1), round(chrome.flex['containerBorder'], 0.1));
    assert.deepEqual(lines(ours.flex, step), lines(chrome.flex, step));
  });
}

test('-webkit-box is no flex container, as in Chrome', async () => {
  assert.equal((await chromeData('webkit')).flex, undefined);
  assert.equal((await ourData('webkit')).flex, undefined);
});

test("the gaps are Blink's: a percentage's number, 0 for calc() with one, unzoomed", async () => {
  for (const id of ['gaps', 'gaps2', 'zoomed']) {
    const chrome = await chromeData(id);
    const ours = await ourData(id);
    assert.ok(chrome.flex, id);
    assert.deepEqual(
      [ours.flex?.['mainGap'], ours.flex?.['crossGap']],
      [chrome.flex?.['mainGap'], chrome.flex?.['crossGap']],
      id
    );
  }
});

for (const id of [
  'img',
  'input',
  'textarea',
  'video',
  'canvas',
  'fieldset',
  'scroll',
  'svg',
  'progress',
  'audio',
  'meter',
  'details',
])
  test(`a flex container is one as in Chrome (#${id})`, async () => {
    const chrome = await chromeData(id);
    const ours = await ourData(id);
    assert.equal(!!ours.flex, !!chrome.flex, 'whether it is one');
    if (!chrome.flex || !ours.flex) return;
    assert.deepEqual(round(ours.flex['containerBorder'], 0.1), round(chrome.flex['containerBorder'], 0.1));
    // Their items are in a user agent shadow tree, out of the page's reach (limitations).
    if (id === 'meter' || id === 'details') return;
    assert.deepEqual(lines(ours.flex, 0.1), lines(chrome.flex, 0.1));
  });

test("a flex item's base size is Blink's: given by the styles, or {} when its content gives it", async () => {
  for (const id of ['basis', 'width', 'border', 'content', 'percent', 'em', 'both', 'slotted', 'zbasis', 'zwidth']) {
    const chrome = await chromeData(id);
    const ours = await ourData(id);
    const pick = (item: Record<string, unknown> | undefined) => {
      const { flexItemHighlightConfig, ...rest } = item ?? {};
      void flexItemHighlightConfig;
      return rest;
    };
    assert.deepEqual(pick(ours.item), pick(chrome.item), id);
  }
  assert.equal((await ourData('items')).item, undefined);
});

const purple = (a: number) => ({ r: 127, g: 32, b: 210, a });
const none = { r: 0, g: 0, b: 0, a: 0 };
/** What DevTools sends for a hovered node (OverlayModel's `all` mode), less the boxes' colors and grid labels. */
const HOVER: Protocol.Overlay.HighlightConfig = {
  contentColor: none,
  paddingColor: none,
  borderColor: none,
  marginColor: none,
  gridHighlightConfig: {
    gridBorderColor: purple(1),
    rowLineColor: purple(1),
    columnLineColor: purple(1),
    rowGapColor: purple(0.3),
    columnGapColor: purple(0.3),
  },
  flexContainerHighlightConfig: {
    containerBorder: { color: purple(1), pattern: 'dashed' },
    itemSeparator: { color: purple(1), pattern: 'dotted' },
    lineSeparator: { color: purple(1), pattern: 'dashed' },
    mainDistributedSpace: { hatchColor: purple(0.8), fillColor: purple(0.3) },
    crossDistributedSpace: { hatchColor: purple(0.8), fillColor: purple(0.3) },
    rowGapSpace: { hatchColor: purple(0.8), fillColor: purple(0.3) },
    columnGapSpace: { hatchColor: purple(0.8), fillColor: purple(0.3) },
    crossAlignment: { color: purple(1) },
  },
  flexItemHighlightConfig: {
    baseSizeBox: { hatchColor: purple(0.8) },
    baseSizeBorder: { color: purple(1), pattern: 'dotted' },
    flexibilityArrow: { color: purple(1) },
  },
};

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

test("highlightNode draws a flex container's and a flex item's parts as Chrome does", async () => {
  for (const id of ['pseudo', 'reverse', 'base', 'text2', 'basis', 'width', 'both', 'gridItem']) {
    await t.chrome.send('Overlay.highlightNode', { nodeId: await nodeId(t.chrome, id), highlightConfig: HOVER });
    await frames();
    const chrome = await shot();
    await t.chrome.send('Overlay.hideHighlight');
    await t.ours.send('Overlay.highlightNode', { nodeId: await nodeId(t.ours, id), highlightConfig: HOVER });
    await drawn('drawHighlight');
    const ours = await shot();
    await t.ours.send('Overlay.hideHighlight');
    await frames();
    const blank = await shot();
    const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
    const covered = mismatches(chrome, blank, all);
    const missed = mismatches(chrome, ours, all, 48);
    assert.ok(covered > 100, `${id}: Chrome's highlight covers ${covered} pixels`);
    assert.ok(missed < covered / 20, `${id}: ${missed} of the ${covered} pixels differ`);
  }
  // Gone with the highlight; none for an element that is neither.
  const layers = () =>
    t.page.evaluate(() => document.querySelectorAll('[data-devtools-anywhere="overlay-highlight-drawing"]').length);
  assert.equal(await layers(), 0);
  await t.ours.send('Overlay.highlightNode', { nodeId: await nodeId(t.ours, 'webkit'), highlightConfig: HOVER });
  const webkit = await drawn('drawHighlight');
  assert.equal(webkit['flexInfo'], undefined);
  assert.equal(webkit['flexItemInfo'], undefined);
  await t.ours.send('Overlay.hideHighlight');
});

test("a scroller's flex container box leaves out its classic scrollbars, as in Chrome", async () => {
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
              `<div id=s${i} style="display:flex;overflow:scroll;width:200px;height:60px;margin:8px;border:3px solid;padding:4px;${extra}"><b style="flex:none;width:300px;height:100px">x</b><b style="flex:none;width:20px">y</b></div>`
          )
          .join('') +
          // Scrolling items: a content box's computed width leaves out the scrollbar.
          '<div id=s3 style="display:flex;width:300px"><b style="width:100px;height:40px;padding:3px;border:2px solid;overflow:scroll">x</b><b style="box-sizing:border-box;width:100px;height:40px;padding:3px;overflow:scroll">y</b></div>'
      )
    );
    await page.chrome.send('DOM.enable');
    await page.chrome.send('Overlay.enable');
    await page.ours.send('Overlay.enable');
    for (const id of ['s0', 's1', 's2', 's3']) {
      const { root: chromeRoot } = await page.chrome.send('DOM.getDocument', { depth: -1 });
      const { root: ourRoot } = await page.ours.send('DOM.getDocument', { depth: -1 });
      const find = (n: Protocol.DOM.Node): number | undefined => {
        const a = n.attributes ?? [];
        for (let i = 0; i < a.length; i += 2) if (a[i] === 'id' && a[i + 1] === id) return n.nodeId;
        for (const c of n.children ?? []) {
          const f = find(c);
          if (f) return f;
        }
        return undefined;
      };
      const { highlight } = await page.chrome.send('Overlay.getHighlightObjectForTest', {
        nodeId: find(chromeRoot) ?? 0,
      });
      const chrome = Reflect.get(highlight, 'flexInfo')?.[0] as Record<string, unknown>;
      await page.ours.send('Overlay.setShowFlexOverlays', {
        flexNodeHighlightConfigs: [{ nodeId: find(ourRoot) ?? 0, flexContainerHighlightConfig: FLEX }],
      });
      let ours: Record<string, unknown> | undefined;
      for (const start = Date.now(); !ours && Date.now() - start < WAIT_LIMIT;) {
        await page.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const [call] = await page.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
        if (call?.[0] === 'drawFlexContainerHighlight') ours = call[1] as Record<string, unknown>;
      }
      assert.deepEqual(round(ours?.['containerBorder'], 0.1), round(chrome['containerBorder'], 0.1), id);
      assert.deepEqual(lines(ours, 0.1), lines(chrome, 0.1), `${id} lines`);
      await page.ours.send('Overlay.setShowFlexOverlays', { flexNodeHighlightConfigs: [] });
    }
  } finally {
    await shown.close();
  }
});
