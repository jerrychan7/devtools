// The relay between a page's CDP session and the DevTools frontends inspecting it, shared by shell
// mode (ShellRelay in packages/devtools-anywhere/src/connection.ts: one frontend, the page in an
// iframe) and the remote server (Target in packages/remote-server/src/relay.ts: any number of
// frontends, the page over a WebSocket). Internal: bundled into both, never published.
//
// Each frontend is a session, as in Chrome. The core keeps, per session, the `enable` commands it
// sent and the commands the page has not answered; how messages reach the page (a prefix per
// session, or none) is the subclass's.
//
// The page says hello with its loader id: a new loader id is a new page instance (a reload or a
// navigation), which every frontend is told about, and every `enable` command each one sent so
// far is re-sent to the new page, which then replays its own captured output, and so is each
// one's device metrics override still on and its other settings Chrome keeps across reloads
// (KEPT: blocked URLs, extra headers, offline, the user agent, ...), those first. The same loader id
// after pagehide is the same instance back from the back/forward cache: it gets the `enable`s
// answered while it was away. The same loader id while the page is ready only flushes what was
// queued (a dropped connection, a repeated hello).

export * from './protocol.js';

// The core runs in the shell (a browser) and in the remote server (Node): of their globals it
// only uses URL, which both have. Declared for this module only, instead of taking in either's
// lib, so that nothing else of theirs is used by mistake and no global clashes with theirs.
declare const URL: new (url: string) => {
  readonly protocol: string;
  readonly origin: string;
  readonly hostname: string;
};

/** Prefix of ids the relay uses for its own commands (no frontend waits for their responses). */
const RELAY_ID_PREFIX = 'relay-';
/** Chrome's error for commands that were pending when the inspected document went away. */
const NAVIGATED_ERROR = { code: -32000, message: 'Inspected target navigated or closed' };
/** Messages kept for a page that cannot take them yet; the oldest go first. */
const MAX_QUEUED = 10_000;
/** Their total length (in UTF-16 code units), past which the oldest go too. */
const MAX_QUEUED_SIZE = 64 * 1024 * 1024;
/** The error a command gets when it is dropped from the queue, never to reach the page. */
const DROPPED_ERROR = { code: -32000, message: 'Too many messages queued for the page' };
/** The `enable` whose result only the page has (Chrome always returns a debuggerId): it waits for one. */
const HELD_ENABLE = 'Debugger.enable';
/** A session's device metrics override, which Chrome keeps across reloads: it is re-sent. */
const SET_METRICS = 'Emulation.setDeviceMetricsOverride';

const isEmpty = (value: unknown) =>
  value === undefined ||
  value === null ||
  value === '' ||
  (Array.isArray(value) ? value.length === 0 : typeof value === 'object' && Object.keys(value).length === 0);
const field = (params: unknown, name: string): unknown =>
  typeof params === 'object' && params !== null ? Reflect.get(params, name) : undefined;

/** Whether a command's (or a rule's) `offline` is true. */
const offline = (params: unknown) => field(params, 'offline') === true;

/** Network conditions' slots, which emulateNetworkConditions sets both of. */
const REQUESTS = 'requests';
const ON_LINE = 'onLine';

/**
 * The other settings of a session Chrome keeps across reloads (measured): each command's slots,
 * where a later one replaces it (Network's and Emulation's user agent are one override), and for
 * each whether its params turn the setting off, which is then not kept. Network conditions are
 * two settings in Chrome: which requests fail as offline (emulateNetworkConditions and its rules,
 * emulateNetworkConditionsByRule) and what navigator.onLine says (emulateNetworkConditions and
 * overrideNetworkState). Kept too, with nothing of the page's to re-send: focus emulation, the auto
 * dark mode, script execution disabled and CPU throttling (rejected here). The idle override is not kept.
 */
const KEPT = new Map<string, Record<string, (params: unknown) => boolean>>(
  Object.entries({
    'Network.setBlockedURLs': {
      blocked: params => isEmpty(field(params, 'urls')) && isEmpty(field(params, 'urlPatterns')),
    },
    'Network.setExtraHTTPHeaders': { headers: params => isEmpty(field(params, 'headers')) },
    'Network.setCacheDisabled': { cache: params => field(params, 'cacheDisabled') !== true },
    'Network.emulateNetworkConditions': {
      [REQUESTS]: params => !offline(params),
      [ON_LINE]: params => !offline(params),
    },
    'Network.overrideNetworkState': { [ON_LINE]: params => !offline(params) },
    // A rule's offline fails the requests matching it; a top-level offline, given, replaces
    // every rule's (true or false).
    'Network.emulateNetworkConditionsByRule': {
      [REQUESTS]: params => {
        const rules = field(params, 'matchedNetworkConditions');
        const top = field(params, 'offline');
        return !Array.isArray(rules) || !rules.some(rule => (top === undefined ? offline(rule) : top === true));
      },
    },
    'Network.setUserAgentOverride': { userAgent: params => isEmpty(field(params, 'userAgent')) },
    'Emulation.setUserAgentOverride': { userAgent: params => isEmpty(field(params, 'userAgent')) },
    'Emulation.setEmulatedMedia': {
      media: params => isEmpty(field(params, 'media')) && isEmpty(field(params, 'features')),
    },
    'Emulation.setEmulatedVisionDeficiency': { vision: params => field(params, 'type') === 'none' },
    'Emulation.setSafeAreaInsetsOverride': { safeArea: params => isEmpty(field(params, 'insets')) },
    'Emulation.setEmitTouchEventsForMouse': { emitTouch: params => field(params, 'enabled') !== true },
    'Emulation.setTouchEmulationEnabled': { touch: params => field(params, 'enabled') !== true },
    // Cleared by a command of its own.
    'Emulation.setGeolocationOverride': { geolocation: () => false },
    'Emulation.clearGeolocationOverride': { geolocation: () => true },
    'Emulation.setTimezoneOverride': { timeZone: params => isEmpty(field(params, 'timezoneId')) },
    'Emulation.setLocaleOverride': { locale: params => isEmpty(field(params, 'locale')) },
    'Emulation.setDocumentCookieDisabled': { cookies: params => field(params, 'disabled') !== true },
    'Emulation.setDefaultBackgroundColorOverride': { background: params => isEmpty(field(params, 'color')) },
    'Network.enableReportingApi': { reporting: params => field(params, 'enable') !== true },
  })
);

/**
 * Whether Chrome ignores a time zone, keeping the one before (measured on 159): not an IANA id it
 * knows, such as an offset, or one written in other letter case. The page ignores it too.
 */
function unknownTimeZone(params: unknown): boolean {
  const id = field(params, 'timezoneId');
  if (typeof id !== 'string' || id === '') return false;
  if (/^[+-]/.test(id)) return true;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: id }).resolvedOptions().timeZone;
    return resolved !== id && resolved.toLowerCase() === id.toLowerCase();
  } catch {
    return true;
  }
}

/** Commands of KEPT that Chrome ignores with these params: their slot keeps what it had. */
const IGNORED: Record<string, (params: unknown) => boolean> = {
  'Emulation.setTimezoneOverride': unknownTimeZone,
};

/** The command turning off each slot that a command of two slots sets, which sets that slot alone. */
const SLOT_OFF: Record<string, { method: string; params: unknown }> = {
  [REQUESTS]: { method: 'Network.emulateNetworkConditionsByRule', params: { matchedNetworkConditions: [] } },
  [ON_LINE]: {
    method: 'Network.overrideNetworkState',
    params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  },
};

/** A DevTools frontend, as far as the relay is concerned. */
export interface Client {
  send(message: string): void;
}

/** One frontend's session with the page. */
export interface Session {
  readonly id: number;
  readonly client: Client;
  /** `enable` commands the client sent, with their params, to re-send to a new page instance. */
  readonly enabled: Map<string, unknown>;
  /** Ids of its commands sent to the current page instance and not answered yet. */
  readonly pending: Map<string | number, string>;
  /** `enable` commands answered between pagehide and the next hello, not sent to the page. */
  readonly deferred: Set<string>;
  /** Ids of its Debugger.enable commands the page went away from: the next instance answers them. */
  readonly held: Set<string | number>;
  /**
   * The page's child targets (cross-origin iframes) attached for it, by session id, with their
   * target ids: a new page instance has none of them, which the frontend is told.
   */
  readonly children: Map<string, string>;
  /** The params of its last Emulation.setDeviceMetricsOverride the page took, not cleared since, to re-send. */
  metrics?: unknown;
  /** The params of its Emulation.setDeviceMetricsOverride commands the page has not answered, by id. */
  readonly setting: Map<string | number, unknown>;
  /** Its other settings the page took (KEPT), on and not changed since, by slot, in the order set: re-sent too. */
  readonly kept: Map<string, { method: string; params: unknown }>;
  /** Its KEPT commands the page has not answered, by id. */
  readonly keeping: Map<string | number, { method: string; params: unknown }>;
}

/** The page's main frame, for the `Page.frameNavigated` a new instance is reported with. */
export interface Frame {
  id: string;
  url: string;
  /** Whether the page is a secure context. */
  secure: boolean;
}

/** A CDP message as the relay sees it: only the fields it routes by are checked. */
export interface Envelope {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  /** A child target's session, flattened as in Chrome: its messages pass through as they are. */
  sessionId?: unknown;
}

export function parse(data: string): Envelope | undefined {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export const isId = (id: unknown): id is string | number => typeof id === 'string' || typeof id === 'number';

/** A message waiting for the page: a session's, or the relay's own (no session). */
interface Queued {
  session: Session | undefined;
  data: string;
}

export abstract class RelayCore {
  protected readonly sessions = new Map<number, Session>();
  /** From the clock: a new relay for the same page (a restarted server) reuses no session id. */
  private sessionSeq = Date.now();
  private loaderId = '';
  /** The current page instance said hello, and has not gone away since. */
  private pageReady = false;
  private queue: Queued[] = [];
  private queuedSize = 0;
  private seq = 0;

  /** Whether the page can take messages now, besides its instance being ready (connected, greeted). */
  protected abstract canDeliver(): boolean;
  /** Sends the page a message: one of `session`'s, or the relay's own. */
  protected abstract deliver(session: Session | undefined, data: string): void;
  /** The page's main frame as it is now. */
  protected abstract frame(): Frame;

  protected openSession(client: Client): Session {
    const session: Session = {
      id: ++this.sessionSeq,
      client,
      enabled: new Map(),
      pending: new Map(),
      deferred: new Set(),
      held: new Set(),
      children: new Map(),
      setting: new Map(),
      kept: new Map(),
      keeping: new Map(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  protected closeSession(session: Session) {
    this.sessions.delete(session.id);
    // Nothing is answered to a frontend that is gone, not even a command dropped from the queue.
    session.pending.clear();
    session.held.clear();
    session.children.clear();
    session.metrics = undefined;
    session.setting.clear();
    session.kept.clear();
    session.keeping.clear();
  }

  /** A message from a frontend: CDP, as Chrome takes it. */
  protected clientMessage(session: Session, data: string) {
    const { id, method, params, sessionId } = parse(data) ?? {};
    // Anything else is the page's CDP session's to answer (or reject).
    if (typeof method !== 'string') return this.send(session, data);
    // A child target's (a cross-origin iframe's, flattened as in Chrome) are not replayed: a new
    // page instance has none of its children. Its commands are pending like the page's own (the
    // frontend numbers them all as one), under the session's id: none of them is ever held.
    const child = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
    if (!child && method.endsWith('.enable')) session.enabled.set(method, params ?? {});
    else if (!child && method.endsWith('.disable')) {
      const enable = method.replace(/disable$/, 'enable');
      session.enabled.delete(enable);
      // A held Debugger.enable the frontend disabled since is not sent to the next instance.
      if (enable === HELD_ENABLE) this.release(session);
    } else if (!child && method === 'Emulation.clearDeviceMetricsOverride') {
      // A set still unanswered is older than the clear: its late result must not bring it back.
      session.metrics = undefined;
      session.setting.clear();
    }
    if (!isId(id)) return this.send(session, data);
    // Between two page instances Chrome fails the command too, and the next may never come.
    if (this.loaderId && !this.pageReady) {
      if (child) return session.client.send(JSON.stringify({ id, error: NAVIGATED_ERROR }));
      // The same instance may come back from the back/forward cache: it gets them then.
      if (method.endsWith('.enable')) session.deferred.add(method);
      return this.abandon(session, id, method);
    }
    session.pending.set(id, child ? `${child} ${method}` : method);
    // Kept once the page takes it: one it rejects is not re-sent either.
    if (!child && method === SET_METRICS) session.setting.set(id, params ?? {});
    if (!child && KEPT.has(method) && !IGNORED[method]?.(params))
      session.keeping.set(id, { method, params: params ?? {} });
    this.send(session, data);
  }

  /** A message from the page for `session`: events go on, responses only while the frontend waits. */
  protected pageMessage(session: Session, body: string) {
    if (body.startsWith('{"method":"Target.')) this.noteChild(session, body);
    if (!body.startsWith('{"method"')) {
      const message = parse(body);
      const id = message?.id;
      if (!isId(id) || !session.pending.delete(id)) return;
      if (session.setting.has(id)) {
        if (message?.result !== undefined) session.metrics = session.setting.get(id);
        session.setting.delete(id);
      }
      const kept = session.keeping.get(id);
      if (kept) {
        session.keeping.delete(id);
        if (message?.result !== undefined) {
          for (const [slot, off] of Object.entries(KEPT.get(kept.method) ?? {})) {
            // The latest last: replayed in the order set.
            session.kept.delete(slot);
            if (!off(kept.params)) session.kept.set(slot, kept);
          }
        }
      }
    }
    session.client.send(body);
  }

  /** Notes the page's own child targets (not theirs: those events carry a session id) coming and going. */
  private noteChild(session: Session, body: string) {
    const message = parse(body);
    if (!message || message.sessionId !== undefined) return;
    const field = (value: unknown, name: string): unknown =>
      typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
    const sessionId = field(message.params, 'sessionId');
    if (typeof sessionId !== 'string') return;
    if (message.method === 'Target.attachedToTarget') {
      const targetId = field(field(message.params, 'targetInfo'), 'targetId');
      session.children.set(sessionId, typeof targetId === 'string' ? targetId : '');
    } else if (message.method === 'Target.detachedFromTarget') session.children.delete(sessionId);
  }

  /** Sends the page one of the relay's own messages, queued like the sessions' ones. */
  protected sendOwn(data: string) {
    this.send(undefined, data);
  }

  /** The page instance went away: commands it did not answer never will be. */
  protected pagehide() {
    this.pageReady = false;
    this.abandonAll();
  }

  /** The page said hello, with its loader id. */
  protected hello(loaderId: string) {
    const first = !this.loaderId;
    const sameInstance = loaderId === this.loaderId && this.pageReady;
    if (sameInstance && this.queue.length === 0) return;
    this.pageReady = true;
    if (first || sameInstance) {
      this.loaderId = loaderId;
      return this.flush();
    }
    // The instance came back after pagehide (from the back/forward cache), or a new one.
    const navigated = loaderId !== this.loaderId;
    this.loaderId = loaderId;
    this.abandonAll();
    this.flush();
    for (const session of this.sessions.values()) {
      if (navigated) this.navigated(session, loaderId);
      else this.resend(session);
      session.deferred.clear();
    }
  }

  /** Sends what waited for the page, now that it can take it. */
  protected flush() {
    const queued = this.queue.splice(0);
    this.queuedSize = 0;
    for (const { session, data } of queued) this.deliver(session, data);
  }

  private send(session: Session | undefined, data: string) {
    if (this.pageReady && this.canDeliver()) return this.deliver(session, data);
    this.queue.push({ session, data });
    this.queuedSize += data.length;
    while (this.queue.length > MAX_QUEUED || this.queuedSize > MAX_QUEUED_SIZE) {
      const dropped = this.queue.shift();
      if (!dropped) break;
      this.queuedSize -= dropped.data.length;
      this.drop(dropped);
    }
  }

  /** A queued message will never reach the page: the frontend waiting for it gets an error. */
  private drop({ session, data }: Queued) {
    const id = session && parse(data)?.id;
    if (session && isId(id)) session.setting.delete(id);
    if (session && isId(id)) session.keeping.delete(id);
    if (session && isId(id) && session.pending.delete(id)) {
      session.client.send(JSON.stringify({ id, error: DROPPED_ERROR }));
    }
  }

  /**
   * Answers a frontend command the page will never answer. `enable` commands succeed: they are
   * re-sent to the next page instance anyway (not a child target's, which fail). Debugger.enable
   * waits for that instance's answer.
   */
  private abandon(session: Session, id: string | number, method: string) {
    // A child target's (pending under its session's id) went with the page: it is not re-sent.
    if (method.includes(' ')) session.client.send(JSON.stringify({ id, error: NAVIGATED_ERROR }));
    else if (method === HELD_ENABLE) session.held.add(id);
    else if (method.endsWith('.enable')) session.client.send(JSON.stringify({ id, result: {} }));
    else session.client.send(JSON.stringify({ id, error: NAVIGATED_ERROR }));
  }

  /** Fails the session's held Debugger.enable commands, as Chrome fails those of a gone document. */
  private release(session: Session) {
    for (const id of session.held) session.client.send(JSON.stringify({ id, error: NAVIGATED_ERROR }));
    session.held.clear();
  }

  private abandonAll() {
    for (const session of this.sessions.values()) {
      for (const [id, method] of session.pending) this.abandon(session, id, method);
      session.pending.clear();
      session.setting.clear();
      session.keeping.clear();
    }
    // The relay's own messages (detach) are still for the page: only the sessions' ones go.
    this.queue = this.queue.filter(queued => !queued.session);
    this.queuedSize = this.queue.reduce((size, queued) => size + queued.data.length, 0);
  }

  private command(session: Session, method: string, params: unknown) {
    this.send(session, JSON.stringify({ id: RELAY_ID_PREFIX + ++this.seq, method, params }));
  }

  /**
   * Sends a new page instance the session's kept settings, in the order set, each once (one may
   * hold two slots). One also setting a slot whose setting was turned off since (an
   * emulateNetworkConditions offline, navigator.onLine set online again) is followed by that off.
   */
  private replayKept(session: Session) {
    const sent = new Set<{ method: string; params: unknown }>();
    for (const kept of session.kept.values()) {
      if (sent.has(kept)) continue;
      sent.add(kept);
      this.command(session, kept.method, kept.params);
    }
    for (const [slot, off] of Object.entries(SLOT_OFF)) {
      if (session.kept.has(slot)) continue;
      if ([...sent].some(kept => slot in (KEPT.get(kept.method) ?? {}))) this.command(session, off.method, off.params);
    }
  }

  /** Sends the instance back from the back/forward cache the `enable`s answered while it was away. */
  private resend(session: Session) {
    const held = this.sendHeld(session);
    for (const method of session.deferred) {
      if (!session.enabled.has(method) || (held && method === HELD_ENABLE)) continue;
      this.command(session, method, session.enabled.get(method));
    }
  }

  /** Sends the new page instance the frontend's held Debugger.enable commands, under their own ids. */
  private sendHeld(session: Session): boolean {
    if (session.held.size === 0) return false;
    const params = session.enabled.get(HELD_ENABLE) ?? {};
    for (const id of session.held) {
      session.pending.set(id, HELD_ENABLE);
      this.send(session, JSON.stringify({ id, method: HELD_ENABLE, params }));
    }
    session.held.clear();
    return true;
  }

  /** Tells a frontend a new page instance replaced the old one, and replays its `enable`s. */
  private navigated(session: Session, loaderId: string) {
    const { id, url, secure } = this.frame();
    let origin = '';
    let localhost = false;
    try {
      const parsed = new URL(url);
      // As Chrome serializes it (location.origin), where the URL standard says "null".
      origin = parsed.protocol === 'file:' ? 'file://' : parsed.origin;
      localhost = /^(.+\.)?localhost$|^127(\.\d+){3}$|^\[::1\]$/.test(parsed.hostname);
    } catch {
      // Not a URL: the frame then has no security origin.
    }
    // Events only of the domains the frontend enabled, as Chrome sends them.
    const { enabled, client } = session;
    // The old instance's iframes went with it, and their child targets, as in Chrome.
    for (const [sessionId, targetId] of session.children) {
      client.send(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId, targetId } }));
    }
    session.children.clear();
    if (enabled.has('Runtime.enable')) {
      client.send(JSON.stringify({ method: 'Runtime.executionContextsCleared', params: {} }));
    }
    if (enabled.has('Page.enable'))
      client.send(
        JSON.stringify({
          method: 'Page.frameNavigated',
          params: {
            frame: {
              id,
              loaderId,
              url,
              domainAndRegistry: '',
              securityOrigin: origin,
              mimeType: 'text/html',
              secureContextType: !secure ? 'InsecureScheme' : localhost ? 'SecureLocalhost' : 'Secure',
              crossOriginIsolatedContextType: 'NotIsolated',
              gatedAPIFeatures: [],
            },
            type: 'Navigation',
          },
        })
      );
    // The settings first: Chrome's new document has them from its start.
    this.replayKept(session);
    const held = this.sendHeld(session);
    for (const [method, params] of enabled) {
      if (held && method === HELD_ENABLE) continue;
      this.command(session, method, params);
    }
    // Chrome applies its sessions' overrides again in the order they attached: the last one's
    // holds, whoever set theirs last (the sessions are in that order here).
    if (session.metrics !== undefined) this.command(session, SET_METRICS, session.metrics);
    // The Elements panel requests the new page's document.
    if (enabled.has('DOM.enable')) client.send(JSON.stringify({ method: 'DOM.documentUpdated', params: {} }));
  }
}
