// The overlays and the embedded panel: as in Chrome, whose DevTools window is not under its
// overlays, the panel stays above them (top-layer.ts), also when the page opens top-layer elements
// later or a vision deficiency is emulated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Frame, Page } from 'puppeteer-core';
import { launch, setUpAndTearDown } from '../support/browser.ts';
import type { Env } from '../support/browser.ts';
import { WAIT_LIMIT } from '../../packages/devtools-anywhere/test-support/until.ts';

let env: Env | undefined;
let page: Page;
let frontend: Frame;

const RED = 'rgb(200, 40, 40)';

setUpAndTearDown(
  async () => {
    env = await launch();
    page = await env.browser.newPage();
    await page.setViewport({ width: 800, height: 600 });
    await page.goto(env.baseUrl + '/tests/e2e/pages/probe/zero-config.html');
    await page.waitForFunction(() => {
      const panel = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.panel');
      return !!panel && getComputedStyle(panel).display !== 'none';
    });
    for (let start = Date.now(); ;) {
      const found = page.frames().find(f => f.url().includes('fake-frontend.html'));
      if (found && (await found.evaluate(() => document.readyState === 'complete'))) {
        frontend = found;
        break;
      }
      assert.ok(Date.now() - start < WAIT_LIMIT, 'the fake frontend');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    // The same color on both sides, so that an overlay over either shows.
    await page.evaluate(red => {
      document.documentElement.style.background = red;
      document.body.insertAdjacentHTML(
        'beforeend',
        `<div id="pop" popover="manual" style="inset:0 auto auto 0;width:100px;height:100px;margin:0;border:0;background:${red}"></div>`
      );
    }, RED);
    await frontend.evaluate(red => {
      document.documentElement.style.background = red;
      document.body.insertAdjacentHTML('beforeend', '<input id="input" style="position:fixed;right:0;bottom:0">');
    }, RED);
  },
  () => env?.close()
);

let nextId = 1000;

/** Sends a CDP command from the fake frontend, as the real one does, and waits for its answer. */
async function send(method: string, params: object) {
  const id = nextId++;
  await frontend.evaluate(
    (id, method, params) => parent.postMessage(JSON.stringify({ id, method, params }), '*'),
    id,
    method,
    params
  );
  const answer = await frontend.waitForFunction(
    id => (Reflect.get(window, 'received') as { id?: number }[]).find(m => m.id === id),
    {},
    id
  );
  assert.equal(JSON.stringify(await answer.jsonValue()).includes('"error"'), false);
}

/** The page's color at (x, y), and the panel's at the middle of its frame. */
async function colors() {
  const box = await page.evaluate(() => {
    const frame = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('iframe');
    const r = frame?.getBoundingClientRect();
    return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  });
  assert.ok(box);
  const shot = await page.screenshot({ encoding: 'base64' });
  return page.evaluate(
    async (data, box) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = new OffscreenCanvas(img.width, img.height);
      const g = canvas.getContext('2d');
      g?.drawImage(img, 0, 0);
      const at = (x: number, y: number) => Array.from(g?.getImageData(x, y, 1, 1).data ?? []);
      return { page: at(40, 40), panel: at(box.x, box.y) };
    },
    shot,
    box
  );
}

const waitFrames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

test('a highlight over the whole page stays under the panel, also over a popover the page opens later', async () => {
  const plain = await colors();
  assert.deepEqual(plain.page, plain.panel);
  await send('Overlay.enable', {});
  await send('Overlay.highlightRect', { x: 0, y: 0, width: 800, height: 600, color: { r: 0, g: 160, b: 0, a: 1 } });
  try {
    await waitFrames();
    const seen = await colors();
    assert.deepEqual(seen.page, [0, 160, 0, 255], 'the page is under the highlight');
    assert.deepEqual(seen.panel, plain.panel, 'the panel is above it');
    await page.evaluate(() => document.getElementById('pop')?.showPopover());
    await waitFrames();
    const later = await colors();
    assert.deepEqual(later.page, seen.page, 'the popover is under the highlight');
    assert.deepEqual(later.panel, plain.panel, 'the panel is above it still');
  } finally {
    await page.evaluate(() => document.getElementById('pop')?.hidePopover());
    await send('Overlay.hideHighlight', {});
    await waitFrames();
  }
  assert.deepEqual(await colors(), plain);
});

test('a highlight goes over the vision deficiency mask, and the panel over both', async () => {
  const plain = await colors();
  await send('Emulation.setEmulatedVisionDeficiency', { type: 'achromatopsia' });
  await send('Overlay.enable', {});
  await send('Overlay.highlightRect', { x: 0, y: 0, width: 800, height: 600, color: { r: 0, g: 160, b: 0, a: 1 } });
  try {
    await page.evaluate(() => document.getElementById('pop')?.showPopover());
    await waitFrames();
    const seen = await colors();
    // As in Chrome, whose overlays the emulation does not filter.
    assert.deepEqual(seen.page, [0, 160, 0, 255], 'the highlight is not filtered');
    assert.deepEqual(seen.panel, plain.panel, 'the panel is above both');
  } finally {
    await page.evaluate(() => document.getElementById('pop')?.hidePopover());
    await send('Overlay.hideHighlight', {});
    await send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
  }
});
