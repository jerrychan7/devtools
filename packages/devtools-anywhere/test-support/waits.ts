// Waits of the conformance tests that a slow machine does not outrun: for a state, for frames of the
// page, for input or events to be through. None sleeps for a time to be long enough.
import type { Page } from 'puppeteer-core';
import type { EventName, TestPage } from './conformance.ts';
import { until } from './until.ts';

export { until };

/**
 * Lets the page run `count` frames, then the timers of no delay queued by then. What the page or
 * the browser does within some frames is done by then, however long a busy machine takes for one.
 */
export async function frames(page: Pick<Page, 'evaluate'>, count: number): Promise<void> {
  const ran = await page.evaluate(
    count =>
      new Promise<number>(resolve => {
        let done = 0;
        const limit = setTimeout(() => resolve(done), 20_000);
        requestAnimationFrame(function frame() {
          if (++done < count) return void requestAnimationFrame(frame);
          clearTimeout(limit);
          setTimeout(() => resolve(done));
        });
      }),
    count
  );
  if (ran < count) throw new Error(`timed out after 20 s waiting for ${count} frames of the page, ${ran} ran`);
}

/**
 * Lets the page run `count` frames, then makes a round trip on Chrome's session: the events Chrome
 * sent it by then have arrived (ours are kept in the page). For events that should not come.
 */
export async function eventsOfFrames(t: TestPage, count: number): Promise<void> {
  await frames(t.page, count);
  await t.chrome.send('Runtime.evaluate', { expression: '0' });
}

/** The key of {@link inputFence}, which a page's recorder of key events leaves out. */
export const FENCE_KEY = 'F20';

/**
 * Has Chrome release a key and waits for its answer, given once the page's main thread has handled
 * it: input is handled in order, so what was sent before, a wheel answered earlier included, has
 * reached the page.
 */
export const inputFence = (t: TestPage) =>
  t.chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: FENCE_KEY, code: FENCE_KEY });

/**
 * Another client of Chrome and of our agent in the page, with the Page domain enabled: once both
 * have been told of an event, one the tested clients were to be told of too has reached them.
 */
export async function pageWitness(t: TestPage, event: EventName & `Page.${string}`) {
  const chrome = await t.page.createCDPSession();
  let chromeTold = 0;
  chrome.on(event as 'Page.frameDetached', () => chromeTold++);
  await chrome.send('Page.enable');
  const ours = await t.page.evaluateHandle(async event => {
    const session = window.DevtoolsAnywhere.createCdpSession();
    const witness = { session, told: 0 };
    session.onMessage(m => {
      if (JSON.parse(m).method === event) witness.told++;
    });
    await session.call('Page.enable', {});
    return witness;
  }, event);
  return {
    /** Waits until both were told, and what Chrome sent the tested client by then has arrived. */
    async told() {
      await until(
        async () => ({ chrome: chromeTold, ours: await ours.evaluate(w => w.told) }),
        n => n.chrome > 0 && n.ours > 0,
        `the witnesses to be told of ${event}`
      );
      await eventsOfFrames(t, 1);
    },
    async close() {
      await ours.evaluate(w => w.session.reset());
      await ours.dispose();
      await chrome.detach();
    },
  };
}
