// Opens the DevTools frontend built from the official sources (packages/devtools-frontend)
// against the in-page CDP agent, with what its tests share: tests/e2e/real-frontend.test.ts and
// tests/e2e/animations-frontend.test.ts.
import { existsSync } from 'node:fs';
import type { Frame, Page } from 'puppeteer-core';
import { launch, setUpAndTearDown } from './browser.ts';

export { setUpAndTearDown };
import type { Env } from './browser.ts';
import { PAGE_WAIT_LIMIT, WAIT_LIMIT } from '../../packages/devtools-anywhere/test-support/until.ts';

export const built = existsSync(new URL('../../packages/devtools-frontend/dist/anywhere_app.html', import.meta.url));
export const skip = built ? false : 'run `pnpm --filter @devtools-anywhere/devtools-frontend build:frontend` first';

/**
 * Calls `get` until it gives something truthy, which is returned. An error it throws counts as not
 * yet. Timing out reports `get` itself, what it last gave and the last error it threw.
 */
export async function waitFor<T>(get: () => T | Promise<T>, timeout = WAIT_LIMIT): Promise<NonNullable<T>> {
  const start = Date.now();
  let error: unknown;
  for (;;) {
    let last: string;
    try {
      const value = await get();
      if (value) return value;
      last = `last gave ${JSON.stringify(value) ?? 'undefined'}`;
    } catch (e) {
      error = e;
      last = 'last threw';
    }
    if (Date.now() - start > timeout) {
      const waited = get.toString().replace(/\s+/g, ' ').slice(0, 300);
      const thrown =
        error === undefined ? '' : `; last error: ${error instanceof Error ? error.message : String(error)}`;
      throw new Error(`timed out after ${timeout} ms waiting for ${waited}; ${last}${thrown}`, { cause: error });
    }
    await new Promise(r => setTimeout(r, 100));
  }
}

/**
 * Commands the frontend always has under way, however long it is left: no sign that it has work to
 * finish. CSS.takeComputedStyleUpdates is answered only once the page changes, and then sent again.
 */
const ENDLESS = ['CSS.takeComputedStyleUpdates'];

/**
 * Records, in the frontend's frame, the commands it posts its embedder and those not answered yet:
 * what `idle` goes by. Those of ENDLESS are only in `sent`.
 */
const recordCommands = (frontend: Frame) =>
  frontend.evaluate(endless => {
    if (window.__commands) return;
    const commands = (window.__commands = {
      sent: [] as string[],
      pending: new Map<number, string>(),
      /** How many of `sent` are not endless. */
      work: 0,
      fence: 0,
    });
    parent.addEventListener('message', e => {
      if (e.source !== window) return;
      const fence: unknown = Reflect.get(Object(e.data), '__fence');
      if (typeof fence === 'number') commands.fence = fence;
      if (typeof e.data !== 'string') return;
      const { id, method }: { id: number; method: string } = JSON.parse(e.data);
      commands.sent.push(method);
      if (endless.includes(method)) return;
      commands.work++;
      commands.pending.set(id, method);
    });
    addEventListener('message', e => {
      if (typeof e.data === 'string') commands.pending.delete(JSON.parse(e.data).id);
    });
  }, ENDLESS);

/** The methods of the commands the frontend has sent since openRealFrontend gave it. */
export const sentCommands = (frontend: Frame) => frontend.evaluate(() => window.__commands?.sent ?? []);

/**
 * Waits until the frontend has nothing left to do: each command it sent is answered (but for
 * those of ENDLESS), what it posted its embedder has arrived, and two frames on it has sent no more.
 */
export async function idle(frontend: Frame, timeout = PAGE_WAIT_LIMIT): Promise<void> {
  await recordCommands(frontend);
  const left = await frontend.evaluate(async timeout => {
    const commands = window.__commands;
    if (!commands) return 'no record of its commands';
    for (const start = performance.now(); ;) {
      const before = commands.work;
      for (let i = 0; i < 2; i++) await new Promise(resolve => requestAnimationFrame(resolve));
      // A task after them, and its own message after all it has posted.
      await new Promise<void>(resolve => {
        const fence = commands.fence + 1;
        const seen = (e: MessageEvent) => {
          if (e.source !== window || Reflect.get(Object(e.data), '__fence') !== fence) return;
          parent.removeEventListener('message', seen);
          resolve();
        };
        parent.addEventListener('message', seen);
        parent.postMessage({ __fence: fence }, '*');
      });
      if (commands.pending.size === 0 && commands.work === before) return null;
      if (performance.now() - start > timeout)
        return `unanswered: ${[...commands.pending.values()].join(', ') || 'none'}; last sent: ${commands.sent.slice(-10).join(', ')}`;
    }
  }, timeout);
  if (left) throw new Error(`the frontend did not come to rest; ${left}`);
}

/** Helpers on the frontend `get` gives (the toolbar test changes it when the page reloads). */
export function frontendHelpers(get: () => Frame) {
  /** Text of the frontend, including shadow DOM. */
  const text = () =>
    get().evaluate(() => {
      const parts: (string | null)[] = [];
      const walk = (root: Document | ShadowRoot) => {
        parts.push(root === document ? document.documentElement.textContent : root.textContent);
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
      };
      walk(document);
      return parts.join('\n');
    });

  /** Shows a view by its id, in the drawer for the drawer's views, as the command menu does. */
  const showView = (id: string) =>
    get().evaluate(async id => {
      const { ViewManager }: { ViewManager: { ViewManager: { instance(): { showView(id: string): Promise<void> } } } } =
        await (
          await import(document.querySelector<HTMLScriptElement>('script[type=module]')?.src ?? '')
        ).modules['ui/legacy/legacy.js']();
      await ViewManager.ViewManager.instance().showView(id);
    }, id);

  /** How many elements of the frontend match `selector`, including in shadow DOM. */
  const count = (selector: string) =>
    get().evaluate(selector => {
      let n = 0;
      const walk = (root: Document | ShadowRoot) => {
        n += root.querySelectorAll(selector).length;
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
      };
      walk(document);
      return n;
    }, selector);

  /** Text of the frontend's text nodes, one per line, without its style sheets. */
  const shownText = () =>
    get().evaluate(() => {
      const lines: string[] = [];
      const walk = (root: Document | ShadowRoot) => {
        for (const el of root.querySelectorAll('*:not(style):not(script)'))
          for (const node of el.childNodes) if (node instanceof Text && node.data.trim()) lines.push(node.data.trim());
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
      };
      walk(document);
      return lines;
    });

  /** Clicks the `index`th match of `selector` in the frontend, shadow DOM included (-1: the last). */
  const clickNth = (selector: string, index: number) =>
    get().evaluate(
      (selector, index) => {
        const all: Element[] = [];
        const walk = (root: Document | ShadowRoot) => {
          all.push(...root.querySelectorAll(selector));
          for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
        };
        walk(document);
        const hit = all.at(index);
        if (hit instanceof HTMLElement) hit.click();
        return !!hit;
      },
      selector,
      index
    );
  return { text, showView, count, shownText, clickNth };
}

/**
 * Launches Chrome, opens tests/e2e/pages/inspect/real-frontend.html with the frontend embedded, and waits
 * until the frontend can show a view. Uncaught errors in the frontend go to `errors`.
 */
export async function openRealFrontend(errors: string[]): Promise<{ env: Env; page: Page; frontend: Frame }> {
  const env = await launch();
  // The caller only gets `env` back on success: if the frontend never comes up, close it here.
  try {
    const page = await env.browser.newPage();
    page.on('pageerror', error => errors.push(error instanceof Error ? error.message : String(error)));
    // Tall enough for the Network panel to render its rows below the overview.
    await page.setViewport({ width: 1000, height: 1600 });
    await page.goto(env.baseUrl + '/tests/e2e/pages/inspect/real-frontend.html');
    const frontend = await waitFor(() =>
      page.frames().find(f => new URL(f.url()).pathname.endsWith('/anywhere_app.html'))
    );
    await recordCommands(frontend);
    // The frontend registers its locale data while it starts: until then showing a view throws "No
    // locale data registered for 'en-US'". Waiting here lets any test run alone (--test-name-pattern).
    const { showView } = frontendHelpers(() => frontend);
    await waitFor(async () => {
      await showView('elements');
      return true;
    });
    return { env, page, frontend };
  } catch (e) {
    await env.close();
    throw e;
  }
}
