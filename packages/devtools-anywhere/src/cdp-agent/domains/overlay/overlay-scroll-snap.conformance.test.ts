// The scroll snap overlay (Overlay.setShowScrollSnapOverlays) against Chrome's, by its pixels in
// opaque colors: Chrome has no test method giving this overlay's data. Which containers are drawn,
// the snapport (percentages of scroll-padding against the scrollport), which elements are a
// container's snap areas (the containing block chain's nearest scroll container, shadow trees
// included, nothing not rendered), the scroll-margin ring and the alignment points.
//
// Chrome is launched showing its scrollbars (Puppeteer hides them by default), which the snapport
// leaves out, unlike the empty gutters scrollbar-gutter keeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, newMismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { frames as framesOf } from '../../../../test-support/waits.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

const STYLE = `<style>body { margin: 0 }
  .c { position: absolute; overflow: scroll; scroll-snap-type: both mandatory; border: 5px solid #ccc; padding: 10px;
    width: 200px; height: 150px }
  .hide { display: none !important }
  i { display: block; width: 40px; height: 30px; margin: 20px; scroll-margin: 6px 3px 9px 12px; background: #eee }</style>`;

/**
 * Snap containers: one with scroll-padding in px and %, areas aligned every way (one not rendered,
 * one far below, a non-snapping scroller's and a snapping scroller's areas inside); one right to
 * left snapping along x; a rotated one with a rotated area and a fixed one; one whose areas are in
 * its shadow tree (one slotted), with absolute and fixed areas that belong to other containers; a
 * vertical one snapping along its block axis, with calc() in scroll-padding, and one along x; one
 * with no areas; one that does not scroll; one that does not snap; a flex container also shown as
 * flex.
 */
const PAGE = `<div id=s1 class=c style="left:20px;top:20px;scroll-padding:10px 20%">
  <i style="scroll-snap-align:start"></i><i style="scroll-snap-align:center;margin-left:80px"></i>
  <i style="scroll-snap-align:end;margin-left:140px"></i><i style="scroll-snap-align:start end;margin-left:60px"></i>
  <i style="scroll-snap-align:center;display:none"></i><i style="scroll-snap-align:start;margin-top:300px"></i>
  <div style="overflow:auto;height:60px;width:150px"><i style="scroll-snap-align:start"></i></div>
  <div id=s1n style="overflow:auto;scroll-snap-type:y mandatory;height:60px;width:150px"><i style="scroll-snap-align:end"></i></div>
</div>
<div id=s2 class=c style="left:320px;top:20px;direction:rtl;scroll-snap-type:x mandatory">
  <i style="scroll-snap-align:start"></i><i style="scroll-snap-align:end"></i><i style="scroll-snap-align:center end;width:400px"></i>
</div>
<div id=s3 class=c style="left:620px;top:40px;transform:rotate(10deg);scroll-snap-type:y proximity;scroll-padding:5%">
  <i style="scroll-snap-align:start;transform:rotate(30deg)"></i><i style="scroll-snap-align:center"></i>
  <i style="scroll-snap-align:end;position:fixed;left:120px;top:20px;margin:0"></i>
</div>
<div style="position:absolute;left:20px;top:320px;width:250px;height:200px">
  <div id=s4 class=c style="position:static"><div id=host><i style="scroll-snap-align:end;width:60px"></i></div>
    <i style="scroll-snap-align:start;position:absolute;left:150px;top:150px"></i>
    <i style="scroll-snap-align:start;position:fixed;left:860px;top:660px;margin:0"></i>
    <div style="position:relative"><i style="scroll-snap-align:end;position:absolute;left:100px;top:0"></i></div>
  </div>
</div>
<div id=s5 class=c style="left:320px;top:320px;writing-mode:vertical-rl;scroll-snap-type:block mandatory;scroll-padding:calc(5px + 10%)">
  <i style="scroll-snap-align:start end"></i><i style="scroll-snap-align:end center"></i>
</div>
<div id=s6 class=c style="left:20px;top:540px;height:100px;writing-mode:vertical-rl;scroll-snap-type:x mandatory">
  <i style="scroll-snap-align:start end"></i><i style="scroll-snap-align:center"></i>
</div>
<div id=empty class=c style="left:620px;top:320px;width:100px;height:60px"><i style="scroll-snap-align:none"></i></div>
<div id=visible class=c style="left:620px;top:420px;width:100px;height:60px;overflow:visible"><i style="scroll-snap-align:start"></i></div>
<div id=none class=c style="left:620px;top:520px;width:100px;height:60px;scroll-snap-type:none"><i style="scroll-snap-align:start"></i></div>
<div id=flex class=c style="left:320px;top:560px;width:200px;height:80px;display:flex;gap:10px"><i style="scroll-snap-align:center"></i><i></i></div>`;

setUpAndTearDown(
  async () => {
    env = await launch([], { ignoreDefaultArgs: ['--hide-scrollbars'] });
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 900, height: 700, deviceScaleFactor: 1 });
    await t.page.evaluate(
      (style, html) => {
        document.head.insertAdjacentHTML('beforeend', style);
        document.body.insertAdjacentHTML('beforeend', html);
        const root = document.getElementById('host')?.attachShadow({ mode: 'open' });
        if (root)
          root.innerHTML = `<i style="display:block;width:40px;height:30px;scroll-snap-align:center;scroll-margin:4px"></i><slot></slot>`;
      },
      STYLE,
      PAGE
    );
    for (const side of [t.chrome, t.ours]) {
      await side.send('DOM.enable');
      // As DevTools does: the CSS domain watches the CSSOM, whose changes the overlay is told of.
      await side.send('CSS.enable');
      await side.send('Overlay.enable');
    }
  },
  () => env?.close()
);

const red = { r: 255, g: 0, b: 0, a: 1 };
const green = { r: 0, g: 160, b: 0, a: 1 };
const blue = { r: 0, g: 0, b: 255, a: 1 };
const magenta = { r: 255, g: 0, b: 255, a: 1 };
/** As the frontend sends it (OverlayPersistentHighlighter), in opaque colors. */
const CONFIG: Protocol.Overlay.ScrollSnapContainerHighlightConfig = {
  snapportBorder: { color: magenta },
  snapAreaBorder: { color: blue, pattern: 'dashed' },
  scrollMarginColor: green,
  scrollPaddingColor: red,
};

/** Nodes' ids on a side, by selectors, from one document: each DOM.getDocument gives new ids. */
async function nodeIds(side: Side, selectors: string[]): Promise<number[]> {
  const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
  const ids = [];
  for (const selector of selectors)
    ids.push((await side.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId);
  return ids;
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

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/** Each side's screenshot with `show` on, then the page with nothing shown. */
async function compare(show: (side: Side, on: boolean) => Promise<void>, count: number) {
  await show(t.chrome, true);
  await frames();
  const chrome = await shot();
  await show(t.chrome, false);
  await show(t.ours, true);
  await drawn(count);
  const ours = await shot();
  await show(t.ours, false);
  await frames();
  const blank = await shot();
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  return { covered: mismatches(chrome, blank, all), missed: mismatches(chrome, ours, all, 48) };
}

const persistent =
  (selectors: string[], config = CONFIG) =>
  async (side: Side, on: boolean) => {
    const configs = (await nodeIds(side, on ? selectors : [])).map(nodeId => ({
      nodeId,
      scrollSnapContainerHighlightConfig: config,
    }));
    await side.send('Overlay.setShowScrollSnapOverlays', { scrollSnapHighlightConfigs: configs });
  };

const DRAWN = ['#s1', '#s1n', '#s2', '#s3', '#s4', '#s5', '#s6', '#flex'];

test("the scroll snap overlay looks like Chrome's: snapport, scroll-padding, snap areas, alignment points", async () => {
  const { covered, missed } = await compare(persistent(DRAWN), DRAWN.length);
  assert.ok(covered > 20000, `Chrome's overlay covers ${covered} pixels`);
  assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
});

test('the same containers are drawn as in Chrome: a scroll container that snaps and has snap areas', async () => {
  const differ = [];
  for (const selector of [...DRAWN, '#empty', '#visible', '#none', '#host', 'body']) {
    await persistent([selector])(t.chrome, true);
    await frames();
    const chrome = await shot();
    await persistent([])(t.chrome, false);
    await frames();
    const blank = await shot();
    const covered = mismatches(chrome, blank, { x: 0, y: 0, width: blank.width, height: blank.height });
    assert.equal((await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls())).length, 0);
    await persistent([selector])(t.ours, true);
    // Drawn once inspector-overlay.js is loaded: waited for where Chrome draws, a few frames where it does not.
    const shown = covered > 0 ? (await drawn(1)).length : (await frames(), await frames(), await frames(), 0);
    if (!covered)
      assert.equal(
        (await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls())).length,
        0,
        selector
      );
    await persistent([])(t.ours, false);
    if (covered > 0 !== DRAWN.includes(selector) || shown > 0 !== covered > 0)
      differ.push(`${selector}: Chrome ${covered > 0}, ours ${shown > 0}`);
  }
  assert.deepEqual(differ, []);
});

test('each container on its own looks like Chrome', async () => {
  for (const selector of DRAWN) {
    const { covered, missed } = await compare(persistent([selector]), 1);
    assert.ok(covered > 500, `${selector}: Chrome's overlay covers ${covered} pixels`);
    // The rotated container's edges and dashes differ by antialiasing (a fraction of a pixel along each).
    const share = selector === '#s3' ? 25 : 100;
    assert.ok(missed < covered / share, `${selector}: ${missed} of the ${covered} pixels differ`);
  }
});

test('the overlay follows scrolling: areas scrolled out of the snapport are still drawn', async () => {
  for (const side of [t.chrome, t.ours])
    await side.send('Runtime.evaluate', { expression: 'document.getElementById("s1").scrollTop = 200' });
  await frames();
  const { covered, missed } = await compare(persistent(['#s1']), 1);
  for (const side of [t.chrome, t.ours])
    await side.send('Runtime.evaluate', { expression: 'document.getElementById("s1").scrollTop = 0' });
  assert.ok(covered > 500, `Chrome's overlay covers ${covered} pixels`);
  assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
});

/** {@link CONFIG} without one of its parts. */
const without = (part: keyof typeof CONFIG) =>
  Object.fromEntries(Object.entries(CONFIG).filter(([key]) => key !== part));

test("a config's missing or transparent parts draw what Chrome's do", async () => {
  const configs: Protocol.Overlay.ScrollSnapContainerHighlightConfig[] = [
    // Chrome's drawing stops at the first part it is not given: after the padding without an area border,
    // before the snapport and the points without a snapport border.
    without('snapAreaBorder'),
    without('snapportBorder'),
    { ...CONFIG, snapportBorder: { color: magenta, pattern: 'dashed' } },
    // Blink leaves out a line style in transparent black (its alpha in 8 bits), not one in a transparent color.
    { ...CONFIG, snapAreaBorder: { color: { r: 0, g: 0, b: 255, a: 0 } } },
    { ...CONFIG, snapAreaBorder: { color: { r: 0, g: 0, b: 0, a: 0.001 } } },
    { ...CONFIG, snapportBorder: { color: { r: 0, g: 0, b: 0, a: 0 } } },
    { snapportBorder: { color: magenta }, snapAreaBorder: { color: blue } },
  ];
  for (const [i, config] of configs.entries()) {
    const { covered, missed } = await compare(persistent(['#s1'], config), 1);
    assert.ok(covered > 300, `config ${i}: Chrome's overlay covers ${covered} pixels`);
    assert.ok(missed < covered / 100, `config ${i}: ${missed} of the ${covered} pixels differ`);
  }
});

test("Chrome's order: scroll snap overlays drawn over flex ones, whose pixels they clear", async () => {
  const show = async (side: Side, on: boolean) => {
    const [id] = await nodeIds(side, ['#flex']);
    await side.send('Overlay.setShowFlexOverlays', {
      flexNodeHighlightConfigs: on
        ? [
            {
              nodeId: id ?? 0,
              flexContainerHighlightConfig: { containerBorder: { color: blue }, itemSeparator: { color: red } },
            },
          ]
        : [],
    });
    await persistent(['#flex'])(side, on);
  };
  const { covered, missed } = await compare(show, 2);
  assert.ok(covered > 500, `Chrome's overlay covers ${covered} pixels`);
  assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
});

test("the root's overlay: the viewport less scroll-padding, every area the viewport scrolls", async () => {
  const set = (on: boolean) =>
    t.page.evaluate(on => {
      const html = document.documentElement;
      html.style.scrollSnapType = on ? 'y mandatory' : '';
      html.style.scrollPadding = on ? '30px 10%' : '';
      html.style.border = on ? '7px solid #ccc' : '';
      for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', on);
      if (on)
        document.body.insertAdjacentHTML(
          'beforeend',
          `<div id=root-areas><i style="scroll-snap-align:center;margin-left:100px"></i>
            <i style="scroll-snap-align:end;position:fixed;left:600px;top:100px;margin:0"></i>
            <div style="overflow:auto;height:60px;width:150px"><i style="scroll-snap-align:start"></i></div></div>`
        );
      else document.getElementById('root-areas')?.remove();
    }, on);
  await set(true);
  try {
    const { covered, missed } = await compare(persistent(['html']), 1);
    assert.ok(covered > 3000, `Chrome's overlay covers ${covered} pixels`);
    assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
  } finally {
    await set(false);
  }
});

test('the snapport leaves out the scrollbars there are, not the gutters scrollbar-gutter keeps', async () => {
  const set = (on: boolean) =>
    t.page.evaluate(on => {
      for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', on);
      if (on)
        document.body.insertAdjacentHTML(
          'beforeend',
          `<div id=bars><style>#bars .c::-webkit-scrollbar { width: 12px; height: 12px; background: #ddd }</style>
            <div id=g1 class=c style="left:20px;top:20px"><i style="scroll-snap-align:start"></i></div>
            <div id=g2 class=c style="left:320px;top:20px;direction:rtl"><i style="scroll-snap-align:start"></i></div>
            <div id=g3 class=c style="left:620px;top:20px;overflow:auto;scrollbar-gutter:stable"><i style="scroll-snap-align:start"></i></div>
            <div id=g4 class=c style="left:20px;top:300px;overflow:auto;scrollbar-gutter:stable both-edges"><i style="scroll-snap-align:start"></i></div>
            <div id=g5 class=c style="left:320px;top:300px;overflow:auto;scrollbar-gutter:stable both-edges;direction:rtl"><i style="scroll-snap-align:start;height:300px"></i></div>
            <div id=g6 style="position:absolute;left:620px;top:300px;width:200px;height:150px;border:5px solid #ccc;overflow:scroll;scroll-snap-type:both mandatory;scroll-padding:10%"><i style="scroll-snap-align:end"></i></div></div>`
        );
      else document.getElementById('bars')?.remove();
    }, on);
  await set(true);
  try {
    for (const selector of ['#g1', '#g2', '#g3', '#g4', '#g5', '#g6']) {
      const { covered, missed } = await compare(persistent([selector]), 1);
      assert.ok(covered > 500, `${selector}: Chrome's overlay covers ${covered} pixels`);
      assert.ok(missed < covered / 100, `${selector}: ${missed} of the ${covered} pixels differ`);
    }
  } finally {
    await set(false);
  }
});

const LARGE = '<i style="scroll-snap-align:start;width:400px;height:400px;margin:0"></i>';

/** Each container, with `style` added to {@link STYLE}'s and `areas` (a large one), against Chrome's on its own. */
async function eachLikeChrome(styles: string[], areas = LARGE) {
  const set = (style: string | null) =>
    t.page.evaluate(
      (style, areas) => {
        for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', style !== null);
        document.getElementById('one')?.remove();
        if (style !== null)
          document.body.insertAdjacentHTML(
            'beforeend',
            `<div id=one class=c style="left:20px;top:20px;scroll-padding:10%;${style}">${areas}</div>`
          );
      },
      style,
      areas
    );
  for (const style of styles) {
    await set(style);
    try {
      const { covered, missed } = await compare(persistent(['#one']), 1);
      assert.ok(covered > 500, `${style}: Chrome's overlay covers ${covered} pixels`);
      assert.ok(missed < covered / 100, `${style}: ${missed} of the ${covered} pixels differ`);
    } finally {
      await set(null);
    }
  }
}

test('vertical writing: the scrollbars and both-edge gutters left out as in Chrome', () =>
  eachLikeChrome([
    'writing-mode:vertical-rl',
    'writing-mode:vertical-lr',
    'writing-mode:vertical-rl;direction:rtl',
    'writing-mode:vertical-rl;overflow:auto;scrollbar-gutter:stable both-edges',
    'writing-mode:vertical-lr;overflow:auto;scrollbar-gutter:stable both-edges',
    'writing-mode:vertical-rl;overflow:auto;scrollbar-gutter:stable',
  ]));

// The client box's size is rounded: the fraction of a pixel it falls short of the padding box by is no scrollbar.
test('a container of fractional size: no fraction of a pixel taken for scrollbars', () =>
  eachLikeChrome([
    'scrollbar-width:none;left:20.3px;top:20.6px;width:200.4px;height:150.7px',
    'scrollbar-width:none;left:20.5px;top:20.5px;width:200.6px;height:150.3px;border-width:2.4px',
    'overflow:auto;left:20.3px;top:20.6px;width:200.4px;height:150.7px',
    'left:20.3px;top:20.6px;width:200.4px;height:150.7px',
    'overflow:auto;scrollbar-gutter:stable both-edges;left:20.7px;top:20.2px;width:200.6px;height:150.2px',
  ]));

test("the root's overlay with the viewport's scrollbars: the snapport and the padding box inside them", async () => {
  const set = (html: string, body: string) =>
    t.page.evaluate(
      (html, body) => {
        document.documentElement.style.cssText = html;
        document.body.style.cssText = body;
        for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', !!html);
        document.getElementById('root-areas')?.remove();
        if (html)
          document.body.insertAdjacentHTML(
            'beforeend',
            `<div id=root-areas><i style="scroll-snap-align:start;margin:100px"></i><div style="height:2000px"></div></div>`
          );
      },
      html,
      body
    );
  const snap = 'scroll-snap-type:y mandatory;scroll-padding:10%';
  // A scrollbar down; down and across, the root with a border; none, the body's hidden overflow
  // being the viewport's.
  for (const [html, body] of [
    [snap, ''],
    [`${snap};border:7px solid #ccc`, 'width:2000px'],
    [snap, 'overflow:hidden'],
    // The root zoomed: its scroll-padding and the areas' scroll-margin at its zoom.
    [`${snap};zoom:1.5;scroll-padding:40px 10% 10px 30px`, ''],
  ] as const) {
    await set(html, body);
    try {
      const { covered, missed } = await compare(persistent(['html']), 1);
      assert.ok(covered > 3000, `${html} / ${body}: Chrome's overlay covers ${covered} pixels`);
      assert.ok(missed < covered / 100, `${html} / ${body}: ${missed} of the ${covered} pixels differ`);
    } finally {
      await set('', '');
    }
  }
});

// An area's box in the container is rounded out to LayoutUnits (1/64 px), not to whole pixels
// (PhysicalRect::EnclosingRect): an area at a fraction of a pixel keeps it, scrolled or not, left to
// right or right to left.
test('areas at fractions of a pixel keep the fraction, as in Chrome', async () => {
  const styles = [
    'direction:rtl;left:20.7px;width:200.6px',
    'direction:rtl;left:20px;width:200.3px',
    'direction:rtl;scrollbar-width:none;left:20.5px;width:200.5px',
    'left:20.3px;width:200.4px;padding-left:10.4px',
  ];
  await eachLikeChrome(styles);
  // Scrolled to areas smaller than the snapport, both edges in sight.
  await eachLikeChrome(
    styles,
    '<i style="scroll-snap-align:start;width:100px;height:100px;margin:0;margin-inline-start:20.4px;scroll-margin:5px"></i>' +
      '<b style="display:block;width:400px;height:10px"></b>'
  );
});

const MARGINED =
  '<i style="scroll-snap-align:start;width:100px;height:100px;margin:0;scroll-margin:5px 8px 11px 14px"></i>' +
  '<b style="display:block;width:400px;height:300px"></b>';

test('CSS zoom: scroll-padding, scroll-margin and the scrollbars at the zoomed size, as in Chrome', async () => {
  await eachLikeChrome(
    [
      'zoom:2;scroll-padding:7px 10%;width:150px;height:100px',
      'zoom:1.37;scroll-padding:7px 10%;width:150px;height:100px',
      'zoom:1.5;overflow:auto;scrollbar-gutter:stable both-edges;scroll-padding:6px;width:150px;height:100px',
      'zoom:1.5;direction:rtl;scroll-padding:6px;width:150px;height:100px',
    ],
    MARGINED
  );
  // Thin and styled scrollbars, whose thickness the client box's size leaves two ways to read at zoom 2.
  await eachLikeChrome(
    [
      'zoom:2;scrollbar-width:thin;width:150px;height:100px',
      'zoom:2;scroll-padding:5px;width:150px;height:100px',
      'zoom:2;scroll-padding:5px;width:151px;height:101px',
    ],
    `<style>#one:not([style*=thin])::-webkit-scrollbar { width: 12px; height: 12px; background: #ddd }</style>${MARGINED}`
  );
  // An area zoomed on its own: its scroll-margin at its own zoom.
  await eachLikeChrome(['scroll-padding:6px'], MARGINED.replace('scroll-margin', 'zoom:1.5;scroll-margin'));
});

test('scroll-padding in min(), max() and clamp() evaluated as in Chrome', () =>
  eachLikeChrome(
    [
      'scroll-padding:min(30px, 5%) max(30px, 5%)',
      'scroll-padding:clamp(4px, 10%, 12px) calc(min(10%, 50px) + 3px)',
      'scroll-padding:max(2px, min(40%, 30px) - 10px) calc(2 * 5% + 1px)',
    ],
    MARGINED
  ));

test("the root's overlay right to left: the viewport's scrollbar where Chrome puts it", async () => {
  const set = (on: boolean, body: string) =>
    t.page.evaluate(
      (on, body) => {
        const html = document.documentElement;
        html.dir = on ? 'rtl' : '';
        html.style.cssText = on ? 'scroll-snap-type:y mandatory;scroll-padding:10%' : '';
        document.body.style.cssText = body;
        for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', on);
        document.getElementById('root-areas')?.remove();
        if (on)
          document.body.insertAdjacentHTML(
            'beforeend',
            `<div id=root-areas><i style="scroll-snap-align:start;margin:100px"></i><div style="height:2000px"></div></div>`
          );
      },
      on,
      body
    );
  // The top page's on the right whatever the direction (Blink's placeRTLScrollbarsOnLeftSideInMainFrame is off).
  for (const body of ['', 'width:2000px']) {
    await set(true, body);
    try {
      const { covered, missed } = await compare(persistent(['html']), 1);
      assert.ok(covered > 3000, `${body}: Chrome's overlay covers ${covered} pixels`);
      assert.ok(missed < covered / 100, `${body}: ${missed} of the ${covered} pixels differ`);
    } finally {
      await set(false, '');
    }
  }
  // A frame's on the left when its body is right to left; on the right for left to right.
  for (const dir of ['rtl', 'ltr']) {
    await t.page.evaluate(dir => {
      for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', true);
      const frame = document.createElement('iframe');
      frame.id = 'rtl-frame';
      frame.style.cssText = 'position:absolute;left:30px;top:30px;width:400px;height:300px;border:0';
      frame.srcdoc = `<!doctype html><html dir=${dir} style="scroll-snap-type:y mandatory;scroll-padding:10%"><body style="margin:0">
        <i style="display:block;width:40px;height:30px;margin:100px;scroll-snap-align:start;scroll-margin:6px"></i>
        <div style="height:2000px"></div></body></html>`;
      document.body.append(frame);
      return new Promise(r => frame.addEventListener('load', r));
    }, dir);
    const inFrame = async (side: Side, on: boolean) => {
      const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
      const find = (node: Protocol.DOM.Node): Protocol.DOM.Node | undefined =>
        node.contentDocument ?? node.children?.map(find).find(Boolean);
      const doc = find(root);
      const { nodeId } = await side.send('DOM.querySelector', { nodeId: doc?.nodeId ?? 0, selector: 'html' });
      await side.send('Overlay.setShowScrollSnapOverlays', {
        scrollSnapHighlightConfigs: on ? [{ nodeId, scrollSnapContainerHighlightConfig: CONFIG }] : [],
      });
    };
    try {
      const { covered, missed } = await compare(inFrame, 1);
      assert.ok(covered > 3000, `${dir} frame: Chrome's overlay covers ${covered} pixels`);
      assert.ok(missed < covered / 100, `${dir} frame: ${missed} of the ${covered} pixels differ`);
    } finally {
      await t.page.evaluate(() => {
        document.getElementById('rtl-frame')?.remove();
        for (const el of document.querySelectorAll('.c')) el.classList.toggle('hide', false);
      });
    }
  }
});

/**
 * Chrome draws the overlay from the layout of each frame (InspectorOverlayAgent::PaintOverlayPage
 * from LocalFrameView's prepaint), so an element that becomes a snap area, or stops being one, is
 * drawn or left out on the next frame: added, its container made to snap, given scroll-snap-align
 * by a rule inserted through the CSSOM, or given none (measured in Chrome 159). Not compared: #s6
 * losing one of its two areas (removed, or given `scroll-snap-align: none`), after which Chrome 159
 * draws nothing of it, even shown again, until its children are replaced.
 */
test('an element that becomes a snap area, or stops, is drawn on the next frame as in Chrome', async () => {
  const changes: [string, () => void][] = [
    [
      'added',
      () =>
        document
          .getElementById('s6')
          ?.insertAdjacentHTML('beforeend', '<i id=added style="scroll-snap-align:end"></i>'),
    ],
    ['container set', () => document.getElementById('none')?.style.setProperty('scroll-snap-type', 'both')],
    [
      'rule inserted',
      () => {
        const sheet = [...document.styleSheets].find(s => s.ownerNode?.parentNode === document.head);
        sheet?.insertRule('#empty i { scroll-snap-align: start !important }', sheet.cssRules.length);
      },
    ],
    [
      'align set to none',
      () => document.querySelector<HTMLElement>('#s1 > i:nth-child(3)')?.style.setProperty('scroll-snap-align', 'none'),
    ],
  ];
  const restore = () => {
    document.getElementById('added')?.remove();
    document.getElementById('none')?.style.setProperty('scroll-snap-type', 'none');
    document.querySelector<HTMLElement>('#s1 > i:nth-child(3)')?.style.setProperty('scroll-snap-align', 'end');
    const sheet = [...document.styleSheets].find(s => s.ownerNode?.parentNode === document.head);
    const at = [...(sheet?.cssRules ?? [])].findIndex(r => r.cssText.includes('#empty'));
    if (at >= 0) sheet?.deleteRule(at);
  };
  const differ = [];
  for (const [name, change] of changes) {
    const shots: Pixels[] = [];
    for (const side of [t.chrome, t.ours]) {
      await t.page.evaluate(restore);
      await persistent(['#s1', '#s6', '#none', '#empty'])(side, true);
      if (side === t.ours) await drawn(2);
      else await frames();
      // Ours lists again no sooner than four times as long as its last search took: within these frames.
      await framesOf(t.page, 6);
      shots.push(await shot());
      await t.page.evaluate(`(${change.toString()})()`);
      await frames();
      shots.push(await shot());
      await persistent([])(side, false);
      await frames();
    }
    const [chromeBefore, chrome, oursBefore, ours] = shots as [Pixels, Pixels, Pixels, Pixels];
    const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
    assert.ok(mismatches(chromeBefore, chrome, all, 48) > 100, `${name}: Chrome's overlay changed on the next frame`);
    // #s1's few pixels that differ anyway are left out: those the change made differ are counted.
    const missed = newMismatches(chromeBefore, oursBefore, chrome, ours, 48);
    if (missed > 20) differ.push(`${name}: ${missed} more pixels differ`);
  }
  await t.page.evaluate(restore);
  assert.deepEqual(differ, []);
});
