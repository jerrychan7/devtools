// The area screenshot's tool (Overlay.setInspectMode's captureAreaScreenshot), against Chrome's:
// Chrome's overlay page `screenshot` (inspector_overlay) takes the mouse, draws the area dragged
// and sends it to Blink (ScreenshotTool::Dispatch, inspect_tools.cc), which emits
// Overlay.screenshotRequested with it in the page's coordinates. Compared: the event, what the
// page sees of the input, and the box drawn while dragging. The page loads the tests' bundle by its
// URL, so that the overlay loads inspector-overlay.js from next to it, as on a real page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

const PAGE = `<style>body { margin: 0; height: 2000px } #box { position: absolute; left: 40px; top: 30px; width: 200px;
height: 120px; background: #8ad } #frame { position: absolute; left: 300px; top: 200px; width: 200px; height: 100px; border: 0 }</style>
<div id=box></div><input id=field style="position:absolute;left:20px;top:250px">
<iframe id=frame srcdoc="<body style='margin:0;background:#fc8'>frame"></iframe>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, ['Overlay.screenshotRequested', 'Overlay.inspectModeCanceled'], undefined, {
      testBundle: true,
    });
    await t.page.setViewport({ width: 600, height: 400, deviceScaleFactor: 1 });
    await t.page.evaluate(html => {
      document.body.insertAdjacentHTML('beforeend', html);
      document.documentElement.style.background = '#fff';
    }, PAGE);
    await t.chrome.send('DOM.enable');
    await t.chrome.send('Overlay.enable');
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

/** Waits for the next frames. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

const CONFIG = { showInfo: true };

/** Turns the tool on, and waits till ours can take the mouse (inspector-overlay.js loaded). */
async function start(side: Side) {
  await side.send('Overlay.setInspectMode', { mode: 'captureAreaScreenshot', highlightConfig: CONFIG });
  if (side === t.ours)
    for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
      if (await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.screenshotReady())) break;
      await frames();
    }
  await frames();
}

async function stop(side: Side) {
  await side.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: CONFIG });
  await frames();
}

/** The page's input events, as their types and targets, from when `record` is called. */
const EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'mousedown',
  'mousemove',
  'mouseup',
  'click',
  'contextmenu',
  'keydown',
  'keyup',
  'keypress',
];
const record = () =>
  t.page.evaluate(types => {
    const w = window as unknown as { __log?: string[]; __logging?: boolean };
    w.__log = [];
    if (w.__logging) return;
    w.__logging = true;
    for (const type of types)
      document.addEventListener(
        type,
        e => w.__log?.push(`${e.type} ${(e.target as Element).localName ?? ''}#${(e.target as Element).id ?? ''}`),
        true
      );
  }, EVENTS);
const recorded = () => t.page.evaluate(() => (window as unknown as { __log: string[] }).__log.splice(0));

type Point = [x: number, y: number];

const mouse = (
  side: Side,
  type: string,
  [x, y]: Point,
  buttons: number,
  button = buttons || type !== 'mouseMoved' ? 'left' : 'none'
) =>
  side.send('Input.dispatchMouseEvent', {
    type: type as 'mouseMoved',
    x,
    y,
    button: button as 'left',
    buttons,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });

/**
 * Drags on `side` by Input.dispatchMouseEvent from `from` through `moves` and releases at the last
 * (`release`: false leaves the button held). What Chrome emits and what the page sees.
 */
async function drag(side: Side, from: Point, moves: Point[], { release = true, between = async () => {} } = {}) {
  await side.clear();
  await record();
  await mouse(side, 'mouseMoved', from, 0);
  await mouse(side, 'mousePressed', from, 1);
  let at = from;
  for (const point of moves) {
    at = point;
    await mouse(side, 'mouseMoved', at, 1);
  }
  await between();
  if (release) await mouse(side, 'mouseReleased', at, 0);
  await frames();
  return { requested: await side.events('Overlay.screenshotRequested'), events: await recorded() };
}

const both = async <T>(run: (side: Side) => Promise<T>): Promise<T> => {
  const chrome = await run(t.chrome);
  const ours = await run(t.ours);
  assert.deepEqual(ours, chrome);
  return chrome;
};

test('a drag requests the area dragged, and the page sees none of it, as in Chrome', async () => {
  const result = await both(async side => {
    await start(side);
    const r = await drag(
      side,
      [50, 60],
      [
        [100, 90],
        [250, 160.6],
      ]
    );
    await stop(side);
    return r;
  });
  assert.equal(result.requested.length, 1);
});

test('a drag from bottom right to top left requests the same area, as in Chrome', async () => {
  await both(async side => {
    await start(side);
    const r = await drag(
      side,
      [250, 160],
      [
        [200, 100],
        [50.4, 60.5],
      ]
    );
    await stop(side);
    return r;
  });
});

test('an area under 5px either way requests nothing, as in Chrome', async () => {
  for (const to of [
    [54, 200],
    [200, 64],
    [55, 65],
    [50, 60],
  ] as Point[])
    await both(async side => {
      await start(side);
      const r = await drag(side, [50, 60], [to]);
      await stop(side);
      return r;
    });
});

test('the tool stays after a request: a second drag requests again, as in Chrome', async () => {
  await both(async side => {
    await start(side);
    const a = await drag(side, [10, 10], [[60, 60]]);
    const b = await drag(side, [100, 100], [[300, 200]]);
    await stop(side);
    return [a, b];
  });
});

test('on a scrolled page the area is in the document, as in Chrome', async () => {
  await t.page.evaluate(() => scrollTo(0, 123.5));
  try {
    await both(async side => {
      await start(side);
      const r = await drag(side, [50, 60], [[250, 160]]);
      await stop(side);
      return r;
    });
  } finally {
    await t.page.evaluate(() => scrollTo(0, 0));
  }
});

test('moves without the button held end the drag: the release requests nothing, as in Chrome', async () => {
  await both(async side => {
    await start(side);
    await side.clear();
    await record();
    await mouse(side, 'mousePressed', [50, 60], 1);
    await mouse(side, 'mouseMoved', [150, 160], 1);
    await mouse(side, 'mouseMoved', [200, 200], 0);
    await mouse(side, 'mouseReleased', [200, 200], 0);
    await frames();
    const r = { requested: await side.events('Overlay.screenshotRequested'), events: await recorded() };
    await stop(side);
    return r;
  });
});

test('Escape during a drag cancels it, and the page sees keys only outside a drag, as in Chrome', async () => {
  await t.page.focus('#field');
  const key = (side: Side, type: 'keyDown' | 'keyUp' | 'rawKeyDown', k: string, code: string, vk: number) =>
    side.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk });
  await both(async side => {
    await start(side);
    const r = await drag(side, [50, 60], [[250, 160]], {
      between: async () => {
        await key(side, 'rawKeyDown', 'Escape', 'Escape', 27);
        await key(side, 'keyUp', 'Escape', 'Escape', 27);
      },
    });
    await record();
    await key(side, 'rawKeyDown', 'Escape', 'Escape', 27);
    await key(side, 'keyUp', 'Escape', 'Escape', 27);
    await key(side, 'keyDown', 'a', 'KeyA', 65);
    await key(side, 'keyUp', 'a', 'KeyA', 65);
    const after = await recorded();
    // Only the Escape outside the drag, which the overlay leaves, ends inspect mode.
    const canceled = (await side.events('Overlay.inspectModeCanceled')).length;
    await stop(side);
    return { ...r, after, canceled };
  });
  await t.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
});

test('a drag out of the viewport requests the area as Chrome does', async () => {
  await both(async side => {
    await start(side);
    const r = await drag(
      side,
      [500, 300],
      [
        [580, 390],
        [700, 500],
      ]
    );
    await stop(side);
    return r;
  });
});

test("the browser's own mouse drags an area as in Chrome, over an iframe of the page too", async () => {
  for (const [from, to] of [
    [
      [30, 40],
      [220, 180],
    ],
    [
      [320, 220],
      [450, 280],
    ],
  ] as [Point, Point][])
    await both(async side => {
      await start(side);
      await side.clear();
      await record();
      await t.page.mouse.move(...from);
      await t.page.mouse.down();
      await t.page.mouse.move(from[0] + 20, from[1] + 20);
      await t.page.mouse.move(...to);
      await t.page.mouse.up();
      await frames();
      // Without the moves before the press: Chrome's page gets them, ours not, the overlay's iframe
      // having the browser's own mouse (docs/limitations.md).
      const events = (await recorded()).filter(e => !/^(pointer|mouse)move /.test(e));
      const r = { requested: await side.events('Overlay.screenshotRequested'), events };
      await stop(side);
      await t.page.mouse.move(1, 399);
      return r;
    });
});

test('the tool ends with mode none, Overlay.disable and another mode, as in Chrome', async () => {
  for (const end of [
    (side: Side) => stop(side),
    async (side: Side) => {
      await side.send('Overlay.disable');
      await side.send('Overlay.enable');
    },
    (side: Side) => side.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: CONFIG }),
  ])
    await both(async side => {
      // A click first, outside the tool: on Linux, Chrome 159 drops the page's release of a drag
      // made after Overlay.disable and enable when the drag before it was the last mouse input
      // (measured; a click between them keeps it). Not what is compared here.
      await mouse(side, 'mousePressed', [10, 390], 1);
      await mouse(side, 'mouseReleased', [10, 390], 0);
      await start(side);
      await end(side);
      const r = await drag(side, [50, 60], [[250, 160]]);
      await stop(side);
      return r;
    });
});

/** How many pixels Chrome's box covers, and how many of them ours draws otherwise. */
test('the area is drawn while dragging as Chrome draws it', async () => {
  await frames();
  const none = await shot();
  const held = async (side: Side) => {
    await start(side);
    await drag(
      side,
      [50, 60],
      [
        [120, 100],
        [250.5, 160.5],
      ],
      { release: false }
    );
    await frames();
    const pixels = await shot();
    await mouse(side, 'mouseReleased', [250, 160], 0);
    await stop(side);
    return pixels;
  };
  const chrome = await held(t.chrome);
  const ours = await held(t.ours);
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  const covered = mismatches(chrome, none, all);
  assert.ok(covered > 1000, `Chrome's box covers ${covered} pixels`);
  assert.equal(mismatches(chrome, ours, all, 8), 0);
});

test("the browser's own Escape cancels a drag, and outside one ends inspect mode, the page keeping the focus, as in Chrome", async () => {
  await t.page.focus('#field');
  try {
    await both(async side => {
      await start(side);
      await side.clear();
      await record();
      await t.page.mouse.move(30, 40);
      await t.page.mouse.down();
      await t.page.mouse.move(220, 180);
      await t.page.keyboard.press('Escape');
      await t.page.mouse.up();
      await frames();
      const inDrag = {
        requested: await side.events('Overlay.screenshotRequested'),
        canceled: (await side.events('Overlay.inspectModeCanceled')).length,
      };
      await t.page.keyboard.press('Escape');
      await t.page.keyboard.press('b');
      const events = (await recorded()).filter(e => !/^(pointer|mouse)move /.test(e));
      const focused = await t.page.evaluate(() => document.activeElement?.id);
      const canceled = (await side.events('Overlay.inspectModeCanceled')).length;
      await stop(side);
      await t.page.mouse.move(1, 399);
      return { inDrag, events, focused, canceled };
    });
  } finally {
    await t.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
});

test('an Escape sent as keyDown ends inspect mode as Chrome does', async () => {
  await t.page.focus('#field');
  try {
    await both(async side => {
      await start(side);
      await side.clear();
      await side.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await side.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      // Without the key code: Chrome looks at it alone.
      await side.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape' });
      await frames();
      const canceled = (await side.events('Overlay.inspectModeCanceled')).length;
      await stop(side);
      return canceled;
    });
  } finally {
    await t.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
});

test('an Escape ends inspect mode under every tool, the tool staying, and under none it does not, as in Chrome', async () => {
  await both(async side => {
    const esc = async () => {
      await side.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await side.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await frames();
      const n = (await side.events('Overlay.inspectModeCanceled')).length;
      await side.clear();
      return n;
    };
    const { root } = await side.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#box' });
    await side.clear();
    const counts: Record<string, number> = { none: await esc() };
    await side.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: CONFIG });
    counts['search'] = await esc();
    counts['search again'] = await esc();
    await side.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: CONFIG });
    await side.send('Overlay.highlightNode', { highlightConfig: CONFIG, nodeId });
    counts['highlight'] = await esc();
    await side.send('Overlay.hideHighlight');
    await side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [{ nodeId, gridHighlightConfig: {} }] });
    counts['persistent'] = await esc();
    await side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
    counts['none after'] = await esc();
    // The browser's own Escape too.
    await side.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: CONFIG });
    await t.page.keyboard.press('Escape');
    await frames();
    counts['own key'] = (await side.events('Overlay.inspectModeCanceled')).length;
    await side.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: CONFIG });
    return counts;
  });
});

test("the browser's own wheel scrolls the page under the tool, as Chrome's", async () => {
  try {
    await both(async side => {
      await start(side);
      await t.page.mouse.move(100, 100);
      await t.page.mouse.wheel({ deltaY: 120 });
      await t.page.waitForFunction(() => scrollY > 0).catch(() => {});
      // Without the page's wheel listeners: Chrome's get the wheel, ours not, the overlay's iframe
      // having the browser's own mouse (docs/limitations.md); the scroll goes on to the page.
      const r = await t.page.evaluate(() => ({ scrolled: scrollY > 0 }));
      await stop(side);
      await t.page.evaluate(() => scrollTo(0, 0));
      return r;
    });
  } finally {
    await t.page.mouse.move(1, 399);
  }
});

test("the overlay's iframe taken out by the page mid-drag drops the drag: the moves are the page's again", async () => {
  await start(t.ours);
  await t.ours.clear();
  await record();
  await mouse(t.ours, 'mousePressed', [50, 60], 1);
  await mouse(t.ours, 'mouseMoved', [80, 90], 1);
  // The page takes our layer out; it is put back as a new document, with no drag going.
  await t.page.evaluate(() => document.querySelector('[data-devtools-anywhere="overlay-screenshot"]')?.remove());
  for (
    const start = Date.now();
    !(await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.screenshotReady())) &&
    Date.now() - start < WAIT_LIMIT;
  )
    await frames();
  await frames();
  await mouse(t.ours, 'mouseMoved', [120, 130], 1);
  await mouse(t.ours, 'mouseReleased', [120, 130], 0);
  await frames();
  const events = await recorded();
  const requested = await t.ours.events('Overlay.screenshotRequested');
  await stop(t.ours);
  assert.deepEqual(requested, []);
  assert.ok(events.includes('mousemove div#box'), events.join());
});
