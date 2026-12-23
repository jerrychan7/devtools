import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, type Pixels } from '../../../../test-support/png-pixels.ts';
import { drawn } from '../../../../../../tests/support/browser.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, []);
    await t.chrome.send('DOM.enable');
  },
  () => env?.close()
);

/**
 * Our side, its errors with their data appended as Puppeteer appends Chrome's (what failed to
 * deserialize), which a call through page.evaluate loses.
 */
const oursWithData = (): Side => ({
  send: ((method: string, params?: object) =>
    t.page.evaluate(
      (m, p) =>
        window.__session.call(m, p).catch((e: { message: string; data?: string }) => {
          throw new Error(e.data === undefined ? e.message : `${e.message} ${e.data}`);
        }),
      method,
      params ?? {}
    )) as Side['send'],
  events: () => Promise.resolve([]),
  clear: () => Promise.resolve(),
});

/** What a command answers: its result, or its error without Chrome's CBOR offset. */
async function answer(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return { result: await run() };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      error: message
        .replace(/^.*?\): /, '')
        .replace(/^Error: /, '')
        .replace(/ at position \d+$/, ''),
    };
  }
}

// The Rendering panel's switches (OverlayModel#wireAgentToSettings): paint flashing, layout shift
// regions, ad highlights, layer borders, frame rendering stats and scrolling performance issues.
const COMMANDS = [
  ['Overlay.setShowPaintRects', 'result'],
  ['Overlay.setShowLayoutShiftRegions', 'result'],
  ['Overlay.setShowAdHighlights', 'show'],
  ['Overlay.setShowDebugBorders', 'show'],
  ['Overlay.setShowFPSCounter', 'show'],
  ['Overlay.setShowScrollBottleneckRects', 'show'],
] as const;

async function answers(side: Side) {
  const call = side.send as (method: string, params: object) => Promise<unknown>;
  const send = (method: string, params: object) => answer(() => call(method, params));
  const out: Record<string, unknown> = {};
  for (const [method, key] of COMMANDS) {
    out[`${method} off, disabled`] = await send(method, { [key]: false });
    out[`${method} no param`] = await send(method, {});
    out[`${method} not a boolean`] = await send(method, { [key]: 1 });
    out[`${method} null`] = await send(method, { [key]: null });
  }
  await side.send('Overlay.enable');
  for (const [method, key] of COMMANDS) {
    out[`${method} on`] = await send(method, { [key]: true });
    out[`${method} off`] = await send(method, { [key]: false });
  }
  await side.send('Overlay.disable');
  return out;
}

// Their drawing is the compositor's, which the page cannot make: switched on, they fail.
const BROWSER_DRAWN: Record<string, string> = {
  'Overlay.setShowPaintRects': 'repaints are seen by the browser only',
  'Overlay.setShowDebugBorders': 'compositing layers are made by the browser',
  'Overlay.setShowAdHighlights': 'ad frames are tagged by the browser',
};

test('the Rendering panel commands answer as in Chrome, those the page cannot draw failing when on', async () => {
  const chrome = await answers(t.chrome);
  // Chrome takes each switch before Overlay.enable too, and checks its boolean.
  for (const [method, key] of COMMANDS) {
    assert.deepEqual(chrome[`${method} off, disabled`], { result: {} });
    assert.deepEqual(chrome[`${method} on`], { result: {} });
    assert.deepEqual(chrome[`${method} no param`], {
      error: `Invalid parameters Failed to deserialize params.${key} - BINDINGS: mandatory field missing`,
    });
  }
  const expected = { ...chrome };
  for (const [method, why] of Object.entries(BROWSER_DRAWN))
    expected[`${method} on`] = { error: `Not supported in the page: ${why}` };
  assert.deepEqual(await answers(oursWithData()), expected);
});

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));
const pixel = (p: Pixels, [x = 0, y = 0]: number[]) => {
  const at = (y * p.width + x) * 4;
  return [...p.data.subarray(at, at + 3)];
};

const WHITE = [255, 255, 255];
const GREY = [204, 204, 204];

/**
 * Screenshots until the points are within `tolerance` of `want` in every channel, and answers them: what
 * a command draws or takes away reaches the screen some frames later, more of them on a busy machine.
 * Fails after WAIT_LIMIT, saying what it waited for and what the points were.
 */
async function shotOf(points: number[][], want: number[][], tolerance: number, what: string): Promise<number[][]> {
  const until = Date.now() + WAIT_LIMIT;
  for (;;) {
    const p = await shot();
    const seen = points.map(point => pixel(p, point));
    if (close([seen], [want], tolerance)) return seen;
    if (Date.now() > until)
      throw new Error(
        `Waited ${WAIT_LIMIT} ms for ${what}: ${JSON.stringify(want)}, the points are ${JSON.stringify(seen)}`
      );
  }
}

/** A grey box 100x50 at the top left of `doc`, under an empty div that grows by 40px to shift it. */
const BOX = '<div id=gap></div><div id=box style="width:100px;height:50px;background:#ccc"></div>';

/**
 * Switches the layout shift regions on, and waits until a new shift will be drawn. Chrome adds the layer it draws
 * them in at the end of the first frame after the switch (LayerTreeHost::DoUpdateLayers), once that frame's
 * layout shifts were looked for: one in that very frame is reported to the page but never drawn. The second
 * animation frame from the switch starts with that frame over.
 */
async function showShiftRegions(side: Side) {
  await side.send('Overlay.setShowLayoutShiftRegions', { result: true });
  await drawn(t.page);
}

/**
 * Shifts the box down (in the top document, or in an iframe 200px to the right), then screenshots
 * the points given (in the old rect, in the new one and beside both), three times in a row and once the
 * flash is over (Chrome fades it over 50 frames).
 */
async function shift(side: Side, inFrame: boolean, points: number[][]) {
  await t.page.evaluate(
    (box, inFrame) => {
      document.body.style.cssText = 'margin:0;background:white';
      if (!inFrame) {
        document.body.innerHTML = box;
        return;
      }
      document.body.innerHTML =
        '<iframe style="position:absolute;left:200px;top:0;border:0;width:200px;height:150px"></iframe>';
      const frame = document.querySelector('iframe') as HTMLIFrameElement;
      const loaded = new Promise(r => frame.addEventListener('load', r, { once: true }));
      frame.srcdoc = `<body style="margin:0;background:white">${box}`;
      return loaded;
    },
    BOX,
    inFrame
  );
  // The box drawn where it starts: one moved before its first frame has not shifted.
  await shotOf([[(inFrame ? 200 : 0) + 50, 10]], [GREY], 0, 'the box where it starts');
  await showShiftRegions(side);
  // Shots from once the page has the shift: its observers are given it in a task of their own after
  // the frame, which a busy page runs some frames late. Ours draws from then, Chrome from the frame of
  // the shift: the shots are compared by fade step, not one for one.
  await t.page.evaluate(async inFrame => {
    const doc = inFrame ? (document.querySelector('iframe')?.contentDocument ?? document) : document;
    const win = doc.defaultView as Window & typeof globalThis;
    const reported = new Promise<void>(resolve => {
      const observer = new win.PerformanceObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe({ type: 'layout-shift' });
    });
    (doc.getElementById('gap') as HTMLElement).style.height = '40px';
    await reported;
  }, inFrame);
  const shots: number[][][] = [];
  for (let i = 0; i < 3; i++) {
    const p = await shot();
    shots.push(points.map(point => pixel(p, point)));
  }
  // The flash over, the box in its new place only.
  shots.push(await shotOf(points, [WHITE, GREY, WHITE], 0, 'the flash to be over'));
  await side.send('Overlay.setShowLayoutShiftRegions', { result: false });
  return shots;
}

/** Whether two shots' pixels are within `tolerance` of each other in every channel. */
const close = (a: number[][][], b: number[][][], tolerance: number) =>
  a.every((shot, i) => shot.every((px, j) => px.every((c, k) => Math.abs(c - (b[i]?.[j]?.[k] ?? -999)) <= tolerance)));

/**
 * The fill's alpha out of 255 in a shot of the three points, if it is the blue of one fade step over
 * white and the grey box, none beside: Chrome's FadedBlue, trunc(step * 60 / 50) at steps 50 to 1.
 */
function fadeAlpha([white = [], grey = [], beside = []]: number[][]): number | undefined {
  const alpha = 255 - (white[0] ?? 0);
  const over = (c: number, base: number) => base + ((c - base) * alpha) / 255;
  const near = (px: number[], want: number[]) => px.every((c, i) => Math.abs(c - (want[i] ?? -999)) <= 2);
  const blue = [over(0, 255), over(0, 255), 255];
  const greyBlue = [over(0, 204), over(0, 204), over(255, 204)];
  const steps = Array.from({ length: 50 }, (_, i) => Math.trunc(((i + 1) * 60) / 50));
  if (!steps.includes(alpha) || !near(white, blue) || !near(grey, greyBlue)) return undefined;
  return near(beside, [255, 255, 255]) ? alpha : undefined;
}

for (const inFrame of [false, true])
  test(`layout shift regions flash blue where the layout shifted, as in Chrome${inFrame ? ", not an iframe's" : ''}`, async () => {
    const dx = inFrame ? 200 : 0;
    // In the old rect only, in the new rect (the box now), and beside both.
    const points = [
      [dx + 50, 10],
      [dx + 50, 80],
      [dx + 150, 10],
    ];
    const chrome = await shift(t.chrome, inFrame, points);
    // Gone after: the box is in its new place only.
    const after = [
      [255, 255, 255],
      [204, 204, 204],
      [255, 255, 255],
    ];
    assert.deepEqual(chrome[3], after);
    if (inFrame) {
      // Chrome does not show an iframe's shifts.
      assert.deepEqual(chrome, [after, after, after, after]);
    }
    const ours = await shift(t.ours, inFrame, points);
    assert.deepEqual(ours[3], after);
    if (inFrame) {
      assert.deepEqual(ours, chrome);
      return;
    }
    // The fade is counted in frames, which each side's shots catch some frames into it, and a busy
    // page runs fewer of them between shots than Chrome's compositor (measured in Chrome 159: its
    // flash gone by the second shot, ours still showing). In both, the first shot one step of
    // Chrome's blue (alpha 60/255 down) in the first half of the fade (alpha 30 or more), each one
    // after a step no bluer, or the flash gone (as after) for good.
    for (const shots of [chrome, ours]) {
      const alphas = shots.slice(0, 3).map(shot => (isDeepStrictEqual(shot, after) ? 0 : fadeAlpha(shot)));
      assert.ok(
        (alphas[0] ?? 0) >= 30 && alphas.every((a, i) => a !== undefined && (i === 0 || a <= (alphas[i - 1] ?? 0))),
        JSON.stringify({ alphas, ours, chrome })
      );
    }
  });

test('Overlay.disable turns the layout shift regions off, as in Chrome', async () => {
  const run = async (side: Side, disable: boolean) => {
    await t.page.evaluate(box => {
      document.body.style.cssText = 'margin:0;background:white';
      document.body.innerHTML = box;
    }, BOX);
    // The box drawn where it starts: one moved before its first frame has not shifted.
    await shotOf(
      [
        [50, 10],
        [50, 80],
      ],
      [GREY, WHITE],
      0,
      'the box where it starts'
    );
    await side.send('Overlay.enable');
    await showShiftRegions(side);
    if (disable) await side.send('Overlay.disable');
    // Shifted, and given the frames the shift takes to be reported and drawn. The page has the shift
    // in a task of its own, which a busy page runs some frames late: waited for (one task gives it to
    // every observer, ours first, registered before), then the frames ours takes to draw it.
    await t.page.evaluate(async () => {
      const reported = new Promise<void>(resolve => {
        const observer = new PerformanceObserver(() => {
          observer.disconnect();
          resolve();
        });
        observer.observe({ type: 'layout-shift' });
      });
      (document.getElementById('gap') as HTMLElement).style.height = '40px';
      await reported;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const p = await shot();
    await side.send('Overlay.setShowLayoutShiftRegions', { result: false });
    if (!disable) await side.send('Overlay.disable');
    return [pixel(p, [50, 10]), pixel(p, [50, 80])];
  };
  // Without the disable, the same steps catch the flash: the shot is not too early to see one.
  const blue = ([r = 0, , b = 0]: number[]) => b - r > 20;
  assert.ok((await run(t.chrome, false)).every(blue));
  assert.ok((await run(t.ours, false)).every(blue));
  const chrome = await run(t.chrome, true);
  assert.deepEqual(chrome, [
    [255, 255, 255],
    [204, 204, 204],
  ]);
  assert.deepEqual(await run(t.ours, true), chrome);
});

/** The frame rate meter's background over white. */
const HUD = [38, 38, 38];

test('the frame rate meter shows in the top left corner over the page, as in Chrome', async () => {
  // Inside the frame rate section (its background, left of the text), and right of it.
  const points = [
    [2, 30],
    [100, 30],
    [300, 30],
  ];
  const run = async (side: Side, tolerance: number) => {
    await t.page.evaluate(() => {
      document.body.style.cssText = 'margin:0;background:white';
      document.body.innerHTML = '';
    });
    // Chrome's HUD background, black at 217/255, over white; nothing once off.
    await side.send('Overlay.setShowFPSCounter', { show: true });
    await shotOf(points, [HUD, HUD, WHITE], tolerance, 'the frame rate meter');
    await side.send('Overlay.setShowFPSCounter', { show: false });
    await shotOf(points, [WHITE, WHITE, WHITE], tolerance, 'the frame rate meter to be gone');
  };
  await run(t.chrome, 0);
  await run(t.ours, 2);
});

test('Overlay.disable turns the frame rate meter off, as in Chrome', async () => {
  const run = async (side: Side, tolerance: number) => {
    await t.page.evaluate(() => {
      document.body.style.cssText = 'margin:0;background:white';
      document.body.innerHTML = '';
    });
    await side.send('Overlay.enable');
    await side.send('Overlay.setShowFPSCounter', { show: true });
    await shotOf([[2, 30]], [HUD], tolerance, 'the frame rate meter');
    await side.send('Overlay.disable');
    await shotOf([[2, 30]], [WHITE], tolerance, 'the frame rate meter to be gone');
    await side.send('Overlay.setShowFPSCounter', { show: false });
  };
  await run(t.chrome, 0);
  await run(t.ours, 2);
});

/**
 * Boxes 150x100 with: a blocking wheel listener (and a child outside it), a passive one, a
 * blocking touchstart listener, and touch-action pan-y.
 */
const LISTENERS = `<style>div.b{position:absolute;width:150px;height:100px;top:20px}</style>
<div class=b id=wa style="left:20px"><div style="position:absolute;left:100px;top:80px;width:100px;height:60px"></div></div>
<div class=b id=wp style="left:240px"></div>
<div class=b id=ta style="left:440px"></div>
<div class=b id=pan style="left:640px;touch-action:pan-y"></div>`;

// Inside each box below its label, three labels, two strokes, the child outside the first box,
// and beside the boxes.
const BOTTLENECK_POINTS = [
  [140, 80],
  [280, 80],
  [480, 80],
  [680, 80],
  [140, 21],
  [540, 21],
  [740, 21],
  [170, 70],
  [440, 70],
  [180, 150],
  [400, 200],
];

// Green and yellow fills at 30/255 over white, the labels and strokes opaque; nothing for the
// passive listener and beside.
const BOTTLENECKS = [
  [247, 250, 232],
  WHITE,
  [253, 252, 232],
  [253, 252, 232],
  [189, 209, 57],
  [239, 229, 60],
  [239, 229, 60],
  [189, 209, 57],
  [239, 229, 60],
  [247, 250, 232],
  WHITE,
];

/** Shows the regions, screenshot once they are within 3 of `want`, then takes them away, within `offBy` of white. */
async function bottlenecks(side: Side, want: number[][], offBy: number) {
  await t.page.evaluate(html => {
    document.body.style.cssText = 'margin:0;background:white';
    document.body.innerHTML = html;
    const nop = () => {};
    document.getElementById('wa')?.addEventListener('wheel', nop, { passive: false });
    document.getElementById('wp')?.addEventListener('wheel', nop, { passive: true });
    document.getElementById('ta')?.addEventListener('touchstart', nop);
    // The document's are passive unless said otherwise: no region.
    document.addEventListener('wheel', nop);
  }, LISTENERS);
  await side.send('Overlay.setShowScrollBottleneckRects', { show: true });
  const on = await shotOf(BOTTLENECK_POINTS, want, 3, 'the scrolling performance issues');
  await side.send('Overlay.setShowScrollBottleneckRects', { show: false });
  const white = BOTTLENECK_POINTS.map(() => WHITE);
  await shotOf(BOTTLENECK_POINTS, white, offBy, 'the scrolling performance issues to be gone');
  return on;
}

test('scrolling performance issues show blocking touch and wheel listeners and touch-action, as in Chrome', async () => {
  const chrome = await bottlenecks(t.chrome, BOTTLENECKS, 0);
  await bottlenecks(t.ours, chrome, 3);
});

test('Overlay.disable turns the scrolling performance issues off, as in Chrome', async () => {
  const run = async (side: Side, want: number[][], offBy: number) => {
    await t.page.evaluate(html => {
      document.body.style.cssText = 'margin:0;background:white';
      document.body.innerHTML = html;
      document.getElementById('wa')?.addEventListener('wheel', () => {}, { passive: false });
    }, LISTENERS);
    await side.send('Overlay.enable');
    await side.send('Overlay.setShowScrollBottleneckRects', { show: true });
    const on = await shotOf([[140, 80]], want, 3, 'the scrolling performance issues');
    await side.send('Overlay.disable');
    await shotOf([[140, 80]], [WHITE], offBy, 'the scrolling performance issues to be gone');
    await side.send('Overlay.setShowScrollBottleneckRects', { show: false });
    return on;
  };
  const chrome = await run(t.chrome, BOTTLENECKS.slice(0, 1), 0);
  await run(t.ours, chrome, 3);
});
