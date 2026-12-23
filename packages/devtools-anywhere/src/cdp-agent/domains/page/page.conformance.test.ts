import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, TestPage } from '../../../../test-support/conformance.ts';
import { until } from '../../../../test-support/waits.ts';

const CHILD = '/packages/devtools-anywhere/test-support/frames/frame-child.html';
const OTHER = '/packages/devtools-anywhere/test-support/frames/frame-other.html';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, []);
    await t.chrome.send('Page.enable');
  },
  () => env?.close()
);

test('getAppManifest without a manifest', async () => {
  const [ours, chrome] = await Promise.all([t.ours.send('Page.getAppManifest'), t.chrome.send('Page.getAppManifest')]);
  assert.equal(ours.url, chrome.url);
  assert.equal(ours.data, chrome.data);
});

test('getAppManifest returns the linked manifest (Application panel)', async () => {
  await t.page.evaluate(() =>
    document.head.append(
      Object.assign(document.createElement('link'), {
        rel: 'manifest',
        href: '/packages/devtools-anywhere/test-support/assets/manifest.json',
      })
    )
  );
  const [ours, chrome] = await Promise.all([t.ours.send('Page.getAppManifest'), t.chrome.send('Page.getAppManifest')]);
  assert.ok(chrome.data);
  assert.equal(ours.url, chrome.url);
  assert.equal(ours.data, chrome.data);
  assert.deepEqual(ours.errors, chrome.errors);
});

// The screencast is ours alone: Chrome renders frames itself and keeps two in flight, ours
// renders the DOM with snapDOM one frame at a time. A stand-in snapDOM keeps frames fast.
test('startScreencast without snapDOM reports that it is not available', async () => {
  await assert.rejects(t.ours.send('Page.startScreencast', {}), /snapDOM is not configured/);
});

/**
 * A CDP session whose snapDOM is a stand-in recording the scales it renders at, and a second one
 * like it (the witness), whose frames are acknowledged as they come.
 */
async function screencastServer() {
  await t.page.evaluate(() => {
    const frames: { sessionId: number; data: string; deviceWidth: number }[] = [];
    const scales: number[] = [];
    const create = () =>
      window.DevtoolsAnywhere.createCdpSession({
        loadSnapdom: async () => ({
          snapdom: async () => ({
            async toCanvas({ scale }) {
              scales.push(scale);
              return Object.assign(document.createElement('canvas'), {
                width: Math.round(innerWidth * scale),
                height: Math.round(innerHeight * scale),
              });
            },
          }),
        }),
      });
    const session = create();
    const witness = { session: create(), frames: 0 };
    witness.session.onMessage(m => {
      const msg: { method?: string; params: { sessionId: number } } = JSON.parse(m);
      if (msg.method !== 'Page.screencastFrame') return;
      witness.frames++;
      void witness.session.call('Page.screencastFrameAck', { sessionId: msg.params.sessionId });
    });
    session.onMessage(m => {
      const msg: {
        method?: string;
        params: { sessionId: number; data: string; metadata: { deviceWidth: number } };
      } = JSON.parse(m);
      if (msg.method === 'Page.screencastFrame')
        frames.push({
          sessionId: msg.params.sessionId,
          data: msg.params.data,
          deviceWidth: msg.params.metadata.deviceWidth,
        });
    });
    window.__screencast = { session, frames, scales, witness };
  });
  const call = (method: string, params: object = {}) =>
    t.page.evaluate((m, p) => window.__screencast?.session.call(m, p), method, params);
  const frames = () => t.page.evaluate(() => window.__screencast?.frames.slice() ?? []);
  /** Waits until `count` frames were sent. */
  const waitForFrames = async (count: number) => {
    await until(
      async () => (await frames()).length,
      sent => sent >= count,
      `${count} screencast frames`
    );
    return frames();
  };
  /** Until the witness, started now, has sent four frames: the session would have sent another one by then. */
  const quiet = async () => {
    const sent = () => t.page.evaluate(() => window.__screencast?.witness.frames ?? 0);
    const from = await sent();
    const witness = (method: string) => t.page.evaluate(m => window.__screencast?.witness.session.call(m, {}), method);
    await witness('Page.startScreencast');
    await until(sent, now => now >= from + 4, "four of the witness's screencast frames", 20_000);
    await witness('Page.stopScreencast');
  };
  return { call, frames, waitForFrames, quiet };
}

test('the screencast sends the next frame only once the previous one is acknowledged', async () => {
  const s = await screencastServer();
  try {
    await s.call('Page.startScreencast');
    const [first] = await s.waitForFrames(1);
    assert.ok(first);
    await s.quiet();
    assert.equal((await s.frames()).length, 1, 'no frame before the acknowledgement');
    await s.call('Page.screencastFrameAck', { sessionId: first.sessionId });
    await s.waitForFrames(2);
  } finally {
    await s.call('Page.stopScreencast');
  }
});

test('the screencast ignores acknowledgements of an earlier session, and stops', async () => {
  const s = await screencastServer();
  try {
    await s.call('Page.startScreencast');
    const [first] = await s.waitForFrames(1);
    assert.ok(first);
    // Starting again starts a new session, whose first frame needs no acknowledgement.
    await s.call('Page.startScreencast');
    const second = (await s.waitForFrames(2))[1];
    assert.ok(second);
    assert.notEqual(second.sessionId, first.sessionId);
    await s.call('Page.screencastFrameAck', { sessionId: first.sessionId });
    await s.quiet();
    assert.equal((await s.frames()).length, 2, 'the old session is not acknowledged');

    await s.call('Page.screencastFrameAck', { sessionId: second.sessionId });
    await s.call('Page.stopScreencast');
    // The acknowledgement may have let one more frame out before the stop: count from there.
    await s.quiet();
    const stopped = (await s.frames()).length;
    assert.ok(stopped <= 3, `at most one frame after the last acknowledgement, got ${stopped}`);
    await s.quiet();
    assert.equal((await s.frames()).length, stopped, 'no frame after stopScreencast');
  } finally {
    await s.call('Page.stopScreencast');
  }
});

test('the screencast scales frames to maxWidth, and encodes them as asked', async () => {
  const s = await screencastServer();
  const width = await t.page.evaluate(() => innerWidth);
  try {
    await s.call('Page.startScreencast', { format: 'png', maxWidth: Math.round(width / 2) });
    const [png] = await s.waitForFrames(1);
    assert.ok(png);
    assert.equal(png.deviceWidth, width, 'the metadata has the size of the page');
    const scale = await t.page.evaluate(() => window.__screencast?.scales[0]);
    assert.ok(scale !== undefined && Math.abs(scale - Math.round(width / 2) / width) < 1e-9, String(scale));
    assert.ok(png.data.startsWith('iVBOR'), 'PNG');

    await s.call('Page.startScreencast', { format: 'jpeg', quality: 50 });
    const jpeg = (await s.waitForFrames(2))[1];
    assert.ok(jpeg?.data.startsWith('/9j/'), 'JPEG');
  } finally {
    await s.call('Page.stopScreencast');
  }
});

// Screenshots: ours renders the DOM with snapDOM, so only the size and coarse content of the
// image can match Chrome's. A page of its own: it is made long, scrolled and emulated.
test('captureScreenshot without snapDOM reports that it is not available', async () => {
  await assert.rejects(t.ours.send('Page.captureScreenshot', {}), /snapDOM is not configured/);
});

function isScreenshot(r: unknown): r is { data: string; approximate?: unknown } {
  return typeof r === 'object' && r !== null && 'data' in r && typeof r.data === 'string';
}

/** A page 2000 × 3000 CSS pixels with a red box at (10, 520), scrolled to (0, 500). */
async function screenshotPage() {
  assert.ok(env);
  const s = await openPage(env, []);
  await s.page.evaluate(() => {
    document.body.innerHTML = '';
    document.body.style.cssText = 'margin:0;width:2000px;height:3000px;background:#fff';
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:10px;top:520px;width:100px;height:50px;background:rgb(255,0,0)';
    document.body.append(box);
    scrollTo(0, 500);
  });
  const snapdom = env.baseUrl + '/packages/devtools-anywhere/dist/snapdom.js';
  /** Takes a screenshot with ours, with the real snapDOM. */
  const ours = async (params: object) => {
    const shot = await s.page.evaluate(
      (url, p) =>
        window.DevtoolsAnywhere.createCdpSession({ loadSnapdom: () => import(url) }).call('Page.captureScreenshot', p),
      snapdom,
      params
    );
    assert.ok(isScreenshot(shot), JSON.stringify(shot));
    return shot;
  };
  const chrome = (params: object) => s.chrome.send('Page.captureScreenshot', params);
  /** The size of a base64 image and the color at its center, decoded by the page. */
  const look = (data: string) =>
    s.page.evaluate(async d => {
      const img = new Image();
      img.src = 'data:image;base64,' + d;
      await img.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      const g = canvas.getContext('2d');
      if (!g) throw new Error('no 2d context');
      g.drawImage(img, 0, 0);
      const [r, gr, b] = g.getImageData(img.width >> 1, img.height >> 1, 1, 1).data;
      return { width: img.width, height: img.height, center: [r, gr, b] };
    }, data);
  return { s, ours, chrome, look };
}

test('captureScreenshot matches Chrome in size, at the viewport, the whole page and a clip', async () => {
  const { s, ours, chrome, look } = await screenshotPage();
  try {
    const clip = { x: 10, y: 520, width: 100, height: 50, scale: 1 };
    for (const params of [
      {},
      { captureBeyondViewport: true },
      { clip },
      { clip, captureBeyondViewport: true },
      { clip: { ...clip, scale: 2 } },
    ]) {
      const [a, b] = await Promise.all([ours(params), chrome(params)]);
      const [mine, theirs] = await Promise.all([look(a.data), look(b.data)]);
      assert.equal(mine.width, theirs.width, JSON.stringify(params));
      assert.equal(mine.height, theirs.height, JSON.stringify(params));
      // A clip is in page coordinates, with or without captureBeyondViewport: the red box.
      if ('clip' in params) assert.deepEqual(mine.center, theirs.center, JSON.stringify(params));
    }
    assert.deepEqual((await look((await ours({ clip })).data)).center, [255, 0, 0]);
  } finally {
    await s.page.close();
  }
});

test('captureScreenshot has device pixels, encodes as asked and says it is approximate', async () => {
  const { s, ours, chrome, look } = await screenshotPage();
  try {
    await s.chrome.send('Emulation.setDeviceMetricsOverride', {
      width: 400,
      height: 300,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const [a, b] = await Promise.all([ours({}), chrome({})]);
    assert.deepEqual(
      [(await look(a.data)).width, (await look(a.data)).height],
      [(await look(b.data)).width, (await look(b.data)).height]
    );
    assert.equal(a.approximate, true);
    assert.ok(a.data.startsWith('iVBOR'), 'PNG by default');
    assert.ok((await ours({ format: 'jpeg', quality: 50 })).data.startsWith('/9j/'), 'JPEG');
    assert.ok((await ours({ format: 'webp' })).data.startsWith('UklGR'), 'WebP');
  } finally {
    await s.page.close();
  }
});

test('captureScreenshot keeps a long page at full size while the canvas can hold it', async () => {
  const { s, ours, look } = await screenshotPage();
  try {
    await s.page.evaluate(() => (document.body.style.height = '20000px'));
    const { width, height } = await look((await ours({ captureBeyondViewport: true })).data);
    assert.deepEqual([width, height], [2000, 20000]);
  } finally {
    await s.page.close();
  }
});

test('captureScreenshot scales a page too large for a canvas down to fit', async () => {
  const { s, ours, look } = await screenshotPage();
  try {
    // 200000 pixels high, past the longest side a canvas can have (32767 in Chrome).
    await s.page.evaluate(() => (document.body.style.height = '200000px'));
    const { width, height } = await look((await ours({ captureBeyondViewport: true })).data);
    assert.ok(height <= 32767, `${width} × ${height}`);
    assert.ok(Math.abs(width / height - 2000 / 200000) < 0.001, `${width} × ${height}`);
  } finally {
    await s.page.close();
  }
});

test('getLayoutMetrics matches Chrome on a scrolled page', async () => {
  const { s } = await screenshotPage();
  try {
    const [ours, chrome] = await Promise.all([
      s.ours.send('Page.getLayoutMetrics'),
      s.chrome.send('Page.getLayoutMetrics'),
    ]);
    assert.deepEqual(ours, chrome);
  } finally {
    await s.page.close();
  }
});

test('getLayoutMetrics matches Chrome on a screen with a scale factor of 2', async () => {
  // The deprecated fields are in device pixels, the css* ones in CSS pixels.
  const hiDpi = await launch(['--force-device-scale-factor=2', '--window-size=800,600'], { defaultViewport: null });
  try {
    const s = await openPage(hiDpi, []);
    await s.page.evaluate(() => {
      document.body.style.cssText = 'margin:0;width:1500px;height:3000px';
      scrollTo(30, 500);
    });
    assert.equal(await s.page.evaluate(() => devicePixelRatio), 2);
    const [ours, chrome] = await Promise.all([
      s.ours.send('Page.getLayoutMetrics'),
      s.chrome.send('Page.getLayoutMetrics'),
    ]);
    assert.deepEqual(ours, chrome);
  } finally {
    await hiDpi.close();
  }
});

test('captureScreenshot draws again at half the size when drawing fails, not when loading does', async () => {
  const result = await t.page.evaluate(async () => {
    const scales: number[] = [];
    let loads = 0;
    const drawing = window.DevtoolsAnywhere.createCdpSession({
      loadSnapdom: async () => ({
        snapdom: async () => ({
          async toCanvas({ scale }) {
            scales.push(scale);
            // Too large to draw until a quarter of the size.
            if (scale > 0.25) throw new Error('canvas too large');
            return Object.assign(document.createElement('canvas'), { width: 10, height: 10 });
          },
        }),
      }),
    });
    await drawing.call('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 20000, height: 20000, scale: 1 } });
    const loading = window.DevtoolsAnywhere.createCdpSession({
      loadSnapdom: () => {
        loads++;
        return Promise.reject(new Error('offline'));
      },
    });
    const error = await loading
      .call('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 20000, height: 20000, scale: 1 } })
      .then(
        () => '',
        (e: unknown) => String(e)
      );
    return { scales, loads, error };
  });
  assert.deepEqual(result.scales, [1, 0.5, 0.25]);
  assert.equal(result.loads, 1);
  assert.match(result.error, /offline/);
});

test('Page.navigate with a frameId navigates that frame, not the page', async () => {
  await t.page.evaluate(
    child =>
      new Promise(resolve => {
        const frame = document.createElement('iframe');
        frame.id = 'navigated';
        frame.src = child;
        frame.onload = resolve;
        document.body.append(frame);
      }),
    CHILD
  );
  const top = await t.page.evaluate(() => location.href);
  // Absolute: Chrome checks the URL first, and rejects a relative one as invalid.
  const url = new URL(OTHER, top).href;
  const [ours, chrome] = await Promise.all(
    [t.ours, t.chrome].map(async side => {
      const { frameTree } = await side.send('Page.getFrameTree');
      const child = frameTree.childFrames?.find(c => c.frame.url.endsWith(CHILD));
      assert.ok(child);
      await assert.rejects(side.send('Page.navigate', { url, frameId: 'nope' }), /No frame with given id found/);
      await assert.rejects(
        side.send('Page.navigate', { url: OTHER, frameId: 'nope' }),
        /Cannot navigate to invalid URL/
      );
      const res = await side.send('Page.navigate', { url, frameId: child.frame.id });
      return res.frameId === child.frame.id;
    })
  );
  assert.deepEqual([ours, chrome], [true, true]);
  await t.page.waitForFunction(
    other => document.querySelector<HTMLIFrameElement>('iframe#navigated')?.contentDocument?.URL.endsWith(other),
    {},
    OTHER
  );
  assert.equal(await t.page.evaluate(() => location.href), top);
});

test('captureScreenshot is filtered by an emulated vision deficiency, as in Chrome', async () => {
  const { s, ours, chrome, look } = await screenshotPage();
  try {
    const clip = { x: 10, y: 520, width: 100, height: 50, scale: 1 };
    const type = 'deuteranopia';
    await s.chrome.send('Emulation.setEmulatedVisionDeficiency', { type });
    const theirs = await look((await chrome({ clip })).data);
    await s.chrome.send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
    await s.ours.send('Emulation.setEmulatedVisionDeficiency', { type });
    const mine = await look((await ours({ clip })).data);
    await s.ours.send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
    assert.notDeepEqual(theirs.center, [255, 0, 0]);
    assert.ok(
      mine.center.every((v, i) => Math.abs((v ?? NaN) - (theirs.center[i] ?? 0)) <= 2),
      `ours ${JSON.stringify(mine.center)}, Chrome's ${JSON.stringify(theirs.center)}`
    );
  } finally {
    await s.page.close();
  }
});

for (const [scale, dpr] of [
  [2, 1],
  [1, 2],
] as const)
  test(`captureScreenshot blurs as Chrome does at clip scale ${scale}, devicePixelRatio ${dpr}`, async () => {
    const { s, ours, chrome } = await screenshotPage();
    if (dpr !== 1) {
      const { width, height } = s.page.viewport() ?? { width: 800, height: 600 };
      await s.page.setViewport({ width, height, deviceScaleFactor: dpr });
      await s.page.evaluate(() => scrollTo(0, 500));
    }
    /** The green channel across the box's right edge (CSS x 110), at y 545. */
    const row = (data: string) =>
      s.page.evaluate(async d => {
        const img = new Image();
        img.src = 'data:image;base64,' + d;
        await img.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        const g = canvas.getContext('2d');
        if (!g) throw new Error('no 2d context');
        g.drawImage(img, 0, 0);
        const y = img.height >> 1;
        return Array.from(g.getImageData(0, y, img.width, 1).data).filter((_, i) => i % 4 === 1);
      }, data);
    try {
      const clip = { x: 100, y: 540, width: 20, height: 10, scale };
      await s.chrome.send('Emulation.setEmulatedVisionDeficiency', { type: 'blurredVision' });
      const theirs = await row((await chrome({ clip })).data);
      await s.chrome.send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
      await s.ours.send('Emulation.setEmulatedVisionDeficiency', { type: 'blurredVision' });
      const mine = await row((await ours({ clip })).data);
      await s.ours.send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
      // Away from the image's own edges, where the two fade differently.
      const inner = (r: number[]) => r.slice(10, 30);
      assert.ok(
        inner(mine).every((v, i) => Math.abs(v - (inner(theirs)[i] ?? 0)) <= 6),
        `ours ${JSON.stringify(inner(mine))}, Chrome's ${JSON.stringify(inner(theirs))}`
      );
      assert.ok(
        inner(theirs).some(v => v > 10 && v < 245),
        'the edge is blurred'
      );
    } finally {
      await s.page.close();
    }
  });
