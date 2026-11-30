// The device overlays: the display cutout and the hinge (Overlay.setShowDisplayCutout,
// setShowHinge), which Blink hands Chrome's overlay as drawHighlight paths
// (inspector_overlay_agent.cc, DisplayCutout::Draw, Hinge::Draw), and the window controls overlay
// (setShowWindowControlsOverlay, drawn by the overlay's tool_window_controls), each against
// Chrome's own overlay, pixel for pixel. The page loads the tests' bundle by its URL, so that the
// overlay loads inspector-overlay.js from next to it, as on a real page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';

let env: Env | undefined;
let t: TestPage;

/** Opens a white page, with `head` first in its head (a CSP, say). */
async function open(head = ''): Promise<TestPage> {
  assert.ok(env);
  const page = await openPage(env, [], undefined, { testBundle: true });
  await page.page.setViewport({
    width: 600,
    height: 400,
    deviceScaleFactor: 1,
  });
  await page.page.evaluate(head => {
    document.body.insertAdjacentHTML('beforeend', '<div id=box style="width:80px;height:50px;margin:200px"></div>');
    document.head.insertAdjacentHTML('afterbegin', head);
    document.documentElement.style.background = '#fff';
  }, head);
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

/** Waits for the next frames. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

/** A screenshot of the page, as PNG pixels (Chrome's overlay is in a full one, not in a clipped one). */
const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/** What our overlay drew last, once it drew `count` calls (inspector-overlay.js loads first). */
async function drawn(count: number): Promise<unknown[]> {
  for (let i = 0; i < 100; i++) {
    await frames();
    const calls = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    if (calls.length === count) return calls;
  }
  throw new Error(`the overlay did not draw ${count} calls`);
}

/**
 * Runs `show` on Chrome, then on ours (which draws `count` calls), each followed by `hide`: how
 * many pixels Chrome's overlay covers, and how many differ between the two beyond antialiasing
 * (the overlay's canvas in a page shades curved edges in quarter steps, Chrome's own finer).
 */
async function compare(show: (side: Side) => Promise<unknown>, hide: (side: Side) => Promise<unknown>, count = 1) {
  await frames();
  const none = await shot();
  await show(t.chrome);
  await frames();
  const chrome = await shot();
  await hide(t.chrome);
  await show(t.ours);
  await drawn(count);
  const ours = await shot();
  await hide(t.ours);
  await frames();
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  return {
    covered: mismatches(chrome, none, all),
    missed: mismatches(chrome, ours, all, 64),
  };
}

const cutout = (displayCutoutConfig?: Protocol.Overlay.DisplayCutoutConfig) => (side: Side) =>
  side.send('Overlay.setShowDisplayCutout', displayCutoutConfig ? { displayCutoutConfig } : {});
const hinge = (hingeConfig?: Protocol.Overlay.HingeConfig) => (side: Side) =>
  side.send('Overlay.setShowHinge', hingeConfig ? { hingeConfig } : {});

const rect = { x: 200, y: 0, width: 160, height: 40 };
const CUTOUTS: [string, Protocol.Overlay.DisplayCutoutConfig][] = [
  // No contentColor: Chrome fills it black.
  ['rectangle', { rect, shape: 'rectangle' }],
  // A rectangle's corners are rounded by the radii it is given too.
  ['rectangle with radii', { rect, shape: 'rectangle', upperRadius: 6, lowerRadius: 12 }],
  [
    'pill',
    {
      rect,
      shape: 'pill',
      borderRadius: 14,
      contentColor: { r: 0, g: 0, b: 255, a: 0.5 },
    },
  ],
  // Radii are cut down to half the shorter side.
  ['pill, radius too big', { rect, shape: 'pill', borderRadius: 300 }],
  // Quadratic corners, inside the rectangle: the upper radius for the top ones.
  ['notch', { rect, shape: 'notch', upperRadius: 8, lowerRadius: 18 }],
  ['notch, radii too big', { rect, shape: 'notch', upperRadius: 100, lowerRadius: 25 }],
  // Around cx, cy, wherever the rectangle is.
  [
    'circle',
    {
      rect: { x: 0, y: 0, width: 5, height: 5 },
      shape: 'circle',
      cx: 300,
      cy: 150,
      radius: 30,
    },
  ],
  // Chrome takes the rectangle in whole pixels (the other numbers are integers).
  [
    'fractions',
    {
      rect: { x: 200.7, y: 10.5, width: 160.9, height: 40.2 },
      shape: 'notch',
      upperRadius: 8,
      lowerRadius: 12,
    },
  ],
];

test('the display cutout is painted as Chrome paints it', async () => {
  for (const [name, config] of CUTOUTS) {
    const { covered, missed } = await compare(cutout(config), cutout());
    assert.ok(covered > 100, `${name}: Chrome's covers ${covered} pixels`);
    assert.ok(missed <= covered / 100, `${name}: ${missed} of the ${covered} pixels differ`);
  }
});

test('the hinge and the cutout are painted together as in Chrome, the cutout over the hinge', async () => {
  const both = async (side: Side) => {
    await hinge({
      rect: { x: 250, y: 0, width: 20, height: 400 },
      outlineColor: { r: 255, g: 0, b: 0 },
    })(side);
    await cutout({
      rect: { x: 230, y: 0, width: 60, height: 30 },
      shape: 'pill',
      borderRadius: 10,
    })(side);
  };
  const off = async (side: Side) => {
    await hinge()(side);
    await cutout()(side);
  };
  const { covered, missed } = await compare(both, off, 2);
  assert.ok(covered > 1000, `Chrome's covers ${covered} pixels`);
  assert.ok(missed <= covered / 100, `${missed} of the ${covered} pixels differ`);
});

async function nodeId(side: Side, selector: string) {
  const { root } = await side.send('DOM.getDocument', { depth: -1 });
  return (await side.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId;
}

test('a page requiring Trusted Types still gets the hinge, the cutout and isolation drawn, without violations', async () => {
  const main = t;
  const page = await open(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self';` +
      ` require-trusted-types-for 'script'">`
  );
  t = page;
  try {
    await t.page.evaluate(() => {
      window.__violations = [];
      document.addEventListener('securitypolicyviolation', e => window.__violations.push(e.violatedDirective));
    });
    const show = async (side: Side) => {
      await hinge({ rect: { x: 100, y: 0, width: 30, height: 400 } })(side);
      await cutout({
        rect: { x: 200, y: 0, width: 100, height: 30 },
        shape: 'notch',
        upperRadius: 5,
        lowerRadius: 9,
      })(side);
    };
    const hide = async (side: Side) => {
      await hinge()(side);
      await cutout()(side);
    };
    const { covered, missed } = await compare(show, hide, 2);
    assert.ok(covered > 1000, `Chrome's covers ${covered} pixels`);
    assert.ok(missed <= covered / 100, `${missed} of the ${covered} pixels differ`);
    // The isolation mask, which is drawn by our own layer.
    await t.ours.send('Overlay.setShowIsolatedElements', {
      isolatedElementHighlightConfigs: [
        {
          nodeId: await nodeId(t.ours, '#box'),
          isolationModeHighlightConfig: { maskColor: { r: 0, g: 0, b: 0 } },
        },
      ],
    });
    await frames();
    const masked = await shot();
    await t.ours.send('Overlay.setShowIsolatedElements', {
      isolatedElementHighlightConfigs: [],
    });
    await frames();
    const none = await shot();
    const all = { x: 0, y: 0, width: none.width, height: none.height };
    assert.ok(mismatches(masked, none, all) > 10000, 'the mask is drawn');
    assert.deepEqual(await t.page.evaluate(() => window.__violations), []);
  } finally {
    await t.page.close();
    t = main;
  }
});

const wco = (windowControlsOverlayConfig?: Protocol.Overlay.WindowControlsOverlayConfig) => (side: Side) =>
  side.send('Overlay.setShowWindowControlsOverlay', windowControlsOverlayConfig ? { windowControlsOverlayConfig } : {});

test('the window controls overlay is painted as Chrome paints it, on each platform', async () => {
  for (const selectedPlatform of ['Windows', 'Mac', 'Linux']) {
    for (const themeColor of ['#ffffff', '#1a73e8']) {
      const config = { showCSS: false, selectedPlatform, themeColor };
      const { covered, missed } = await compare(wco(config), wco());
      assert.ok(covered > 100, `${selectedPlatform} ${themeColor}: Chrome's covers ${covered} pixels`);
      assert.equal(missed, 0, `${selectedPlatform} ${themeColor}: ${missed} of the ${covered} pixels differ`);
    }
  }
});

test('the window controls overlay goes as Chrome takes it away', async () => {
  const config = {
    showCSS: true,
    selectedPlatform: 'Windows',
    themeColor: '#1a73e8',
  };
  // What each side shows after each step, as screenshots, compared where the title bar is (the
  // highlights in between are not what this is about).
  const steps = async (side: Side) => {
    const seen: Pixels[] = [];
    const after = async (run: () => Promise<unknown>) => {
      await run();
      for (let i = 0; i < 20; i++) await frames();
      seen.push(await shot());
    };
    const box = await nodeId(side, '#box');
    await after(() => wco(config)(side));
    await after(() => side.send('Overlay.hideHighlight'));
    await after(() => side.send('Overlay.highlightNode', { nodeId: box, highlightConfig: {} }));
    await after(() => side.send('Overlay.hideHighlight'));
    await after(() => wco(config)(side));
    await after(() =>
      side.send('Overlay.setInspectMode', {
        mode: 'searchForNode',
        highlightConfig: {},
      })
    );
    await after(() =>
      side.send('Overlay.setInspectMode', {
        mode: 'none',
        highlightConfig: {},
      })
    );
    await after(() => wco(config)(side));
    // Hiding the hinge or the cutout leaves it; showing either takes it away (Chrome's overlay
    // switches to the highlight's to draw them), and so do the persistent overlays' commands.
    await after(() => hinge()(side));
    await after(() => cutout()(side));
    await after(() => hinge({ rect: { x: 10, y: 100, width: 5, height: 5 } })(side));
    await after(() => hinge()(side));
    await after(() => wco(config)(side));
    await after(() =>
      cutout({
        rect: { x: 10, y: 100, width: 5, height: 5 },
        shape: 'rectangle',
      })(side)
    );
    await after(() => cutout()(side));
    await after(() => wco(config)(side));
    await after(() =>
      side.send('Overlay.setShowGridOverlays', {
        gridNodeHighlightConfigs: [],
      })
    );
    await after(() => wco(config)(side));
    // Failing commands leave it.
    await after(() => side.send('Overlay.highlightQuad', { quad: [0, 0, 1, 0, 1, 1] }).catch(() => {}));
    await after(() =>
      side.send('Overlay.setInspectMode', JSON.parse('{"mode":"foo","highlightConfig":{}}')).catch(() => {})
    );
    await after(() => side.send('Overlay.setPausedInDebuggerMessage', {}));
    await after(() => wco(config)(side));
    await after(() => wco()(side));
    return seen;
  };
  const chrome = await steps(t.chrome);
  const ours = await steps(t.ours);
  chrome.forEach((c, i) => {
    const o = ours[i];
    assert.ok(o);
    assert.equal(mismatches(c, o, { x: 0, y: 0, width: c.width, height: 40 }), 0, `step ${i + 1}`);
  });
});

test('the hinge is painted as Chrome paints it', async () => {
  const red = { r: 255, g: 0, b: 0 };
  const blue = { r: 0, g: 0, b: 255 };
  const configs: [string, Protocol.Overlay.HingeConfig][] = [
    // No contentColor: Chrome fills it dark gray.
    ['default color', { rect: { x: 100, y: 0, width: 40, height: 200 } }],
    [
      'filled and outlined',
      {
        rect: { x: 100, y: 0, width: 40, height: 200 },
        contentColor: blue,
        outlineColor: red,
      },
    ],
    // A fold's crease, as the frontend's foldable devices give it: no width, an outline only.
    ['no width', { rect: { x: 100, y: 0, width: 0, height: 200 }, outlineColor: red }],
    ['no height', { rect: { x: 0, y: 100, width: 300, height: 0 }, outlineColor: red }],
    // Chrome takes the rectangle in whole pixels.
    [
      'fractions',
      {
        rect: { x: 100.7, y: 0.5, width: 40.7, height: 199.9 },
        contentColor: blue,
      },
    ],
  ];
  for (const [name, config] of configs) {
    const { covered, missed } = await compare(hinge(config), hinge());
    assert.ok(covered > 100, `${name}: Chrome's covers ${covered} pixels`);
    assert.equal(missed, 0, `${name}: ${missed} of the ${covered} pixels differ`);
  }
  // Filled but with no width: nothing, in Chrome too.
  const { covered } = await compare(
    hinge({
      rect: { x: 100, y: 0, width: 0, height: 200 },
      contentColor: blue,
    }),
    hinge(),
    1
  );
  assert.equal(covered, 0);
});

test('a hinge Chrome rejects leaves the cutout drawn, and disable removes both', async () => {
  const errors: string[] = [];
  const onError = (e: unknown) => errors.push(String(e));
  t.page.on('pageerror', onError);
  await cutout({
    rect: { x: 10, y: 0, width: 50, height: 20 },
    shape: 'rectangle',
  })(t.ours);
  await assert.rejects(t.ours.send('Overlay.setShowHinge', JSON.parse('{"hingeConfig":{}}')));
  await hinge({ rect: { x: 1, y: 1, width: 2, height: 2 } })(t.ours);
  assert.equal((await drawn(2)).length, 2);
  await assert.rejects(t.ours.send('Overlay.setShowHinge', JSON.parse('{"hingeConfig":{}}')));
  assert.equal((await drawn(2)).length, 2);
  t.page.off('pageerror', onError);
  assert.deepEqual(errors, []);
  await t.ours.send('Overlay.disable');
  await frames();
  const left = await t.page.evaluate(
    () => document.querySelectorAll('[data-devtools-anywhere="overlay-device"]').length
  );
  assert.equal(left, 0);
  await t.ours.send('Overlay.enable');
});
