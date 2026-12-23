// Real Chrome with cross-site iframes out of process (OOPIFs), driven over a raw browser-level
// CDP connection, so every message is seen with its sessionId as a client such as the DevTools
// frontend sees it. Used to record what Chrome does for cross-origin iframes, as the reference
// for our agent's child targets. Findings are in oopif-notes.md.
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js';
import { launch, type Env } from '../../../../tests/support/browser.ts';
import { WAIT_LIMIT } from '../until.ts';

type Commands = ProtocolMapping.Commands;
/** A command's params; `{}` for the commands that take none. */
type Params<M extends keyof Commands> = Commands[M]['paramsType'] extends []
  ? object
  : Exclude<Commands[M]['paramsType'][0], undefined>;

/** The third site: a name the test browser resolves to 127.0.0.1. */
export const THIRD_HOST = 'oopif.test';

/**
 * Launches Chrome with every site in its own process, so a cross-site iframe becomes an OOPIF
 * and a child target. The pages use three sites on the one server: localhost (the parent),
 * 127.0.0.1 (the child) and oopif.test (the grandchild).
 */
export function launchOopif(): Promise<Env> {
  return launch(['--site-per-process', `--host-resolver-rules=MAP ${THIRD_HOST} 127.0.0.1`]);
}

export const FIXTURES = '/packages/devtools-anywhere/test-support/';

/** The URL of a fixture on another host of the same server: 'localhost', '127.0.0.1' or THIRD_HOST. */
export function fixtureUrl(env: Env, file: string, host = 'localhost'): string {
  const url = new URL(FIXTURES + file, env.baseUrl);
  url.hostname = host;
  return url.href;
}

/** One message from Chrome, with the session it came on ('' for the browser's own). */
export interface Recorded {
  sessionId: string;
  method: string;
  params: Record<string, unknown>;
}

interface Reply {
  id: number;
  result?: unknown;
  error?: { message: string };
}

/** A raw CDP connection to the browser: commands on any session, and a log of all events. */
export class RawCdp {
  readonly log: Recorded[] = [];
  /** Told of each event once it is logged. */
  readonly listeners = new Set<(e: Recorded) => void>();
  #ws: WebSocket;
  /** When the last event came. */
  #heard = Date.now();
  #nextId = 1;
  #pending = new Map<number, { sessionId: string; reply(reply: Reply): void }>();
  /** The session each attached session was attached on. */
  #parents = new Map<string, string>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener('message', e => {
      const msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string } = JSON.parse(
        String(e.data)
      );
      if (msg.id !== undefined) {
        this.#pending.get(msg.id)?.reply(msg as Reply);
        this.#pending.delete(msg.id);
      } else if (msg.method) {
        const params = msg.params ?? {};
        const event = { sessionId: msg.sessionId ?? '', method: msg.method, params };
        this.log.push(event);
        this.#heard = Date.now();
        const target = String(params['sessionId']);
        if (msg.method === 'Target.attachedToTarget') this.#parents.set(target, msg.sessionId ?? '');
        if (msg.method === 'Target.detachedFromTarget') this.#detached(target);
        for (const listener of this.listeners) listener(event);
      }
    });
  }

  /** The sessions attached now. */
  sessions(): string[] {
    return [...this.#parents.keys()];
  }

  /**
   * Forgets a session, and those attached on it (Chrome does not report theirs in every case), and
   * fails the commands they had not answered, which Chrome drops without a reply.
   */
  #detached(sessionId: string): void {
    this.#parents.delete(sessionId);
    for (const [id, pending] of this.#pending) {
      if (pending.sessionId !== sessionId) continue;
      this.#pending.delete(id);
      pending.reply({ id, error: { message: 'the session was detached' } });
    }
    for (const [child, parent] of this.#parents) if (parent === sessionId) this.#detached(child);
  }

  static async connect(env: Env): Promise<RawCdp> {
    const ws = new WebSocket(env.browser.wsEndpoint());
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new RawCdp(ws);
  }

  send<M extends keyof Commands>(method: M, params?: Params<M>, sessionId = ''): Promise<Commands[M]['returnType']> {
    const id = this.#nextId++;
    this.#ws.send(JSON.stringify({ id, method, params: params ?? {}, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => {
      this.#pending.set(id, {
        sessionId,
        reply: reply => {
          if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
          // The reply is what the protocol says this method returns.
          else resolve(reply.result as Commands[M]['returnType']);
        },
      });
    });
  }

  /** Events logged so far that match. */
  events(method: string, sessionId?: string): Recorded[] {
    return this.log.filter(e => e.method === method && (sessionId === undefined || e.sessionId === sessionId));
  }

  /**
   * Waits until `find` gives something, looking again as events come. A page still loading keeps
   * sending them, however slow the machine is, so the wait fails once none has come for `quiet` ms
   * (as long as `launch` gives a command); `limit` ends one whose events never end. The error says what was awaited and what is under way.
   */
  async until<T>(find: () => T | undefined, what: string, { quiet = WAIT_LIMIT, limit = 60_000 } = {}): Promise<T> {
    for (const start = Date.now(); ; await new Promise(r => setTimeout(r, 20))) {
      const found = find();
      if (found !== undefined) return found;
      const now = Date.now();
      if (now - Math.max(start, this.#heard) <= quiet && now - start <= limit) continue;
      const last = this.log.slice(-5).map(e => e.method);
      throw new Error(
        `timed out waiting for ${what} after ${now - start} ms, ${now - this.#heard} ms after the last event; ` +
          `under way: ${underWay(this.log) ?? 'nothing'}; last events: ${last.join(', ')}`
      );
    }
  }

  close(): void {
    this.#ws.close();
  }
}

const str = (value: unknown, name: string): string => {
  const found: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
  return typeof found === 'string' ? found : '';
};

/**
 * What a client's events say is still under way, or undefined: a frame loading or about to
 * navigate, a frame leaving, or a request not finished.
 */
export function underWay(log: Recorded[]): string | undefined {
  /** What each frame is waited for, by its id. */
  const frames = new Map<string, string>();
  /** The requests not finished. */
  const requests = new Map<string, { sessionId: string; frameId: string; loaderId: string; what: string }>();
  /** The targets attached, by session. */
  const targets = new Map<string, string>();
  /** The frames each session has, and the parent of each frame. */
  const held = new Map<string, Set<string>>();
  const parents = new Map<string, string>();
  const removed = new Set<string>();
  const gone = (frameId: string) => {
    frames.delete(frameId);
    for (const [id, r] of requests) if (r.frameId === frameId) requests.delete(id);
    for (const [child, parent] of parents) {
      if (parent !== frameId) continue;
      parents.delete(child);
      gone(child);
    }
  };
  for (const { sessionId, method, params } of log) {
    const frameId = str(params, 'frameId');
    const requestId = str(params, 'requestId');
    const own = held.get(sessionId) ?? new Set();
    held.set(sessionId, own);
    switch (method) {
      case 'Page.frameAttached':
        own.add(frameId);
        removed.delete(frameId);
        parents.set(frameId, str(params, 'parentFrameId'));
        break;
      case 'Page.frameScheduledNavigation':
      case 'Page.frameRequestedNavigation':
      case 'Page.frameStartedNavigating':
      case 'Page.frameStartedLoading':
        // Not one within the document, which loads nothing.
        if (!/samedocument/i.test(str(params, 'navigationType'))) frames.set(frameId, `frame ${frameId} to load`);
        break;
      case 'Page.navigatedWithinDocument':
      case 'Page.frameStoppedLoading':
        frames.delete(frameId);
        break;
      case 'Page.frameSubtreeWillBeDetached':
        frames.set(frameId, `frame ${frameId} to be detached`);
        break;
      case 'Page.frameDetached':
        own.delete(frameId);
        // Swapped out, it goes on in a target of its own.
        if (params['reason'] !== 'swap') {
          removed.add(frameId);
          gone(frameId);
        }
        break;
      case 'Page.frameNavigated': {
        // The document before is gone, and its requests with it.
        const [id, loaderId] = [str(params['frame'], 'id'), str(params['frame'], 'loaderId')];
        for (const [key, r] of requests) if (r.frameId === id && r.loaderId !== loaderId) requests.delete(key);
        break;
      }
      case 'Target.attachedToTarget':
        targets.set(str(params, 'sessionId'), str(params['targetInfo'], 'targetId'));
        break;
      case 'Target.detachedFromTarget': {
        const session = str(params, 'sessionId');
        targets.delete(session);
        for (const [id, r] of requests) if (r.sessionId === session) requests.delete(id);
        break;
      }
      case 'Network.requestWillBeSent': {
        const url = str(params['request'], 'url');
        requests.set(requestId, { sessionId, frameId, loaderId: str(params, 'loaderId'), what: `${url} to finish` });
        break;
      }
      case 'Network.loadingFinished':
      case 'Network.loadingFailed':
        requests.delete(requestId);
        break;
    }
  }
  const [frame] = frames.values();
  if (frame) return frame;
  for (const [sessionId, frames] of held)
    for (const [session, targetId] of targets)
      if (session !== sessionId && frames.has(targetId)) return `frame ${targetId} to be swapped out for its target`;
  for (const targetId of targets.values()) if (removed.has(targetId)) return `the target of frame ${targetId} to go`;
  const [request] = requests.values();
  return request?.what;
}

/**
 * Waits until nothing is under way (`underWay`, `more`), and `fence`, a round trip on everything
 * events come through, brings no more of them. Fails after `timeout`, saying what was awaited.
 */
export async function settle(
  events: () => Promise<Recorded[]>,
  fence: () => Promise<unknown>,
  more: () => string | undefined | Promise<string | undefined> = () => undefined,
  timeout = WAIT_LIMIT
): Promise<void> {
  let seen = -1;
  for (const start = Date.now(); ;) {
    await fence();
    const log = await events();
    const awaited = (await more()) ?? underWay(log) ?? (log.length === seen ? undefined : 'the events to end');
    if (awaited === undefined) return;
    if (Date.now() - start > timeout)
      throw new Error(
        `timed out waiting for ${awaited}; last events: ${log
          .slice(-5)
          .map(e => e.method)
          .join(', ')}`
      );
    // More is coming, unless it is only to be seen that no more is.
    if (log.length === seen) await new Promise(r => setTimeout(r, 20));
    seen = log.length;
  }
}

/** What the DevTools frontend enables on every frame target (a subset that matters here). */
export const FRONTEND_ENABLES = ['Page.enable', 'Runtime.enable', 'DOM.enable', 'Network.enable'] as const;

/**
 * A page target attached with flatten, as the frontend's root target. Each session it learns
 * of through auto-attach is set up as the frontend sets up a child target: the domains enabled,
 * auto-attach on it too (for grandchildren), then resumed.
 */
export class OopifPage {
  readonly cdp: RawCdp;
  readonly targetId: string;
  readonly sessionId: string;
  /** Child sessions, in the order they were attached. */
  readonly children: { sessionId: string; parent: string; targetId: string }[] = [];

  private constructor(cdp: RawCdp, targetId: string, sessionId: string) {
    this.cdp = cdp;
    this.targetId = targetId;
    this.sessionId = sessionId;
  }

  /** Opens `url` in a new tab, its viewport `viewport` if given (the browser's default if not). */
  static async open(
    env: Env,
    url: string,
    {
      autoAttach = true,
      viewport,
    }: { autoAttach?: boolean; viewport?: { width: number; height: number } | undefined } = {}
  ): Promise<OopifPage> {
    const cdp = await RawCdp.connect(env);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    if (viewport)
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { ...viewport, deviceScaleFactor: 1, mobile: false },
        sessionId
      );
    const page = new OopifPage(cdp, targetId, sessionId);
    return page.orClose(async () => {
      await page.setUp(sessionId, autoAttach);
      await cdp.send('Page.navigate', { url }, sessionId);
      await cdp.until(() => cdp.events('Page.loadEventFired', sessionId)[0], `the load of ${url}`);
      return page;
    });
  }

  /** Runs a step of opening the page, and closes it if that fails: no one else has it to close yet. */
  async orClose<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (e) {
      this.close();
      throw e;
    }
  }

  async setUp(sessionId: string, autoAttach: boolean): Promise<void> {
    for (const method of FRONTEND_ENABLES) await this.cdp.send(method, {}, sessionId);
    if (!autoAttach) return;
    // Children are set up as they come, before they are resumed, as the frontend does.
    const onAttach = async (e: Recorded) => {
      const childSession = String(e.params['sessionId']);
      const info = e.params['targetInfo'] as { targetId: string };
      this.children.push({ sessionId: childSession, parent: e.sessionId, targetId: info.targetId });
      await this.setUp(childSession, true);
      if (e.params['waitingForDebugger']) await this.cdp.send('Runtime.runIfWaitingForDebugger', {}, childSession);
    };
    // As the event comes, not by a timer: one left running by a page never closed would keep the
    // test file's process alive after its tests.
    this.cdp.listeners.add(e => {
      if (e.method === 'Target.attachedToTarget' && e.sessionId === sessionId)
        void onAttach(e)
          .catch(() => {})
          .finally(() => this.#setUp.add(String(e.params['sessionId'])));
    });
    await this.cdp.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId
    );
  }

  /** The child sessions set up and resumed (or that failed to be). */
  #setUp = new Set<string>();

  /**
   * Waits until nothing is under way any more: every target attached is set up, what the log says
   * has begun has ended (`underWay`), and a command answered by each session brings no more events.
   */
  settle(): Promise<void> {
    return settle(
      async () => this.cdp.log,
      async () => {
        // A session detached meanwhile has nothing more to say.
        const fence = (sessionId: string) =>
          this.cdp.send('Runtime.evaluate', { expression: '0' }, sessionId).catch(() => {});
        await Promise.all(this.cdp.sessions().map(fence));
        await this.cdp.send('Browser.getVersion');
      },
      () => {
        const children = this.cdp.sessions().filter(s => s !== this.sessionId);
        const left = children.filter(s => !this.#setUp.has(s));
        return left.length ? `the setup of ${left.length} child session(s)` : undefined;
      }
    );
  }

  /**
   * The latest child session whose target's URL contains `part`. A child target is attached
   * with an empty URL, which targetInfoChanged fills in once it commits.
   */
  child(part: string): Promise<string> {
    return this.cdp.until(() => {
      const info = this.cdp.log.findLast(
        e =>
          (e.method === 'Target.attachedToTarget' || e.method === 'Target.targetInfoChanged') &&
          String((e.params['targetInfo'] as { url: string }).url).includes(part)
      );
      const targetId = (info?.params['targetInfo'] as { targetId: string } | undefined)?.targetId;
      return this.children.findLast(c => c.targetId === targetId)?.sessionId;
    }, `a child target for ${part}`);
  }

  close(): void {
    this.cdp.listeners.clear();
    this.cdp.close();
  }
}

/** One event in a recorded sequence, with ids and URLs made stable so runs compare equal. */
export interface Step {
  session: string;
  method: string;
  params: unknown;
}

/** The events that show how targets and frames come and go. */
export const LIFECYCLE_EVENTS: RegExp =
  /^(Target\.|Page\.frame(Attached|Detached|Navigated|StartedNavigating)$|Page\.navigatedWithinDocument$|Runtime\.executionContext(Created|Destroyed|sCleared)$|DOM\.documentUpdated$)/;

/** Keys that differ on every run and say nothing about the sequence. */
const DROPPED = new Set([
  'timestamp',
  'wallTime',
  'uniqueId',
  'executionContextUniqueId',
  'browserContextId',
  'securityOriginDetails',
  'adFrameStatus',
  'gatedAPIFeatures',
  'secureContextType',
  'crossOriginIsolatedContextType',
  'domainAndRegistry',
  'mimeType',
  'stackTrace',
]);

/**
 * Rewrites a log for reading and comparing: sessions are named root, s1, s2… in the order they
 * were attached, ids (targets, frames, loaders) id1, id2… in the order they first appear (a frame's
 * id is also its target's when the frame is a target's main frame), and URLs lose their port.
 */
export function compact(page: OopifPage, log: Recorded[], match: RegExp = LIFECYCLE_EVENTS): Step[] {
  const sessions = new Map<string, string>([[page.sessionId, 'root']]);
  page.children.forEach((c, i) => sessions.set(c.sessionId, `s${i + 1}`));
  const ids = new Map<string, string>([[page.targetId, 'page']]);
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (sessions.has(value)) return sessions.get(value);
      if (/^[0-9A-F]{32}$/.test(value)) {
        if (!ids.has(value)) ids.set(value, `id${ids.size}`);
        return ids.get(value);
      }
      return value.replace(/^(https?:\/\/[^/:]+):\d+(\/packages\/devtools-anywhere\/test-support)?/, '$1');
    }
    if (Array.isArray(value)) return value.map(rewrite);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !DROPPED.has(key))
          .map(([key, v]) => [key, rewrite(v)])
      );
    }
    return value;
  };
  return log
    .filter(e => match.test(e.method))
    .map(e => ({
      session: e.sessionId ? (sessions.get(e.sessionId) ?? e.sessionId) : 'browser',
      method: e.method,
      params: rewrite(e.params),
    }));
}

/** Runs `expression` in a session's page and waits for it. */
export function evaluate(page: OopifPage, sessionId: string, expression: string): Promise<unknown> {
  return page.cdp.send('Runtime.evaluate', { expression, awaitPromise: true }, sessionId);
}

/**
 * Opens oopif-parent.html (parent, cross-site child, cross-site grandchild) with the targets set
 * up as the frontend does, waits for things to settle, runs `act` and returns Chrome's events from
 * then on: the reference sequence for that action.
 */
export async function chromeSequence(
  env: Env,
  act: (page: OopifPage) => Promise<void>,
  match: RegExp = LIFECYCLE_EVENTS
): Promise<{ setup: Step[]; steps: Step[] }> {
  const page = await OopifPage.open(env, fixtureUrl(env, 'oopif/oopif-parent.html'));
  try {
    await page.child(THIRD_HOST);
    await page.settle();
    const from = page.cdp.log.length;
    await act(page);
    await page.settle();
    const all = compact(page, page.cdp.log, match);
    const setup = compact(page, page.cdp.log.slice(0, from), match);
    return { setup, steps: all.slice(setup.length) };
  } finally {
    page.close();
  }
}

/** Actions on the child iframe, for chromeSequence. */
export const SCENARIOS = {
  /** The child reloads itself. */
  reload: async (page: OopifPage) => {
    await evaluate(page, await page.child('oopif-child'), 'location.reload()');
  },
  /** The child goes to another page of its own origin (one without a grandchild). */
  sameOrigin: async (page: OopifPage) => {
    await evaluate(page, await page.child('oopif-child'), "location.href = 'oopif-child.html?leaf'");
  },
  /** The parent points the iframe at a third site. */
  otherSite: (env: Env) => async (page: OopifPage) => {
    const url = fixtureUrl(env, 'oopif/oopif-child.html?leaf', THIRD_HOST);
    await evaluate(page, page.sessionId, `document.getElementById('child').src = ${JSON.stringify(url)}`);
  },
  /** The parent points the iframe at a page of its own origin: the frame is no longer a target. */
  parentOrigin: (env: Env) => async (page: OopifPage) => {
    const url = fixtureUrl(env, 'frames/frame-child.html');
    await evaluate(page, page.sessionId, `document.getElementById('child').src = ${JSON.stringify(url)}`);
  },
  /** The parent removes the iframe. */
  remove: async (page: OopifPage) => {
    await evaluate(page, page.sessionId, "document.getElementById('child').remove()");
  },
};
