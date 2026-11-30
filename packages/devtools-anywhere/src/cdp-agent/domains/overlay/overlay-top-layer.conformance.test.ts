// The overlays and the page's top layer: Chrome draws its overlays over everything the page shows,
// a modal dialog, a popover or a full-screen element included, and where the page's root is zoomed,
// transformed or filtered. Ours, against Chrome's, pixel by pixel: the persistent overlays (drawing.ts,
// tools.ts) and highlightNode's (overlay.ts). Chrome does not filter its overlays by an emulated
// vision deficiency either: they go over its mask (vision.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';

let env: Env | undefined;
let t: TestPage;

// A grid, then what covers it: an opaque popover, a modal dialog with a grid of its own, a
// full-screen grid. Each top-layer element is opaque, so that an overlay under it is not seen.
const PAGE = `<style>
  body { margin: 0 }
  .g { display: grid; grid-template-columns: 80px 1fr 90px; grid-template-rows: 50px 70px; gap: 10px 20px;
       width: 360px; padding: 5px; border: 3px solid #ccc; background: #fff }
  #g { position: absolute; left: 20px; top: 20px }
  .top { position: fixed; inset: 0; width: auto; height: auto; max-width: none; max-height: none; margin: 0;
         padding: 30px; border: 0; background: rgb(240, 240, 240) }
  dialog.top::backdrop { background: rgb(40, 40, 40) }
  #fs:not(:fullscreen) { display: none }
</style>
<div id=g class=g><i>a</i><i>b</i><i>c</i><i>d</i></div>
<div id=pop class=top popover=manual></div>
<dialog id=dlg class=top><div id=dg class=g><i>a</i><i>b</i></div><div id=iso style="width:40px;height:40px"></div></dialog>
<div id=fs class="g top"><i>a</i><i>b</i></div>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 800, height: 500, deviceScaleFactor: 1 });
    await t.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), PAGE);
    await t.chrome.send('DOM.enable');
    await t.chrome.send('Overlay.enable');
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

const red = (a = 1) => ({ r: 255, g: 0, b: 0, a });
const GRID: Protocol.Overlay.GridHighlightConfig = {
  gridBorderColor: red(),
  rowLineColor: red(),
  columnLineColor: red(),
  rowGapColor: red(0.3),
  columnGapColor: red(0.3),
};
/**
 * highlightNode's config: the boxes in opaque colors (translucent ones blend apart from Chrome's,
 * which is not what these tests are about), and the grid.
 */
const HIGHLIGHT: Protocol.Overlay.HighlightConfig = {
  contentColor: { r: 0, g: 160, b: 0, a: 1 },
  paddingColor: { r: 0, g: 0, b: 200, a: 1 },
  borderColor: { r: 200, g: 200, b: 0, a: 1 },
  gridHighlightConfig: GRID,
};

const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

async function nodeId(side: Side, id: string): Promise<number> {
  const { root } = await side.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await side.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: `#${id}`,
  });
  return nodeId;
}

/** Shows `id`'s grid as a persistent overlay on `side`, or none. */
async function persistent(side: Side, id: string | null) {
  await side.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: id ? [{ nodeId: await nodeId(side, id), gridHighlightConfig: GRID }] : [],
  });
}

/** Highlights `id` on `side`, or hides the highlight. */
async function highlight(side: Side, id: string | null) {
  if (id)
    await side.send('Overlay.highlightNode', {
      nodeId: await nodeId(side, id),
      highlightConfig: HIGHLIGHT,
    });
  else await side.send('Overlay.hideHighlight');
}

/** Waits for our overlay to have drawn something: inspector-overlay.js loads on the first draw. */
async function drawn() {
  for (let i = 0; i < 100; i++) {
    await frames();
    if ((await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls())).length) return;
  }
  throw new Error('the overlay drew nothing');
}

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/**
 * Shows `id`'s overlay (`how`) on Chrome, then on ours: how many pixels Chrome's covers, and how
 * many of the screenshot differ between the two (beyond antialiasing).
 */
async function compare(how: typeof persistent, id: string, around = async (_side: Side, _on: boolean) => {}) {
  await around(t.chrome, true);
  await how(t.chrome, id);
  await frames();
  const chrome = await shot();
  await how(t.chrome, null);
  await around(t.chrome, false);
  await around(t.ours, true);
  await how(t.ours, id);
  await drawn();
  const ours = await shot();
  await how(t.ours, null);
  await frames();
  const none = await shot();
  await around(t.ours, false);
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  return {
    covered: mismatches(chrome, none, all),
    missed: mismatches(chrome, ours, all, 48),
  };
}

const openFullscreen = async () => {
  await t.page.evaluate(() => {
    const fs = document.getElementById('fs');
    if (fs) fs.onclick = () => void fs.requestFullscreen();
    fs?.style.setProperty('display', 'grid');
  });
  await t.page.click('#fs');
  await t.page.evaluate(() => document.getElementById('fs')?.style.removeProperty('display'));
  await t.page.waitForFunction(() => document.fullscreenElement !== null);
  await frames();
};

/** The page's top-layer elements: how to open and close each, and the grid to show with it. */
const CASES = [
  {
    what: 'an opaque popover over the grid',
    grid: 'g',
    open: () => t.page.evaluate(() => document.getElementById('pop')?.showPopover()),
    close: () => t.page.evaluate(() => document.getElementById('pop')?.hidePopover()),
  },
  {
    what: 'a modal dialog',
    grid: 'dg',
    open: () => t.page.evaluate(() => (document.getElementById('dlg') as HTMLDialogElement).showModal()),
    close: () => t.page.evaluate(() => (document.getElementById('dlg') as HTMLDialogElement).close()),
  },
  {
    what: 'a full-screen element',
    grid: 'fs',
    open: openFullscreen,
    close: async () => {
      await t.page.evaluate(() => document.exitFullscreen());
      await t.page.waitForFunction(() => !document.fullscreenElement);
    },
  },
];

for (const { what, grid, open, close } of CASES)
  for (const [kind, how] of [
    ['persistent overlay', persistent],
    ['highlight', highlight],
  ] as const)
    test(`the ${kind} is drawn over ${what}, as in Chrome`, async () => {
      await open();
      try {
        await frames();
        const { covered, missed } = await compare(how, grid);
        assert.ok(covered > 3000, `Chrome's overlay covers ${covered} pixels`);
        assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
      } finally {
        await close();
        await frames();
      }
    });

for (const [what, style] of [
  ['zoomed', 'zoom: 1.5'],
  ['transformed', 'transform: translate(30px, 40px)'],
  // Measured: the root's filter moves nothing, in Chrome or ours (a guard, not a fix).
  ['filtered', 'filter: blur(0px)'],
] as const)
  for (const [kind, how] of [
    ['persistent overlay', persistent],
    ['highlight', highlight],
  ] as const)
    test(
      `the ${kind} is where Chrome draws it when the root is ${what} and the page scrolled`,
      // The highlight's padding and content boxes are DOM.getBoxModel's, not scaled by an
      // ancestor's zoom yet: card work/dom-box-model-zoom.md.
      { todo: kind === 'highlight' && what === 'zoomed' ? 'DOM.getBoxModel under zoom' : false },
      async () => {
        await t.page.evaluate(style => {
          document.documentElement.setAttribute('style', `${style}; height: 3000px`);
          scrollTo(0, 15);
        }, style);
        try {
          await frames();
          const { covered, missed } = await compare(how, 'g');
          assert.ok(covered > 3000, `Chrome's overlay covers ${covered} pixels`);
          assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
        } finally {
          await t.page.evaluate(() => {
            document.documentElement.removeAttribute('style');
            scrollTo(0, 0);
          });
        }
      }
    );

for (const [kind, how] of [
  ['persistent overlay', persistent],
  ['highlight', highlight],
] as const)
  test(`the ${kind} is not filtered by an emulated vision deficiency, as in Chrome`, async () => {
    // Each side's emulation around its own overlay alone: Chrome's would filter the page under ours too.
    const vision = (side: Side, on: boolean) =>
      side.send('Emulation.setEmulatedVisionDeficiency', { type: on ? 'achromatopsia' : 'none' }).then(() => {});
    const { covered, missed } = await compare(how, 'g', vision);
    assert.ok(covered > 3000, `Chrome's overlay covers ${covered} pixels`);
    assert.ok(missed < covered / 100, `${missed} of the ${covered} pixels differ`);
  });

for (const [name, side] of [
  ['Chrome', () => t.chrome],
  ['ours', () => t.ours],
] as const)
  test(`${name}: an isolated element in a modal dialog is resized by its handles`, async () => {
    await t.page.evaluate(() => (document.getElementById('dlg') as HTMLDialogElement).showModal());
    try {
      await side().send('Overlay.setShowIsolatedElements', {
        isolatedElementHighlightConfigs: [
          {
            nodeId: await nodeId(side(), 'iso'),
            isolationModeHighlightConfig: {
              maskColor: { r: 0, g: 0, b: 0, a: 0.3 },
              resizerColor: { r: 9, g: 9, b: 9 },
            },
          },
        ],
      });
      await frames();
      const box = await t.page.evaluate(() => document.querySelector('#iso')?.getBoundingClientRect().toJSON());
      const right = (box?.right ?? 0) + 8;
      const middle = (box?.top ?? 0) + 20;
      await t.page.mouse.move(right, middle);
      await t.page.mouse.down();
      await t.page.mouse.move(right + 30, middle, { steps: 3 });
      await t.page.mouse.up();
      // Chrome's is important (`70px !important`), ours not yet: card work/overlay-others.md.
      assert.match(
        (await t.page.evaluate(() => document.querySelector<HTMLElement>('#iso')?.style.width)) ?? '',
        /^70px/
      );
    } finally {
      await side().send('Overlay.setShowIsolatedElements', { isolatedElementHighlightConfigs: [] });
      await t.page.evaluate(() => {
        document.querySelector('#iso')?.setAttribute('style', 'width:40px;height:40px');
        (document.getElementById('dlg') as HTMLDialogElement).close();
      });
    }
  });
