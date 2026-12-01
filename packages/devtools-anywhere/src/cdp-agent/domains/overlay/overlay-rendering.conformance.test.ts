import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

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

// The Rendering panel's switches (OverlayModel#wireAgentToSettings): paint flashing, ad
// highlights, layer borders and scrolling performance issues.
const COMMANDS = [
  ['Overlay.setShowPaintRects', 'result'],
  ['Overlay.setShowAdHighlights', 'show'],
  ['Overlay.setShowDebugBorders', 'show'],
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
  'Overlay.setShowScrollBottleneckRects': 'what scrolls on the main thread is known to the browser only',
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
