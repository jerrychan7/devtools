// The two sides compared by the end-to-end tests of sandboxed iframes merged into the parent's
// agent: Chrome, and our agent in the same pages (frame-link-parent.html, its data-frame-origins
// naming `sandboxed`, holding sandboxed-child.html in an iframe sandboxed without
// allow-same-origin, on the parent's origin, both with the probe). Chrome keeps such an iframe in
// the page's target, with no child target: so does the merge. In the style of oopif-sides.ts.
import type { Page } from 'puppeteer-core';
import type { Env } from '../../../../tests/support/browser.ts';
import { FRONTEND_ENABLES, fixtureUrl, OopifPage, settle } from './oopif.ts';
import { get, oursFence, type Received } from './oopif-sides.ts';

export { get, type Received };

/** One side of the comparison: the page's own session, as the frontend sets it up. */
export interface MergedSide {
  /** A command's result, or its error's message, on the page's session. */
  send(method: string, params?: object): Promise<Record<string, unknown> | string>;
  /** The events the page's session got. */
  events(): Promise<Received[]>;
  close(): Promise<void> | void;
  /** A mouse event the browser itself dispatches (Chrome's Input.dispatchMouseEvent), whichever side. */
  mouse(params: object): Promise<void>;
  /** A PNG of the page as the browser paints it, overlays included. */
  screenshot(): Promise<Uint8Array>;
}

/**
 * Which child page the iframe shows (a file of test-support/frames/, sandboxed-child.html by
 * default), and the page's viewport, set before it loads (the browser's default if none).
 */
export interface MergedOptions {
  child?: string;
  /** The iframe's CSS zoom, if any. */
  zoom?: string;
  viewport?: { width: number; height: number };
}

/**
 * The pages compared: the parent on localhost trusting `frameOrigins` (`sandboxed` by default),
 * its iframe sandboxed (`allow-scripts`) showing sandboxed-child.html, of the parent's origin,
 * which trusts the parent.
 */
export function mergedUrl(
  env: Env,
  { frameOrigins = 'sandboxed', child = 'sandboxed-child.html', zoom = '' } = {}
): string {
  const childUrl = new URL(fixtureUrl(env, `frames/${child}`));
  childUrl.searchParams.set('parentOrigins', new URL(fixtureUrl(env, '')).origin);
  const parentUrl = new URL(fixtureUrl(env, 'frames/frame-link-parent.html'));
  parentUrl.searchParams.set('frameOrigins', frameOrigins);
  parentUrl.searchParams.set('sandbox', 'allow-scripts');
  parentUrl.searchParams.set('child', childUrl.href);
  if (zoom) parentUrl.searchParams.set('zoom', zoom);
  return parentUrl.href;
}

/** Chrome, through OopifPage: the page's session set up as the frontend does, auto-attach on. */
export async function chromeSide(env: Env, { child, viewport, zoom }: MergedOptions = {}): Promise<MergedSide> {
  const page = await OopifPage.open(env, mergedUrl(env, { child, zoom }), { viewport });
  await page.orClose(() => page.settle());
  return {
    send: (method, params = {}) =>
      // Any method: the comparison reads the replies loosely.
      Reflect.apply(page.cdp.send, page.cdp, [method, params, page.sessionId]).then(
        (result: unknown) => ({ ...Object(result) }),
        (e: unknown) => String(e instanceof Error ? e.message : e).replace(`${method}: `, '')
      ),
    events: async () => page.cdp.log.filter(e => e.sessionId === page.sessionId).map(e => ({ ...e, sessionId: '' })),
    close: () => page.close(),
    mouse: async params => {
      await page.cdp.send('Input.dispatchMouseEvent', params as never, page.sessionId);
    },
    screenshot: async () => {
      const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
      return new Uint8Array(Buffer.from(data, 'base64'));
    },
  };
}

/**
 * Our agent in the parent page, with a flatten client in the page set up as the frontend sets up
 * a page, once the sandboxed iframe is merged.
 */
export async function oursSide(env: Env, { child, viewport, zoom }: MergedOptions = {}): Promise<MergedSide> {
  const page: Page = await env.browser.newPage();
  if (viewport) await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
  await page.goto(mergedUrl(env, { child, zoom }));
  await page.waitForFunction(() => 'DevtoolsAnywhere' in window);
  await page.waitForFunction(() => [...window.__devtoolsAnywhereTest.mergedFrames.frames()].length > 0, {
    timeout: 5000,
    polling: 50,
  });
  await page.evaluate(() => {
    const session = window.DevtoolsAnywhere.createCdpSession();
    const log: Record<string, unknown>[] = [];
    const pending = new Map<number, (reply: Record<string, unknown>) => void>();
    let seq = 0;
    const send = (method: string, params: object = {}) =>
      new Promise<Record<string, unknown>>(resolve => {
        const id = ++seq;
        pending.set(id, resolve);
        void session.dispatch(JSON.stringify({ id, method, params }));
      });
    session.onMessage(message => {
      const parsed: Record<string, unknown> = { ...Object(JSON.parse(message)) };
      const id = parsed['id'];
      if (typeof id === 'number') return pending.get(id)?.(parsed);
      log.push(parsed);
    });
    window.__client = { log, send };
  });
  const send: MergedSide['send'] = async (method, params = {}) => {
    const reply = await page.evaluate((m, p) => window.__client?.send(m, p), method, params);
    const error = get(reply, 'error');
    return error === undefined ? { ...Object(get(reply, 'result')) } : String(get(error, 'message'));
  };
  const events = async (): Promise<Received[]> =>
    (await page.evaluate(() => window.__client?.log ?? [])).map(m => ({
      sessionId: String(m['sessionId'] ?? ''),
      method: String(m['method']),
      params: { ...Object(m['params']) },
    }));
  for (const method of FRONTEND_ENABLES) await send(method);
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await settle(
    events,
    () => oursFence(page),
    async () => {
      // The merged iframe's agent answers on its own: its context comes last of what Runtime.enable brings.
      const tree = get(await send('Page.getFrameTree'), 'frameTree');
      const children = get(tree, 'childFrames');
      if (!Array.isArray(children)) return "the iframe in the page's frame tree";
      const contexts = (await events())
        .filter(e => e.method === 'Runtime.executionContextCreated')
        .map(e => get(get(e.params['context'], 'auxData'), 'frameId'));
      return children.every(c => contexts.includes(get(get(c, 'frame'), 'id')))
        ? undefined
        : "the iframe's execution context";
    }
  );
  return {
    send,
    events,
    close: () => page.close(),
    // Puppeteer's mouse, which keeps the buttons held between events as a user's does.
    mouse: async params => {
      const type = get(params, 'type');
      const [x, y] = [Number(get(params, 'x')), Number(get(params, 'y'))];
      await page.mouse.move(x, y);
      if (type === 'mousePressed') await page.mouse.down();
      if (type === 'mouseReleased') await page.mouse.up();
    },
    screenshot: () => page.screenshot({ type: 'png' }),
  };
}
