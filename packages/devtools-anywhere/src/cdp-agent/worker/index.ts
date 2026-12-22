// The agent of a dedicated worker (docs/design.md, "Dedicated workers"): the worker's script as the
// probe starts it (probe/workers.ts), in front of the page's. It puts the worker as it would be
// without it (its location, the base of its relative URLs), captures its console, errors and
// requests from the start, runs the page's script, and answers CDP over the port the page hands it,
// one session per client that attaches the worker's target.
import {
  CLASSIC,
  FAILED,
  HELLO,
  MODULE,
  type PageUserAgent,
  type PortMessage,
  OFFLINE_PARAM,
  TIME_LOCALE_PARAM,
  UA_PARAM,
  UP,
  WAIT,
  WORKER_SCRIPT,
} from './protocol';
import { parseStack } from '../core/stack';
import { hookConsole } from './console';
import { hideIn, replaceMethod } from './hide';
import { type TimeLocale, wrapTimeLocale } from '../domains/emulation/page-api/time-locale-realm';
import { WorkerScripts } from './scripts';
import { noSettings, type Wg, WorkerNetwork } from './network';
import { openSession, type ConsoleCall, type Uncaught, type WorkerState } from './session';
import { CdpSession } from '../core/session';

const w = self as Wg;

/** Calls `f` and reports what it throws to the browser's console only, as the agent's own error. */
const guard = (f: () => void) => {
  try {
    f();
  } catch (error) {
    // Not the page's console: hooked below.
    nativeError('devtools-anywhere: internal error in the worker agent', error);
  }
};
const nativeError = console.error.bind(console);
/** The worker's own postMessage, before the page's script can replace it. */
const nativePost = w.postMessage;

const hash = w.location.hash.slice(1);
const kind = hash[0];
/** Whether the page's client asked to hold the worker till it is told to run (Target.setAutoAttach). */
const waiting = hash[1] === WAIT;
const [all = '', pageTimeLocale] = hash.slice(waiting ? 2 : 1).split(TIME_LOCALE_PARAM);
const [rest = '', pageOffline] = all.split(OFFLINE_PARAM);
/**
 * The page's time zone and locale overrides, which the worker's Intl and Date read from its start
 * (wrapTimeLocale), changed as the page's change.
 */
const timeLocale: TimeLocale = (() => {
  try {
    return pageTimeLocale ? (JSON.parse(decodeURIComponent(pageTimeLocale)) as TimeLocale) : {};
  } catch {
    return {};
  }
})();
const [encoded = '', pageUa] = rest.split(UA_PARAM);
/** What the page's sessions had offline when the worker started (domains/network/worker-conditions.ts). */
const startOffline = ((): PortMessage['pageOffline'] => {
  try {
    return pageOffline ? (JSON.parse(decodeURIComponent(pageOffline)) as PortMessage['pageOffline']) : undefined;
  } catch {
    return undefined;
  }
})();
const script = decodeURIComponent(encoded);
/** The page's user agent override this worker was started under, as Chrome gives it the worker's navigator. */
const startUserAgent = ((): PageUserAgent | undefined => {
  try {
    return pageUa ? (JSON.parse(decodeURIComponent(pageUa)) as PageUserAgent) : undefined;
  } catch {
    return undefined;
  }
})();

function start(url: string, module: boolean) {
  // The worker runs: the page's probe, which takes this before the page's listeners, stops waiting
  // to replace it with the browser's worker (probe/workers.ts).
  w.postMessage({ [HELLO]: UP });
  const base = new URL(url);
  /** A URL the worker's code gave, against its script's URL, as without the agent. */
  const resolve = (input: string) => new URL(input, base).href;
  patchLocation(base);
  applyStartUserAgent();
  wrapTimeLocale(w, timeLocale);
  // Before the network is hooked: reading a script's text is no request of the page's.
  const scripts = new WorkerScripts(w.fetch.bind(w));
  rebaseUrls(resolve, loaded => scripts.add(loaded, false));

  const consoleCalls: ConsoleCall[] = [];
  const consoleListeners = new Set<(call: ConsoleCall) => void>();
  const exceptionListeners = new Set<(uncaught: Uncaught) => void>();
  hookConsole(
    console,
    call => {
      consoleCalls.push(call);
      if (consoleCalls.length > 1000) consoleCalls.shift();
      consoleListeners.forEach(listener => listener(call));
    },
    guard
  );
  const state: WorkerState = {
    url,
    network: undefined,
    consoleCalls,
    onConsole(listener) {
      consoleListeners.add(listener);
      return () => consoleListeners.delete(listener);
    },
    applyUserAgent: () => applyUserAgent(state),
    scripts,
    exceptions: [],
    exception(uncaught) {
      state.exceptions.push(uncaught);
      if (state.exceptions.length > 1000) state.exceptions.shift();
      exceptionListeners.forEach(listener => listener(uncaught));
    },
    onException(listener) {
      exceptionListeners.add(listener);
      return () => exceptionListeners.delete(listener);
    },
  };
  scripts.add(url, module);
  scripts.watchDynamicImports(w.PerformanceObserver);
  // The page's clock is told with the hello; until then the worker's own.
  const network = new WorkerNetwork(w, resolve, w.performance.timeOrigin);
  // From its first request: the page's offline as it was when the worker started.
  if (startOffline) network.pageOffline = startOffline;
  state.network = network;

  // The page's messages: the hello is the agent's; a module worker's wait till its script ran, as
  // they would before its first listener.
  let ready = !module && !waiting;
  const held: MessageEvent[] = [];
  /** A held message is being given to the worker's listeners: not to hold again. */
  let releasing = false;
  let control: MessagePort | undefined;
  let loaded = false;
  w.addEventListener('message', event => {
    const data: unknown = event.data;
    if (
      typeof data === 'object' &&
      data !== null &&
      Reflect.get(data, HELLO) === 1 &&
      event.ports.length === 2 &&
      !control
    ) {
      event.stopImmediatePropagation();
      const [port, own] = event.ports as [MessagePort, MessagePort];
      control = own;
      // What the page's sessions have offline, from the probe (domains/network/worker-conditions.ts).
      own.onmessage = (message: MessageEvent<PortMessage>) => {
        if (message.data.pageOffline) network.pageOffline = message.data.pageOffline;
        const changed = message.data.timeLocale;
        if (changed) Object.assign(timeLocale, { timeZone: changed.timeZone, locale: changed.locale });
      };
      if (loaded) control.postMessage({ loaded: 1 } satisfies PortMessage);
      if (failure) report(...failure);
      const pageTimeOrigin = Reflect.get(data, 't');
      if (typeof pageTimeOrigin === 'number') {
        const perf = w.performance;
        network.now = () => perf.timeOrigin + perf.now() - pageTimeOrigin;
      }
      guard(() => connect(port, state));
      return;
    }
    if (!ready && !releasing) {
      event.stopImmediatePropagation();
      held.push(event);
    }
  });
  replaceMethod<() => void>(w, 'close', () => ({
    apply(target, self, args) {
      control?.postMessage({ closed: 1 } satisfies PortMessage);
      return Reflect.apply(target, self, args);
    },
  }));
  /** How the page's script failed, for the page to fire on the Worker; kept till the port comes. */
  let failure: [NonNullable<PortMessage['failed']>, boolean] | undefined;
  /** Whether the classic script ran to its end. */
  let ran = false;
  /** Tells the page; a script that never ran leaves a worker the browser would have ended. */
  const report = (failed: NonNullable<PortMessage['failed']>, end: boolean) => {
    failure = [failed, end];
    if (!control) return;
    // As the worker's own message, not on the control port: the page gets a port's messages and
    // the worker's in no set order, and its listeners must see the error before what the worker
    // posts after it (a module that throws once it set onmessage answers the messages held).
    nativePost.call(w, { [HELLO]: FAILED, failed });
    if (end) w.close();
  };
  // A classic script that failed to load or to parse throws out of importScripts(): no uncaught
  // error in the worker, but the page's error event as the browser fires it, without our call.
  w.addEventListener('error', event => {
    const error: unknown = event.error;
    if (module || ran || !(error instanceof Error)) return;
    const missing = error.name === 'NetworkError' && error.message.includes(`'${url}'`);
    const syntax = error instanceof SyntaxError && event.filename === url;
    if (!missing && !syntax) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const message = `Uncaught SyntaxError: ${error.message.replace(IMPORT_SCRIPTS, '')}`;
    // Chrome reports the SyntaxError on the worker's session, as its own uncaught error; a missing
    // script, nothing.
    if (syntax) {
      const own = new SyntaxError(error.message.replace(IMPORT_SCRIPTS, ''));
      own.stack = `SyntaxError: ${own.message}`;
      guard(() =>
        state.exception({ error: own, message, url, line: event.lineno, column: event.colno, inPromise: false })
      );
    }
    report(missing ? {} : { message, filename: url, lineno: event.lineno, colno: event.colno }, missing);
  });
  hookErrors(state);
  const tellResumed = () => control?.postMessage({ resumed: 1 } satisfies PortMessage);
  // Loaded (a blob's text read already, scripts.ts): the page's revocation of it, which the probe
  // holds back till then, takes effect.
  const done = () => {
    loaded = true;
    control?.postMessage({ loaded: 1 } satisfies PortMessage);
  };
  /** The page's messages held so far, to the module's listeners now, in their order. */
  // One a task, as the browser delivers them, so that what one message's listener awaits settles
  // before the next; those that come meanwhile wait behind them.
  let draining = false;
  const release = () => {
    if (ready || draining) return;
    draining = true;
    const next = () => {
      const event = held.shift();
      if (!event) {
        ready = true;
        draining = false;
        return;
      }
      releasing = true;
      try {
        w.dispatchEvent(
          new MessageEvent(event.type, {
            data: event.data,
            ports: [...event.ports],
            origin: event.origin,
            lastEventId: event.lastEventId,
          })
        );
      } finally {
        releasing = false;
      }
      setTimeout(next);
    };
    next();
  };
  /** Runs the page's classic script, then gives it the messages held while the worker waited. */
  const runClassic = () => {
    try {
      nativeImportScripts.call(w, url);
      ran = true;
    } finally {
      done();
      release();
    }
  };
  if (!module) {
    // Held, a task of its own once told to run: what it throws is the worker's uncaught error.
    if (waiting)
      state.resume = () => {
        tellResumed();
        setTimeout(runClassic);
      };
    else runClassic();
    return;
  }
  // The browser delivers a module worker's messages once its module ran up to its first await:
  // here, after the task where it adds its first message listener, or once it is done.
  const add = w.addEventListener;
  const onmessage = Object.getOwnPropertyDescriptor(w, 'onmessage');
  // Kept, forwarding, once the module started.
  let starting = false;
  const started = () => {
    if (starting) return;
    starting = true;
    setTimeout(release);
  };
  // Where the browser's are, with their attributes: EventTarget.prototype's method, the global's
  // own onmessage.
  replaceMethod<typeof add>(w, 'addEventListener', () => ({
    apply(target, self, args: unknown[]) {
      const result = Reflect.apply(target, self, args);
      if (self === w && args[0] === 'message') started();
      return result;
    },
  }));
  const { get, set } = onmessage ?? {};
  if (onmessage && get && set)
    Object.defineProperty(w, 'onmessage', {
      ...onmessage,
      get,
      set: hideIn(set, {
        apply(target, self, args) {
          if (self === w) started();
          return Reflect.apply(target, self, args);
        },
      }),
    });
  // Dynamic import: the module's own imports resolve against its URL, as they would.
  const runModule = () =>
    import(/* @vite-ignore */ url).then(
      () => {
        done();
        release();
      },
      (error: unknown) => {
        done();
        // A module that failed to load or to parse: a plain error event, as the browser's, and no
        // worker. One that threw: an ErrorEvent at the throw, and the worker goes on.
        const frame = parseStack(error instanceof Error ? error.stack : undefined, () => '').find(
          f => f.url && !f.url.includes(WORKER_SCRIPT)
        );
        if (!frame) return report({}, true);
        // The worker's own uncaught error too, as Chrome reports a module that throws on its session.
        guard(() =>
          state.exception({
            error,
            message: `Uncaught ${String(error)}`,
            url: frame.url,
            line: frame.lineNumber + 1,
            column: frame.columnNumber + 1,
            inPromise: false,
          })
        );
        report(
          {
            message: `Uncaught ${String(error)}`,
            filename: frame.url,
            lineno: frame.lineNumber + 1,
            colno: frame.columnNumber + 1,
          },
          false
        );
        release();
      }
    );
  if (waiting)
    state.resume = () => {
      tellResumed();
      void runModule();
    };
  else void runModule();
}

/** What importScripts() puts before the message of an error of the script it ran. */
const IMPORT_SCRIPTS = /^Failed to execute 'importScripts' on 'WorkerGlobalScope': /;

let nativeImportScripts: (...urls: string[]) => void = () => {};

/**
 * `self.location` as it would be: the page's script's URL, not the agent's. The worker's own
 * WorkerLocation stays; its prototype's getters and toString give the page's script's parts for it.
 */
function patchLocation(url: URL) {
  const location: unknown = w.location;
  const proto = w.WorkerLocation?.prototype;
  if (!proto) return;
  for (const key of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (!descriptor?.get) continue;
    Object.defineProperty(proto, key, {
      ...descriptor,
      get: hideIn(descriptor.get, {
        apply: (target, self, args) => (self === location ? url[key] : Reflect.apply(target, self, args)),
      }),
    });
  }
  replaceMethod<() => string>(proto, 'toString', () => ({
    apply: (target, self, args) => (self === location ? url.href : Reflect.apply(target, self, args)),
  }));
}

/** The APIs that take a URL resolve it against the page's script's URL, as they would. */
function rebaseUrls(resolve: (url: string) => string, imported: (url: string) => void) {
  const rebase = (value: unknown) => {
    if (typeof value !== 'string' && !(value instanceof URL)) return value;
    try {
      return resolve(String(value));
    } catch {
      return value;
    }
  };
  // Where the browser's is: WorkerGlobalScope.prototype.
  const native = replaceMethod<(...urls: string[]) => void>(w, 'importScripts', () => ({
    apply(target, self, args: unknown[]) {
      const urls = args.map(rebase);
      const result = Reflect.apply(target, self, urls);
      // Each loaded and run: the Debugger's scripts.
      for (const url of urls) if (typeof url === 'string') imported(url);
      return result;
    },
  }));
  if (native) nativeImportScripts = native;
  for (const name of ['Request', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker'] as const) {
    const ctor: unknown = Reflect.get(w, name);
    if (typeof ctor !== 'function') continue;
    const proxy = hideIn(ctor, {
      construct: (target, args: unknown[], newTarget) =>
        Reflect.construct(target, args.length ? [rebase(args[0]), ...args.slice(1)] : args, newTarget),
    });
    Object.defineProperty(ctor.prototype, 'constructor', { value: proxy, writable: true, configurable: true });
    Reflect.set(w, name, proxy);
  }
}

function hookErrors(state: WorkerState) {
  w.addEventListener('error', event => {
    guard(() =>
      state.exception({
        error: event.error,
        message: event.message,
        url: event.filename,
        line: event.lineno,
        column: event.colno,
        inPromise: false,
      })
    );
  });
  w.addEventListener('unhandledrejection', event => {
    guard(() => state.exception({ error: event.reason, message: '', url: '', line: 0, column: 0, inPromise: true }));
  });
}

/**
 * Puts the user agent the sessions override on the worker's navigator as Chrome does when it is set on
 * the worker's own session: its client hints (userAgentData) and languages, not navigator.userAgent,
 * appVersion or platform. Cleared, the languages stay those of the last override, as in Chrome.
 */
function applyUserAgent(state: WorkerState) {
  const settings = [...(state.network?.settings.values() ?? [])].reverse();
  const ua = settings.find(s => s.userAgent)?.userAgent;
  const nav = w.navigator;
  // Chrome keeps the languages of the last override once it is cleared, not the language.
  for (const key of ['userAgentData', 'language']) Reflect.deleteProperty(nav, key);
  if (!ua) {
    if (startUserAgent?.meta) setUserAgentData(startUserAgent.meta);
    return;
  }
  const meta = ua.userAgentMetadata;
  setUserAgentData({
    brands: (meta?.brands ?? []).map(({ brand, version }) => ({ brand, version })),
    mobile: meta?.mobile ?? false,
    platform: meta?.platform ?? '',
  });
  if (ua.acceptLanguage) {
    const languages = ua.acceptLanguage.split(',').map(l => l.trim());
    Object.defineProperty(nav, 'language', { value: (languages[0] ?? '').split(';')[0], configurable: true });
    Object.defineProperty(nav, 'languages', { value: Object.freeze(languages), configurable: true });
  }
}

/**
 * Puts the page's user agent override the worker was started under on its navigator, as Chrome
 * does: its user agent, appVersion and client hints, not its platform or languages.
 */
function applyStartUserAgent() {
  if (!startUserAgent) return;
  const { userAgent } = startUserAgent;
  const slash = userAgent.indexOf('/');
  const nav = w.navigator;
  Object.defineProperty(nav, 'userAgent', { value: userAgent, configurable: true });
  Object.defineProperty(nav, 'appVersion', {
    value: slash < 0 ? userAgent : userAgent.slice(slash + 1),
    configurable: true,
  });
  if (startUserAgent.meta) setUserAgentData(startUserAgent.meta);
}

function setUserAgentData(low: NonNullable<PageUserAgent['meta']>) {
  Object.defineProperty(w.navigator, 'userAgentData', {
    value: Object.defineProperties(
      { ...low },
      {
        getHighEntropyValues: { value: () => Promise.resolve({ ...low }) },
        toJSON: { value: () => low },
      }
    ),
    configurable: true,
  });
}

/** Serves the page's sessions over the port. */
function connect(port: MessagePort, state: WorkerState) {
  const sessions = new Map<string, { session: CdpSession; close: () => void }>();
  port.onmessage = (event: MessageEvent<PortMessage>) => {
    const { s, m, open, close } = event.data;
    if (typeof s !== 'string') return;
    if (open && !sessions.has(s)) {
      const session = new CdpSession();
      const settings = noSettings();
      const closeSession = openSession(session, state, settings);
      session.onMessage(message => port.postMessage({ s, m: message } satisfies PortMessage));
      sessions.set(s, { session, close: closeSession });
    } else if (close) {
      sessions.get(s)?.close();
      sessions.delete(s);
    } else if (typeof m === 'string') {
      void sessions.get(s)?.session.dispatch(m);
    }
  };
}

// Last: what start() uses is defined above.
if ((kind === CLASSIC || kind === MODULE) && script) start(script, kind === MODULE);
