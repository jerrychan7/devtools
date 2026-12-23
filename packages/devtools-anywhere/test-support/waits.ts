// Waits of the conformance tests that a slow machine does not outrun: for a state, for frames of the
// page, for input or events to be through. None sleeps for a time to be long enough.
import type { Page } from 'puppeteer-core';
import type { EventName, Side, TestPage } from './conformance.ts';
import { PAGE_WAIT_LIMIT, until } from './until.ts';

export { until };

/**
 * Lets the page run `count` frames, then the timers of no delay queued by then. What the page or
 * the browser does within some frames is done by then, however long a busy machine takes for one.
 */
export async function frames(page: Pick<Page, 'evaluate'>, count: number): Promise<void> {
  const ran = await page.evaluate(
    (count, timeout) =>
      new Promise<number>(resolve => {
        let done = 0;
        const limit = setTimeout(() => resolve(done), timeout);
        requestAnimationFrame(function frame() {
          if (++done < count) return void requestAnimationFrame(frame);
          clearTimeout(limit);
          setTimeout(() => resolve(done));
        });
      }),
    count,
    PAGE_WAIT_LIMIT
  );
  if (ran < count)
    throw new Error(`timed out after ${PAGE_WAIT_LIMIT} ms waiting for ${count} frames of the page, ${ran} ran`);
}

/**
 * Lets the page run `count` frames, 3 by default, then makes a round trip to each of `sides`, both by
 * default. What the page and the commands did before has been reported by then: Chrome tells of style
 * sheets and styles when a frame updates the styles, ours in the page's microtasks and frames, and a
 * command's reply comes after the events sent before it. For events that should not come.
 *
 * With `ms`, a timer of the page as long runs next, then as many frames again: for events held back by
 * timers of that length at most, which were set before it and so run before it, however late the page is.
 *
 * The page must be in the front: one in the background draws no frames.
 */
export async function settled(
  t: TestPage,
  { sides = [t.chrome, t.ours], count = 3, ms = 0 }: { sides?: Side[]; count?: number; ms?: number } = {}
): Promise<void> {
  await frames(t.page, count);
  if (ms) {
    await t.page.evaluate(ms => new Promise(r => setTimeout(r, ms)), ms);
    await frames(t.page, count);
  }
  // A command that changes nothing on either side.
  for (const side of sides) await side.send('Animation.getPlaybackRate');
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
      await settled(t, { sides: [t.chrome], count: 1 });
    },
    async close() {
      await ours.evaluate(w => w.session.reset());
      await ours.dispose();
      await chrome.detach();
    },
  };
}
