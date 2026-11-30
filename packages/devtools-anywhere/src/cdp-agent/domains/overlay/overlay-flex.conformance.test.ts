// The flex overlay's data against what Blink gives Chrome's overlay (Overlay.getHighlightObjectForTest):
// the items Blink lays out (display: contents children's, anonymous text, ::before and ::after),
// and their baselines. The lines, axes and gaps of the common cases, and
// the pixels, are in overlay-drawing.conformance.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

let env: Env | undefined;
let t: TestPage;

const PAGE = `<style>
  body { margin: 0; font: 16px/20px sans-serif }
  .x { display: flex; width: 300px; margin: 5px; border: 1px solid }
  .x > b, .x > span > b { display: block }
  #pseudo::before { content: 'before'; margin-left: 4px } #pseudo::after { content: 'aft'; flex: 1 }
  #pseudo2::before { content: ''; width: 20px; height: 10px; align-self: center }
  #pseudo3::after { content: 'z'; width: 30px; order: -1 }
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
<div id=webkit style="display:-webkit-box;width:200px"><b>1</b><b>2</b></div>
<div id=items class=x style="height:60px"><b id=basis style="flex:1 1 50px">1</b><b id=width
  style="width:70px;padding:5px;border:2px solid">2</b><b id=border style="box-sizing:border-box;flex:0 0 80px;padding:6px">3</b><b
  id=content>c</b><b id=percent style="flex:1">p</b><b id=em style="width:calc(10px + 2em)">e</b><div id=both class=x
  style="flex:0 0 60px">n</div></div>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 900, height: 1000, deviceScaleFactor: 1 });
    await t.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), PAGE);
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
const FLEX: Protocol.Overlay.FlexContainerHighlightConfig = { containerBorder: { color: red, pattern: 'dashed' } };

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
  for (let i = 0; i < 100; i++) {
    await frames();
    const [call] = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    if (call?.[0] === name) return call[1] as Record<string, unknown>;
  }
  throw new Error(`the overlay did not call ${name}`);
}

/** Ours: what the persistent overlay draws for a flex container. */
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
    flex = await drawn('drawFlexContainerHighlight');
    await t.ours.send('Overlay.setShowFlexOverlays', { flexNodeHighlightConfigs: [] });
  }
  return { flex };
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
