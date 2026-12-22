// Waits by order rather than by time, for tests to say that something did not come, or that all of it did.
import type { Side, TestPage } from './conformance.ts';

/**
 * What `read` gives once it gives something, asked again until then; past 5s, fails with `what` was
 * waited for and what `last` says was there instead.
 */
export async function until<T>(
  read: () => Promise<T | undefined | false> | T | undefined | false,
  what: string,
  last?: () => unknown
): Promise<T> {
  for (const start = Date.now(); ; await new Promise(r => setTimeout(r, 20))) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - start > 5000)
      throw new Error(`timed out waiting for ${what}${last ? `; last: ${JSON.stringify(await last())}` : ''}`);
  }
}

/**
 * Lets the page run a few frames, then makes a round trip to each of `sides`. What the page and the commands
 * did before has been reported by then: Chrome tells of style sheets and styles when a frame updates the
 * styles, ours in the page's microtasks and frames, and a command's reply comes after the events sent before it.
 * With `ms`, a timer of the page as long runs between the frames: for events held back by timers of that
 * length at most, which were set before it and so run before it, however late the page is.
 *
 * The page must be in the front: one in the background draws no frames.
 */
export async function settled(t: TestPage, sides: Side[] = [t.chrome, t.ours], ms = 0): Promise<void> {
  await t.page.evaluate(async ms => {
    const frames = async () => {
      for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(r));
    };
    await frames();
    if (!ms) return;
    await new Promise(r => setTimeout(r, ms));
    await frames();
  }, ms);
  // A command that changes nothing on either side.
  for (const side of sides) await side.send('Animation.getPlaybackRate');
}
