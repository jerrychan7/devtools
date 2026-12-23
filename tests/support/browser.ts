// Launches headless Chrome with the repository's static server, for the tests that drive pages.
import { after, before } from 'node:test';
import puppeteer, { type Browser, type Frame, type Page } from 'puppeteer-core';
import { startServer } from '../../playground/server.ts';
import { chromePath } from './chrome-path.ts';
import { WAIT_LIMIT } from '../../packages/devtools-anywhere/test-support/until.ts';

const CHROME = chromePath();

/** How long closing Chrome may take: Browser.close itself is bounded by `protocolTimeout`. */
const CLOSE_TIMEOUT = 45_000;

export interface Env {
  baseUrl: string;
  browser: Browser;
  close(): Promise<void>;
}

/**
 * When the machine is short of memory, Chrome drops the pages of its back/forward cache
 * (CacheLimitPrunedOnCriticalMemoryPressure), and keeps none until the pressure ends. Without this feature it does
 * not react to it (Chrome 159, back_forward_cache_impl.cc). Memory.setPressureNotificationsSuppressed is not enough:
 * it holds the level there was, critical too.
 */
const KEEP_BFCACHE = '--disable-features=BFCachePerformanceManagerPolicy';

/**
 * `args` are extra Chrome flags, e.g. to turn on an experimental feature. `defaultViewport: null`
 * leaves pages the window's size and the screen's scale factor, rather than Puppeteer's 800 × 600
 * at 1.
 */
export async function launch(
  args: string[] = [],
  options: { defaultViewport?: null; ignoreDefaultArgs?: string[] } = {}
): Promise<Env> {
  const server = await startServer(0);
  let browser: Browser;
  try {
    // A call that hangs fails after 30s rather than Puppeteer's default 180s.
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      // A new array: Puppeteer takes the features out of the one it is given.
      args: [...args, KEEP_BFCACHE],
      protocolTimeout: WAIT_LIMIT,
      ...options,
    });
  } catch (e) {
    // Otherwise the listening server keeps the worker alive and hides the launch error.
    server.close();
    throw e;
  }
  return {
    baseUrl: server.url,
    browser,
    async close() {
      const child = browser.process();
      // Puppeteer's close() sends Browser.close, then waits for the process to exit with no time
      // limit: a Chrome that never exits would hold the test file forever. Past the limit, Chrome
      // is killed and the hook fails, saying so.
      let timer: NodeJS.Timeout | undefined;
      const closed = await Promise.race([
        browser.close().then(() => true),
        new Promise<false>(r => (timer = setTimeout(() => r(false), CLOSE_TIMEOUT))),
      ]).finally(() => clearTimeout(timer));
      if (!closed) {
        child?.kill('SIGKILL');
        for (const stream of child?.stdio ?? []) stream?.destroy();
        server.close();
        throw new Error(`Chrome (pid ${child?.pid}) had not exited ${CLOSE_TIMEOUT}ms after browser.close(): killed`);
      }
      // Chrome's crashpad handler and the GoogleUpdater it wakes inherit its stdout and stderr and
      // outlive it by minutes; until they exit, the ends Puppeteer reads keep this process alive.
      for (const stream of child?.stdio ?? []) stream?.destroy();
      server.close();
    },
  };
}

/**
 * Registers `setUp` as a `before` hook and `tearDown` as an `after` hook of the current suite (the
 * file, or the enclosing `describe`), with `tearDown` waiting for `setUp` to finish first.
 *
 * node:test (v24) runs `after` without waiting for an async `before` when --test-name-pattern
 * matches none of the suite's tests. With the plain pair `before(async () => { env = await
 * launch(); })` and `after(() => env?.close())`, `after` sees no `env` yet, and the Chrome (or
 * server) `before` goes on to start is never closed: the process hangs until it times out. Here
 * `after` awaits the promise `before` returned, ignoring its error (the hook already reports it),
 * then tears down whatever was started.
 */
export function setUpAndTearDown(setUp: () => Promise<unknown>, tearDown: () => unknown): void {
  let started: Promise<unknown> | undefined;
  before(() => (started = setUp()));
  after(async () => {
    await started?.catch(() => {});
    await tearDown();
  });
}

/** Waits until `page` has run `count` animation frames. It must be in front: one behind another runs none. */
export const drawn = (page: Page | Frame, count = 2): Promise<void> =>
  page.evaluate(async count => {
    for (let i = 0; i < count; i++) await new Promise(resolve => requestAnimationFrame(resolve));
  }, count);

/**
 * Sends a request from the DevTools frontend in the panel's iframe to its element (embedder.ts),
 * as the frontend does on the user's behalf: its dock side menu, its close button, its lock
 * button (`keep-open`).
 */
export async function frontendRequest(page: Page, request: object): Promise<void> {
  const frame = await page.waitForFrame(
    frame => frame.parentFrame() === page.mainFrame() && /frontend/.test(frame.url())
  );
  await frame.evaluate(request => parent.postMessage({ devtoolsAnywhere: request }, '*'), request);
}

/** Chooses a dock side as the user does, from DevTools' main menu. */
export const chooseDockSide = (page: Page, side: string) => frontendRequest(page, { type: 'dock', side });

/** Whether the user sees DevTools: the panel of the page's <devtools-anywhere> is shown. */
export const devtoolsShown = (page: Page) =>
  page.evaluate(() => {
    const panel = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.panel');
    return !!panel && getComputedStyle(panel).display !== 'none';
  });

/** Clicks the F12 button, as the user does to open DevTools; in shell mode, in the page iframe's `frame`. */
export async function clickF12(page: Page | Frame): Promise<void> {
  const handle = await page.waitForFunction(() => {
    const button = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.toggler');
    return button instanceof HTMLElement && getComputedStyle(button).display !== 'none' ? button : null;
  });
  await page.evaluate(button => button instanceof HTMLElement && button.click(), handle);
}
