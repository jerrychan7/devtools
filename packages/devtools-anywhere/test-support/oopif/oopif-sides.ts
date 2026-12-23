// The two sides compared by the end-to-end tests of cross-origin iframes as child targets: Chrome,
// and our agent in the same pages (frame-link-parent.html holding frame-link-child.html, both with
// the probe, trusting each other), each set up as the frontend sets up a page and its iframe target.
import type { Page } from 'puppeteer-core';
import type { Env } from '../../../../tests/support/browser.ts';
import { FRONTEND_ENABLES, fixtureUrl, OopifPage, settle, THIRD_HOST } from './oopif.ts';

/** A message a client got: an event with the session it came on ('' for the root's). */
export interface Received {
  sessionId: string;
  method: string;
  params: Record<string, unknown>;
}

/** One side of the comparison, set up as the frontend sets up a page and its iframe target. */
export interface Side {
  /** A command's result, or its error's message; on the root's session unless `sessionId` is given. */
  send(method: string, params?: object, sessionId?: string): Promise<Record<string, unknown> | string>;
  events(): Promise<Received[]>;
  /** The root's target id, the child's session and the child's target id. */
  readonly root: string;
  readonly child: string;
  readonly childTarget: string;
  /**
   * Runs `expression` in the parent's page or the iframe's and waits for its value: through the
   * page itself, not the agent compared (whose Runtime.evaluate needs the panel's evaluator).
   */
  run(expression: string, inChild?: boolean): Promise<unknown>;
  close(): Promise<void> | void;
}

export const get = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;

/** The element holding the child page: `<iframe>` by default, or `<embed>`, `<object>`, or a `<frame>` of a frameset. */
export type ChildOwner = 'iframe' | 'embed' | 'object' | 'frame';

export interface SideOptions {
  nested?: boolean;
  owner?: ChildOwner;
  /** The child's element without its document until the page's loadChild() is run: nothing linked yet. */
  later?: boolean;
}

/**
 * The pages compared: the parent on localhost, its iframe on 127.0.0.1, both with the probe, trusting
 * each other. With `nested`, the iframe has one of its own on THIRD_HOST, the same page, which it
 * trusts both ways; the parent trusts that origin too, for the iframe to be pointed at it. Both tell the
 * parent's page, with a message `agent loaded`, once their documents' agent has.
 * With `owner`, the child page is held by an `<embed>` or `<object>` instead of the iframe; with
 * `later`, the element is there without its document until the page's loadChild() runs.
 */
export function linkedUrl(env: Env, { nested = false, owner = 'iframe', later = false }: SideOptions = {}): string {
  const childUrl = new URL(fixtureUrl(env, 'frames/frame-link-child.html', '127.0.0.1'));
  const parentOrigin = new URL(fixtureUrl(env, '')).origin;
  const thirdOrigin = new URL(fixtureUrl(env, '', THIRD_HOST)).origin;
  childUrl.searchParams.set('parentOrigins', parentOrigin);
  if (nested) {
    const grandchildUrl = new URL(fixtureUrl(env, 'frames/frame-link-child.html', THIRD_HOST));
    grandchildUrl.searchParams.set('parentOrigins', childUrl.origin);
    grandchildUrl.searchParams.set('tellTop', '');
    childUrl.searchParams.set('tellTop', '');
    childUrl.searchParams.set('frameOrigins', thirdOrigin);
    childUrl.searchParams.set('grandchild', grandchildUrl.href);
  }
  const parentUrl = new URL(
    fixtureUrl(env, owner === 'frame' ? 'frames/frame-link-frameset.html' : 'frames/frame-link-parent.html')
  );
  parentUrl.searchParams.set('frameOrigins', nested ? `${childUrl.origin} ${thirdOrigin}` : childUrl.origin);
  parentUrl.searchParams.set('child', childUrl.href);
  if (owner === 'embed' || owner === 'object') parentUrl.searchParams.set('owner', owner);
  if (later) parentUrl.searchParams.set('later', '');
  return parentUrl.href;
}

/** Chrome, through OopifPage, which sets up the child as the frontend does. */
export async function chromeSide(env: Env, options: SideOptions = {}): Promise<Side> {
  const page = await OopifPage.open(env, linkedUrl(env, options));
  await page.orClose(async () => {
    if (!options.later) await page.child('frame-link-child');
    if (options.nested && !options.later) await page.child(THIRD_HOST);
    await page.settle();
  });
  // The page's own iframe: the grandchild is the same page, on its session.
  const own = page.children.find(c => c.parent === page.sessionId);
  const child = own?.sessionId ?? '';
  const childTarget = own?.targetId ?? '';
  return {
    root: page.targetId,
    child,
    childTarget,
    send: (method, params = {}, sessionId = '') =>
      // Any method: the comparison reads the replies loosely.
      Reflect.apply(page.cdp.send, page.cdp, [method, params, sessionId || page.sessionId]).then(
        (result: unknown) => ({ ...Object(result) }),
        (e: unknown) => String(e instanceof Error ? e.message : e).replace(`${method}: `, '')
      ),
    events: async () =>
      page.cdp.log
        .filter(e => e.sessionId !== '')
        .map(e => ({ ...e, sessionId: e.sessionId === page.sessionId ? '' : e.sessionId })),
    run: async (expression, inChild = false) => {
      const reply = await page.cdp.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        inChild ? child : page.sessionId
      );
      return reply.result.value;
    },
    close: () => page.close(),
  };
}

/**
 * A round trip on all our events come through, for `settle`: the targets attached are set up (each
 * by its own replies), the page has drawn, and each session answers a command after that.
 */
export async function oursFence(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // The list grows meanwhile: one target's setup can bring the next.
    for (const setUp of window.__setUps ?? []) await setUp;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const sessions = new Set(['']);
    for (const { method, params } of window.__client?.log ?? []) {
      const session = String(Reflect.get(Object(params), 'sessionId'));
      if (method === 'Target.attachedToTarget') sessions.add(session);
      if (method === 'Target.detachedFromTarget') sessions.delete(session);
    }
    await Promise.all([...sessions].map(s => window.__client?.send('Page.getFrameTree', {}, s)));
  });
}

/**
 * Our agent in the parent page, with a flatten client in the page, which sets up each target it
 * is attached to as the frontend does: Page, Runtime, DOM and Network enabled on its session,
 * auto-attach on it too, then resumed.
 */
export async function oursSide(env: Env, options: SideOptions = {}): Promise<Side> {
  const page: Page = await env.browser.newPage();
  await page.goto(linkedUrl(env, options));
  await page.waitForFunction(() => 'DevtoolsAnywhere' in window);
  await page.evaluate(enables => {
    const session = window.DevtoolsAnywhere.createCdpSession();
    const log: Record<string, unknown>[] = [];
    const pending = new Map<number, (reply: Record<string, unknown>) => void>();
    const setUps: Promise<void>[] = [];
    let seq = 0;
    const send = (method: string, params: object = {}, sessionId = '') =>
      new Promise<Record<string, unknown>>(resolve => {
        const id = ++seq;
        pending.set(id, resolve);
        void session.dispatch(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const setUp = async (sessionId: string, waiting: boolean) => {
      for (const method of enables) await send(method, {}, sessionId);
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      if (waiting) await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
    };
    session.onMessage(message => {
      const parsed: Record<string, unknown> = { ...Object(JSON.parse(message)) };
      const id = parsed['id'];
      if (typeof id === 'number') return pending.get(id)?.(parsed);
      log.push(parsed);
      // Each target as it comes, as the frontend sets one up (the page's own below).
      const params: unknown = parsed['params'];
      const child = typeof params === 'object' && params !== null ? Reflect.get(params, 'sessionId') : undefined;
      if (parsed['method'] === 'Target.attachedToTarget' && typeof child === 'string')
        setUps.push(setUp(child, Reflect.get(Object(params), 'waitingForDebugger') === true));
    });
    window.__client = { log, send };
    window.__setUps = setUps;
  }, FRONTEND_ENABLES);
  const send: Side['send'] = async (method, params = {}, sessionId = '') => {
    const reply = await page.evaluate((m, p, s) => window.__client?.send(m, p, s), method, params, sessionId);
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
  await send('Target.getTargetInfo');
  const attachments = async () => (await events()).filter(e => e.method === 'Target.attachedToTarget');
  let attached: Received | undefined;
  await settle(
    events,
    () => oursFence(page),
    async () => {
      const all = await attachments();
      attached = all.find(e => e.sessionId === '');
      if (options.later) return undefined;
      if (!attached) return 'the iframe to be attached';
      const child = attached.params['sessionId'];
      return options.nested && !all.some(e => e.sessionId === child) ? "the iframe's own to be attached" : undefined;
    }
  );
  const child = String(attached?.params['sessionId'] ?? '');
  const root = String(get(get(await send('Target.getTargetInfo'), 'targetInfo'), 'targetId'));
  return {
    root,
    child,
    childTarget: String(get(attached?.params['targetInfo'], 'targetId') ?? ''),
    send,
    events,
    run: (expression, inChild = false) => {
      const frame = inChild ? page.mainFrame().childFrames()[0] : page.mainFrame();
      if (!frame) throw new Error('no iframe');
      return frame.evaluate(expression);
    },
    close: () => page.close(),
  };
}
