// Early-capture probe.
//
// Load it as the first synchronous script of a page (probe.iife.js). It hooks console,
// uncaught errors, fetch/XHR and WebSocket once, keeps recent events in ring buffers, and the CDP
// agent reads those buffers later. The CDP agent installs it itself when no earlier
// probe exists, so every API is hooked exactly once either way.
import { hookMedia, mediaState } from './media';
import { hookNetwork, keep, now, type NetworkSink } from './network';
import { captureNatives, captureTop, hide } from './natives';
import {
  PROBE_KEY,
  type ListenerRecord,
  type Probe,
  type ProbeLog,
  type ProbeRequest,
  type SocketRecord,
  type ToolRecord,
} from './types';

import { isShellPage, newTab, readShellConfig, tabId, writeShellDocument } from './shell';
import { CLIENT_TAB } from './messages';

export * from './types';
export * from './shell';
// The copy of the emulation that the early bundle applies (domains/emulation/page-api/early.ts).
export { EMULATION_KEY, takeCopy } from './early-copy';
export { cdnFrontendUrl } from './trust';
export { keep } from './network';

/** The probe keeps everything up to a coarse bound, for pages that never load the CDP agent. */
const LIMIT = 10_000;
const MAX_TOOL_OUTCOMES = 50;

/** The browser's own `console.error`, if the page had not wrapped it: for devtools-anywhere's own errors. */
let ownError: (...args: unknown[]) => void = () => {};

/** @internal */
export function installProbe(): Probe {
  const w = window;
  const existing: Probe | undefined = Reflect.get(w, PROBE_KEY);
  if (existing) return existing;
  // Before the console is hooked: our own errors go to the browser's console only. One the page
  // wrapped already (an error reporter's) would hand them to the page: they are dropped then.
  const error = console.error;
  if (/\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(error))) ownError = error.bind(console);

  const logs: ProbeLog[] = [];
  const requests: ProbeRequest[] = [];
  const logListeners = new Set<(entry: ProbeLog) => void>();
  const requestListeners = new Set<(record: ProbeRequest) => void>();
  const sockets: SocketRecord[] = [];
  const socketListeners = new Set<(record: SocketRecord) => void>();

  const shadowRootListeners = new Set<(root: ShadowRoot) => void>();
  const animationListeners = new Set<(changed: Animation | AnimationEffect) => void>();
  const hooked = new WeakSet<Console>();
  /** Records, and other windows' probes, taken into this one. */
  const adopted = new WeakSet<object>();
  const ownProbe = (win: Window): Probe | undefined => {
    const found: Probe | undefined = Reflect.get(win, PROBE_KEY);
    return found === probe ? undefined : found;
  };
  const animProto = w.Animation?.prototype;
  const own = (name: string) => Object.getOwnPropertyDescriptor(animProto, name);
  // Before hookListeners() and hookShadowRoots() below.
  const natives = captureTop();
  const table = captureNatives();
  const media = mediaState(natives);
  const probe: Probe = {
    mask: hide,
    version: 1,
    hookNetwork(win, frame) {
      // A window with its own probe keeps that probe's hooks: its records, from the start, are
      // tagged and taken into this one's buffers.
      const other = ownProbe(win);
      if (!other) {
        // Its requests' failures and details come from shell mode's worker too, to its own window.
        const worker = readShellConfig()?.serviceWorker;
        return hookNetwork(probe, sink, win, listen, frame, worker);
      }
      if (adopted.has(other)) return;
      adopted.add(other);
      const take = (rec: ProbeRequest) => {
        rec.frame ??= frame?.();
        if (adopted.has(rec)) return sink.update(rec, {});
        adopted.add(rec);
        sink.add(rec);
      };
      // Renumbered once, in this probe's sequence.
      const socket = (rec: SocketRecord) => {
        if (!adopted.has(rec)) {
          adopted.add(rec);
          rec.requestId = '';
        }
        sink.socket(rec);
      };
      other.requests.forEach(take);
      other.onRequest(take);
      other.sockets.forEach(socket);
      other.onSocket(socket);
    },
    logs,
    requests,
    onLog(listener) {
      logListeners.add(listener);
      return () => logListeners.delete(listener);
    },
    onRequest(listener) {
      requestListeners.add(listener);
      return () => requestListeners.delete(listener);
    },
    sockets,
    onSocket(listener) {
      socketListeners.add(listener);
      return () => socketListeners.delete(listener);
    },
    clearLogs() {
      logs.length = 0;
    },
    hookWindow(win) {
      // Once per global object: the initial about:blank's is kept by the document replacing it.
      const realm = win.console;
      if (hooked.has(realm)) return;
      hooked.add(realm);
      // The document at the time, for the same reason. Not a copy: a console call's stack is a
      // getter, formatted only when read.
      const add = (entry: ProbeLog) => addLog(Object.assign(entry, { inDocument: win.document }));
      // A document that loaded a probe itself is hooked by that one, from before this one knew
      // of it: its records are taken from it instead, those from before first.
      const other = ownProbe(win);
      if (other) {
        other.logs.forEach(add);
        other.onLog(add);
        other.onShadowRoot(root => {
          probe.shadowRoots.set(root.host, root);
          shadowRootListeners.forEach(fn => fn(root));
        });
        other.onAnimation(animation => animationListeners.forEach(fn => fn(animation)));
        return;
      }
      hookConsole(add, win);
      hookDebugger(add, win);
      hookErrors(add, win);
      hookShadowRoots(probe.shadowRoots, shadowRootListeners, win);
      hookAnimations(animationListeners, win);
      hookMedia(win, media);
      hookObservers(probe, win);
    },
    shadowRoots: new WeakMap(),
    onShadowRoot(listener) {
      shadowRootListeners.add(listener);
      return () => void shadowRootListeners.delete(listener);
    },
    onAnimation(listener) {
      animationListeners.add(listener);
      return () => void animationListeners.delete(listener);
    },
    // Before hookAnimations() below.
    animation: animProto && {
      play: animProto.play,
      pause: animProto.pause,
      rate: own('playbackRate'),
      time: own('currentTime'),
    },
    css: w.CSS && { CSS: w.CSS, supports: w.CSS.supports },
    top: natives,
    natives: table,
    media: { set: media.set },
    listeners: new WeakMap(),
    ownUrls: new Set(),
    // Old WebViews without fetch: a rejection callers handle like any failed request.
    fetch: w.fetch ? w.fetch.bind(w) : () => Promise.reject(new TypeError('fetch is not available')),
    WebSocket: w.WebSocket,
    tools: new Map(),
    limits: { logs: LIMIT, requests: LIMIT, sockets: LIMIT, socketEvents: LIMIT, body: 5 * 1024 * 1024 },
  };
  Object.defineProperty(w, PROBE_KEY, { value: probe });

  function addLog(entry: ProbeLog) {
    logs.push(entry);
    keep(logs, probe.limits.logs);
    logListeners.forEach(fn => fn(entry));
  }

  hookConsole(addLog);
  hookDebugger(addLog);
  hookErrors(addLog);
  hookShadowRoots(probe.shadowRoots, shadowRootListeners, w);
  hookAnimations(animationListeners, w);
  // The network hooks' own listeners are not the page's.
  const listen = EventTarget.prototype.addEventListener;
  hookListeners(probe.listeners);
  // After the listener wrapper, which it then wraps: the options a page gives are converted once, by the media hook, and
  // the wrapper is given the converted ones (media.ts).
  hookMedia(w, media);
  hookModelContext(probe.tools);
  hookObservers(probe, w);

  let seq = 0;
  const sink: NetworkSink = {
    add(rec) {
      rec.requestId = 'probe.' + ++seq;
      requests.push(rec);
      keep(requests, probe.limits.requests);
      requestListeners.forEach(fn => fn(rec));
      return rec;
    },
    update(rec, patch) {
      Object.assign(rec, patch);
      requestListeners.forEach(fn => fn(rec));
    },
    socket(rec) {
      if (!rec.requestId) {
        rec.requestId = 'probe.' + ++seq;
        sockets.push(rec);
        keep(sockets, probe.limits.sockets);
      }
      socketListeners.forEach(fn => fn(rec));
    },
    requests,
  };
  const shell = readShellConfig();
  // A shell starting is a new DevTools for the tab, with an id of its own: the tab's sessionStorage may have been
  // copied from another one (window.open() copies it, measured on Chrome 159), id included.
  if (shell && window === top) newTab();
  hookNetwork(probe, sink, w, listen, undefined, shell?.serviceWorker);
  if (shell?.serviceWorker) register(w, shell.serviceWorker);

  if (shell && window === top) {
    // When it refuses (a loop), the page loads on its own: probe.ts sees no config left.
    writeShellDocument(shell);
  } else if (shell && isShellPage()) {
    // Load the bundle that connects this page to the shell; capture continues meanwhile.
    const script = document.createElement('script');
    script.src = shell.bundle;
    probe.ownUrls.add(script.src);
    document.documentElement.appendChild(script);
  }

  return probe;
}

// ---- debugger ----

/** Called instead of each `debugger` statement by the shell's Service Worker (service-worker.ts DEBUGGER_CALL). */
const DEBUGGER_HOOK = '_$dbg';

/** Statements cannot be paused at: the shell's Service Worker makes each `debugger` log a warning. */
/**
 * Tells shell mode's worker which tab the window's document is in (messages.ts, CLIENT_TAB); not a worker of the
 * site's own that controls it instead (its URL differs from ours in more than the query).
 */
function register(w: Window, serviceWorker: string) {
  try {
    const controller = w.navigator.serviceWorker?.controller;
    const ours = new URL(serviceWorker, w.location.href);
    const url = controller && new URL(controller.scriptURL);
    if (url && url.origin === ours.origin && url.pathname === ours.pathname)
      controller.postMessage({ type: CLIENT_TAB, tab: tabId() });
  } catch {
    // An opaque origin.
  }
}

function hookDebugger(addLog: (entry: ProbeLog) => void, w: Window = window) {
  Object.defineProperty(w, DEBUGGER_HOOK, {
    value() {
      const error = new Error();
      addLog({
        kind: 'console',
        type: 'debugger',
        args: [],
        time: now(),
        // The hook's own frame is dropped like the console wrapper's.
        get stack() {
          return error.stack;
        },
      });
    },
  });
}

// ---- console ----

/**
 * Records console calls as they are made; the CDP agent turns them into entries. Only what
 * cannot be known later is decided here: which calls log nothing (V8 drops calls without
 * arguments except group, groupCollapsed, groupEnd and trace, and passing asserts), labels
 * (their toString runs once, at the call), and counter and timer state.
 */
function hookConsole(addLog: (entry: ProbeLog) => void, w: Window & typeof globalThis = window) {
  const console = w.console;
  const counts: Record<string, number> = {};
  const timers: Record<string, number> = {};
  const names =
    'log debug info error warn dir dirxml table trace group groupCollapsed groupEnd clear assert count countReset time timeLog timeEnd';
  for (const name of names.split(' ')) {
    const orig: unknown = Reflect.get(console, name);
    if (typeof orig !== 'function') continue;
    Reflect.set(console, name, function (this: unknown, ...args: unknown[]) {
      const time = now();
      let entry = args;
      let fact: number | undefined;
      let keep: unknown = args.length || /^(group|trace|clear)/.test(name);
      if (/^(count|time)/.test(name)) {
        const [value = 'default', ...rest] = args;
        const label = String(value);
        entry = [label, ...rest];
        keep = 1;
        if (name === 'count') fact = counts[label] = (counts[label] || 0) + 1;
        // Misuses are logged as warnings; an existing timer keeps its start.
        else if (name === 'countReset') keep = !(label in counts) || ((counts[label] = 0), 0);
        else if (name === 'time') keep = label in timers || ((timers[label] = time), 0);
        else {
          fact = timers[label];
          if (name === 'timeEnd') delete timers[label];
        }
      } else if (name === 'assert') {
        keep = !args[0];
        entry = args.slice(1);
      }
      if (keep) {
        // V8 formats a stack only when it is read: most entries are never shown, and
        // formatting one on every call slows down pages that log a lot.
        const error = new Error();
        addLog({
          kind: 'console',
          type: name,
          args: entry,
          time,
          fact,
          get stack() {
            return error.stack;
          },
        });
      }
      return orig.apply(this, args);
    });
  }
}

// ---- shadow roots ----

/** Records shadow roots as they are attached: closed ones are not reachable otherwise. */
function hookShadowRoots(
  roots: WeakMap<Element, ShadowRoot>,
  listeners: Set<(root: ShadowRoot) => void>,
  w: Window & typeof globalThis
) {
  const proto = w.Element.prototype;
  const attachShadow = proto.attachShadow;
  if (!attachShadow) return;
  proto.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    roots.set(this, root);
    for (const listener of listeners) listener(root);
    return root;
  };
}

/**
 * Tells of every animation made with `animate()` or `new Animation()`, as they are made: those
 * `getAnimations()` never lists (no target, a target out of the document, finished or cancelled
 * before anyone looked) are in Chrome's Animations panel too. Nothing is kept here.
 */
function hookAnimations(listeners: Set<(changed: Animation | AnimationEffect) => void>, w: Window & typeof globalThis) {
  const ctor = w.Animation;
  const proto = w.Element.prototype;
  const animate = proto.animate;
  if (!ctor || !animate) return;
  // A listener's error is ours, not the page's: it must neither fail the page's call (nor stop the
  // other listeners), nor pass for one the page's call threw, nor reach the page's error handlers
  // or the Console panel. Written to the browser's own console, with the console unhooked.
  const tell = (animation: Animation) => {
    for (const listener of listeners)
      try {
        listener(animation);
      } catch (error) {
        ownError('devtools-anywhere: internal error in an animation listener', error);
      }
    return animation;
  };
  // Proxies of the page's functions, not functions of our own: their name and length stay the
  // page's, and calls without `new`, or on another `this`, throw as before. `toString()` keeps the
  // native form but loses the name: "function () { [native code] }" for "function animate() {...}".
  proto.animate = new Proxy(animate, { apply: (f, self, args) => tell(Reflect.apply(f, self, args)) });
  // And on whatever plays, pauses, ends or moves one: ended ones are not looked at every frame, and
  // getAnimations() may miss them, while reverse(), a new rate or a new time runs one again;
  // pausing one is reported too.
  const animProto = ctor.prototype;
  const after = <F extends Function>(f: F) =>
    new Proxy(f, {
      apply: (target, self, args) => {
        Reflect.apply(target, self, args);
        tell(self);
      },
    });
  // An effect given another timing or other keyframes is told of itself: it does not name its animation.
  for (const [proto, names] of [
    [animProto, 'play pause cancel reverse finish updatePlaybackRate'],
    [w.AnimationEffect?.prototype, 'updateTiming'],
    [w.KeyframeEffect?.prototype, 'setKeyframes'],
  ] as const)
    for (const name of names.split(' ')) {
      const f: unknown = proto && Reflect.get(proto, name);
      if (typeof f === 'function') Reflect.set(proto, name, after(f));
    }
  for (const name of ['currentTime', 'startTime', 'playbackRate', 'effect']) {
    const own = Object.getOwnPropertyDescriptor(animProto, name);
    if (own?.set) Object.defineProperty(animProto, name, { ...own, set: after(own.set) });
  }
  // Subclasses and `instanceof` work through it; `constructor` names it, so that
  // `animation.constructor === Animation` holds as before.
  const proxy = new Proxy(ctor, {
    construct: (target, args, newTarget) => tell(Reflect.construct(target, args, newTarget)),
  });
  Object.defineProperty(animProto, 'constructor', { value: proxy });
  w.Animation = proxy;
}

// ---- mutation observers ----

/** Has the agent take the records of its own writes out of those the page's observers get (Probe.onRecords). */
function hookObservers(probe: Probe, w: Window & typeof globalThis) {
  const ctor = w.MutationObserver;
  const proto = ctor.prototype;
  const RealmProxy = w.Proxy;
  const value = hide(w, ctor, {
    construct(target, args, newTarget) {
      const [callback, ...rest] = args;
      // Of the window's own realm, as the browser reports the callback's errors to that window.
      if (typeof callback === 'function')
        args = [
          new RealmProxy(callback, {
            apply(f, self, given) {
              probe.onRecords?.(given[0]);
              if (given[0].length) Reflect.apply(f, self, given);
            },
          }),
          ...rest,
        ];
      return Reflect.construct(target, args, newTarget);
    },
  });
  for (const name of ['MutationObserver', 'WebKitMutationObserver'])
    if (Reflect.get(w, name) === ctor) Reflect.set(w, name, value);
  Object.defineProperty(proto, 'constructor', { value });
  proto.takeRecords = hide(w, proto.takeRecords, {
    apply(f, self, args) {
      const records = Reflect.apply(f, self, args);
      probe.onRecords?.(records);
      return records;
    },
  });
}

// ---- WebMCP ----

/**
 * Records where each WebMCP tool was registered, and what its `execute` returns or throws:
 * the browser's `executeTool` gives only JSON text, or the fact that the tool failed.
 */
function hookModelContext(tools: Probe['tools']) {
  const ctor: unknown = Reflect.get(window, 'ModelContext');
  const proto: unknown = typeof ctor === 'function' ? ctor.prototype : undefined;
  const registerTool: unknown = proto && Reflect.get(proto, 'registerTool');
  if (!proto || typeof registerTool !== 'function') return;
  Reflect.set(proto, 'registerTool', function (this: unknown, tool: unknown, ...rest: unknown[]) {
    const execute: unknown = tool && typeof tool === 'object' ? Reflect.get(tool, 'execute') : undefined;
    let kept: { name: string; record: ToolRecord } | undefined;
    if (tool && typeof tool === 'object' && typeof execute === 'function') {
      const record: ToolRecord = { stack: new Error().stack, outcomes: [] };
      kept = { name: String(Reflect.get(tool, 'name')), record };
      const settle = (threw: boolean, value: unknown) => {
        // Calls nobody takes the outcome of (another agent's) must not pile up.
        if (record.outcomes.push({ threw, value }) > MAX_TOOL_OUTCOMES) record.outcomes.shift();
      };
      const done = (value: unknown) => {
        settle(false, value);
        return value;
      };
      const fail = (value: unknown) => {
        settle(true, value);
        throw value;
      };
      const wrapped = function (this: unknown, ...args: unknown[]) {
        try {
          const result: unknown = Reflect.apply(execute, this, args);
          return result instanceof Promise ? result.then(done, fail) : done(result);
        } catch (error) {
          return fail(error);
        }
      };
      // Only `execute` is replaced: the other fields are read from the page's object as is,
      // including getters and fields on its prototype (a class instance).
      tool = new Proxy(tool, {
        get: (target, key) => (key === 'execute' ? wrapped : Reflect.get(target, key)),
      });
    }
    const registered: unknown = Reflect.apply(registerTool, this, [tool, ...rest]);
    // Kept only once the browser accepted the tool, and only while it stays registered: the
    // record holds the tool's last results, and a later tool of the same name needs its own.
    if (kept) {
      const { name, record } = kept;
      tools.set(name, record);
      const options = rest[0];
      const signal: unknown = options && typeof options === 'object' ? Reflect.get(options, 'signal') : undefined;
      if (signal instanceof AbortSignal) {
        if (signal.aborted) forgetTool(tools, name, record);
        else signal.addEventListener('abort', () => forgetTool(tools, name, record), { once: true });
      }
    }
    return registered;
  });
  const unregisterTool: unknown = Reflect.get(proto, 'unregisterTool');
  if (typeof unregisterTool === 'function')
    Reflect.set(proto, 'unregisterTool', function (this: unknown, name: unknown, ...rest: unknown[]) {
      const result: unknown = Reflect.apply(unregisterTool, this, [name, ...rest]);
      tools.delete(String(name));
      return result;
    });
}

function forgetTool(tools: Probe['tools'], name: string, record: ToolRecord) {
  if (tools.get(name) === record) tools.delete(name);
}

// ---- event listeners ----

/**
 * Records listeners as the DOM keeps them: duplicates are ignored, `once` listeners are forgotten after they run,
 * and a listener whose `signal` is aborted is gone from then on: its record is dropped at the next
 * listener added to the target, and is not listed before that (the DOMDebugger domain leaves it out), with no `abort`
 * listener of the probe's on the signal: one there would come after the page's own, which may stop the abort event or
 * add the listener again, and would hold the target for as long as the signal lives.
 */
function hookListeners(listeners: WeakMap<EventTarget, ListenerRecord[]>) {
  const proto = EventTarget.prototype;
  const add = proto.addEventListener;
  const remove = proto.removeEventListener;
  // Takes away the helper added alongside a `once` record (see below), for when the page removes the listener first.
  const cleanups = new WeakMap<ListenerRecord, () => void>();
  const captureOf = (options?: boolean | EventListenerOptions) =>
    typeof options === 'boolean' ? options : !!options?.capture;

  proto.addEventListener = function (this: EventTarget, type, listener, options) {
    // Unqualified calls like addEventListener('load', f) run on the global object.
    const target: EventTarget = this ?? globalThis;
    const opts = typeof options === 'object' ? options : undefined;
    const capture = captureOf(options);
    const signal = opts?.signal;
    let found = listeners.get(target);
    // The records of the listeners an aborted signal has removed go now: one of them may be this listener's.
    if (found) for (let i = found.length; i--;) if (found[i]?.signal?.aborted) found.splice(i, 1);
    if (
      !listener ||
      signal?.aborted ||
      found?.some(r => r.type === type && r.listener === listener && r.capture === capture)
    )
      return add.call(this, type, listener, options);
    if (!found) listeners.set(target, (found = []));
    const list = found;
    // Unless the page says, touchstart, touchmove, wheel and mousewheel listeners of the window, the document, its
    // root and body are passive (the DOM's default passive value), as Chrome lists them.
    // A type that is not a string is not tested here: converting it may throw, which is the browser's to do.
    const doc = (target as Node).ownerDocument;
    const passive =
      opts?.passive !== undefined
        ? !!opts.passive
        : typeof type === 'string' &&
          /^(touch(start|move)|(mouse)?wheel)$/.test(type) &&
          (target === (target as Window).window ||
            (target as Node).nodeType === 9 ||
            (!!doc && (target === doc.documentElement || target === doc.body)));
    const record: ListenerRecord = { type, listener, capture, passive, once: !!opts?.once, signal };
    // A method keeps its name through minification, so browser DevTools attached to the
    // page (which also list this helper) show what it is.
    const forget = {
      devtoolsAnywhereForget() {
        const i = list.indexOf(record);
        if (i >= 0) list.splice(i, 1);
      },
    }.devtoolsAnywhereForget;
    // Before the page's listener: where this one runs, that one runs next, even if it stops the event for the
    // listeners after it. Added after it, a listener that did so would leave this one on the target. It is added
    // to the target with the page's signal as its option (no listener on the signal itself), so the browser
    // removes both when that is aborted.
    if (record.once) add.call(target, type, forget, { capture, once: true, signal } as AddEventListenerOptions);
    try {
      add.call(this, type, listener, options);
    } catch (e) {
      if (record.once) remove.call(target, type, forget, { capture });
      throw e;
    }
    list.push(record);
    if (record.once) cleanups.set(record, () => remove.call(target, type, forget, { capture }));
  };

  proto.removeEventListener = function (this: EventTarget, type, listener, options) {
    remove.call(this, type, listener, options);
    const list = listeners.get(this ?? globalThis);
    const capture = captureOf(options);
    const i = list ? list.findIndex(r => r.type === type && r.listener === listener && r.capture === capture) : -1;
    if (!list || i < 0) return;
    const [record] = list.splice(i, 1);
    if (record) cleanups.get(record)?.();
  };
}

// ---- uncaught errors ----

/** The stack of a thrown value, if it has a string one: page values may have anything there. */
function stackOf(value: unknown): string | undefined {
  try {
    const stack: unknown = (value as { stack?: unknown } | null | undefined)?.stack;
    return typeof stack === 'string' ? stack : undefined;
  } catch {
    return undefined;
  }
}

function hookErrors(addLog: (entry: ProbeLog) => void, w: Window & typeof globalThis = window) {
  w.addEventListener('error', e => {
    if (!(e instanceof w.ErrorEvent)) return;
    addLog({
      kind: 'exception',
      text: 'Uncaught',
      error: e.error !== undefined ? e.error : e.message,
      time: now(),
      stack: stackOf(e.error),
      url: e.filename,
      line: e.lineno,
      column: e.colno,
    });
  });
  w.addEventListener('unhandledrejection', e => {
    addLog({
      kind: 'exception',
      text: 'Uncaught (in promise)',
      error: e.reason,
      time: now(),
      stack: stackOf(e.reason),
    });
  });
}
