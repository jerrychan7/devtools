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
} from '../worker/protocol';
import { allowsWorker } from './csp';
import { earlyHandle, openerTells, openerTimeLocale } from '../domains/emulation/page-api/early-handle';
import { PROBE_KEY } from './types';
import { hide } from './natives';
import type { WorkerPolicy } from './worker-policy';

/** A dedicated worker the page started, with the port to its agent. */
export interface WorkerRecord {
  /** The URL of the page's script, resolved: the target's URL, as in Chrome. */
  readonly url: string;
  /** The port to the worker's agent; messages wait in it until the page's agent listens. */
  readonly port: MessagePort;
  /** The name the page gave it: the target's title, as in Chrome. */
  readonly name: string;
  /** Whether the worker is gone: terminated by the page, or closed by itself. */
  ended: boolean;
  /** The id of the frame that started it: a same-origin iframe's; undefined for the top one. */
  frameId?: (() => string) | undefined;
  /** The probe's own port to the worker's agent. */
  readonly control?: MessagePort;
  /** Whether the worker is held till a client tells it to run (WorkerRegistry.waitForDebugger). */
  waiting?: boolean;
}

export interface WorkerRegistry {
  readonly list: WorkerRecord[];
  /**
   * Whether new workers are held till a client tells them to run, as Chrome holds them while a
   * client auto-attaches with waitForDebuggerOnStart; set by the Target domain.
   */
  waitForDebugger: boolean;
  /** The page's user agent override, which Chrome gives workers started while it is on; set by the agent. */
  pageUserAgent?: PageUserAgent | undefined;
  /** What the page's sessions have offline, which Chrome applies to its workers' requests; set by the agent. */
  pageOffline: NonNullable<PortMessage['pageOffline']>;
  /** The page's time zone and locale overrides, which Chrome gives its workers, running and new; set by the agent. */
  pageTimeLocale?: PortMessage['timeLocale'];
  /** Listens to new workers; returns its removal. */
  onWorker(listener: (record: WorkerRecord) => void): () => void;
  /** Listens to workers ending; returns its removal. */
  onEnd(listener: (record: WorkerRecord) => void): () => void;
  /** Hooks the workers of a same-origin iframe's window, of the frame `frameId` gives; once per window. */
  hookWindow(win: Window & typeof globalThis, frameId: () => string): void;
}

/** How long, in ms, a blob URL the page revoked stays usable for a worker that has not loaded it. */
const REVOKE_DELAY = 10_000;

/** A worker started with the agent, till the agent says it runs, or the start fails. */
interface Starting {
  /** The page's messages meanwhile, cloned as posted (their transfers taken), for whichever worker runs. */
  queue: { data: unknown; transfer: Transferable[] }[];
  /** The browser's worker the page's worker became, when the agent's failed to start. */
  native?: Worker;
  up: boolean;
  /** The page's blob URL the worker has yet to load, if it was one. */
  blob?: string | undefined;
}

/**
 * Starts each dedicated worker of the page's origin (a same-origin script, or a blob: of the origin)
 * with the worker agent's script (next to the `bundle`) in front of the page's (src/cdp-agent/worker/), and hands
 * it two ports: the page's agent makes the worker a target of its own on it (domains/target/workers.ts).
 * Only when that script is of the page's origin, as a worker's script must be; data: URLs and other
 * origins' scripts are left as they are. `Worker`, its `postMessage` and `terminate` are the page's
 * as before to it (natives.ts, `hide`).
 *
 * The page's policies are known exactly where the shell's Service Worker saw its response (`policy`):
 * a worker is started with the agent only if they let the agent's script be a worker, ask for no
 * Trusted Types and set no embedder policy (csp.ts). Elsewhere only its `<meta>` policies are known,
 * and the agent is tried: a Trusted Types URL, or a construction that throws, gets the browser's
 * worker at once; an agent's worker that fails before it runs (blocked by a policy, its script
 * missing) is replaced by the browser's worker of the page's arguments, which gets the page's
 * messages so far and whose events the page's Worker fires.
 */
export function hookWorkers(
  top: Window & typeof globalThis,
  bundle: string,
  policy: WorkerPolicy | undefined
): WorkerRegistry | undefined {
  const agent = new URL(WORKER_SCRIPT, bundle).href;
  if (!top.Worker || !top.MessageChannel || new URL(agent).origin !== top.location.origin) return undefined;
  const list: WorkerRecord[] = [];
  const listeners = new Set<(record: WorkerRecord) => void>();
  const endListeners = new Set<(record: WorkerRecord) => void>();
  const byWorker = new WeakMap<Worker, WorkerRecord>();
  const starting = new WeakMap<Worker, Starting>();
  /** The windows hooked: a same-origin iframe's once, whatever document it shows next. */
  const hooked = new WeakSet<Window>();
  const registry: WorkerRegistry = {
    list,
    waitForDebugger: false,
    pageOffline: [],
    onWorker(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onEnd(listener) {
      endListeners.add(listener);
      return () => endListeners.delete(listener);
    },
    hookWindow(win, frameId) {
      if (hooked.has(win)) return;
      // An iframe that loaded the probe itself (its own, or the one the shell's Service Worker adds)
      // hooked its workers from its first script: they are taken over, with those it starts next.
      const own: unknown = Reflect.get(win, PROBE_KEY);
      const theirs = typeof own === 'object' && own !== null ? Reflect.get(own, 'workers') : undefined;
      if (theirs && theirs !== registry) {
        hooked.add(win);
        const adopt = (record: WorkerRecord) => {
          record.frameId = frameId;
          if (!list.includes(record)) list.push(record);
          listeners.forEach(listener => listener(record));
        };
        const child = theirs as WorkerRegistry;
        // What the page's agent sets on this registry holds for the iframe's workers too.
        for (const key of ['waitForDebugger', 'pageUserAgent', 'pageOffline', 'pageTimeLocale'] as const)
          Object.defineProperty(child, key, { get: () => registry[key], configurable: true });
        child.list.forEach(adopt);
        child.onWorker(adopt);
        child.onEnd(record => {
          const at = list.indexOf(record);
          if (at >= 0) list.splice(at, 1);
          endListeners.forEach(listener => listener(record));
        });
        return;
      }
      install(win, undefined, frameId);
    },
  };
  install(top, policy, undefined);
  // In a tab sharing its opener's time zone and locale (early-handle.ts), the workers are told of a
  // change before the command that makes it returns, as Chrome's are (measured on 159), also before
  // this page's agent loads and tells them too (time-locale.ts).
  const tells = openerTells(top);
  if (tells) {
    const tellWorkers = () => {
      const state = openerTimeLocale(top);
      const timeLocale = { timeZone: state?.timeZone, locale: state?.locale };
      if (state) for (const record of list) record.control?.postMessage({ timeLocale });
    };
    tells.add(tellWorkers);
    top.addEventListener('pagehide', () => tells.delete(tellWorkers));
    top.addEventListener('pageshow', () => tells.add(tellWorkers));
  }
  return registry;

  /**
   * Hooks the workers of window `w`: the top one's (the shell's policies known), or a same-origin
   * iframe's, whose workers are of the frame `frameId` gives.
   */
  function install(
    w: Window & typeof globalThis,
    policy: WorkerPolicy | undefined,
    frameId: (() => string) | undefined
  ) {
    hooked.add(w);
    const Native = w.Worker;
    if (!Native || !w.MessageChannel) return;
    const { postMessage: post, terminate } = Native.prototype;
    const { addEventListener: listen, dispatchEvent: dispatch } = w.EventTarget.prototype;
    const revoke = w.URL.revokeObjectURL;
    /** Blob URLs a worker has yet to load: the page's revocations of them wait. */
    const loading = new Map<string, number>();
    const revoked = new Set<string>();
    const trusted: unknown = Reflect.get(w, 'trustedTypes');
    /** Whether Trusted Types refused the agent's URL once: the policy that does is the page's for good. */
    let trustedTypesEnforced = false;
    const isTrustedUrl = (value: unknown) =>
      typeof trusted === 'object' &&
      trusted !== null &&
      Reflect.apply(Reflect.get(trusted, 'isScriptURL'), trusted, [value]) === true;
    const pageUserAgent = () =>
      (registry.pageUserAgent ? UA_PARAM + encodeURIComponent(JSON.stringify(registry.pageUserAgent)) : '') +
      (registry.pageOffline.length ? OFFLINE_PARAM + encodeURIComponent(JSON.stringify(registry.pageOffline)) : '') +
      timeLocaleParam();
    /**
     * The page's time zone and locale for a worker that starts: as the agent told them, else, before
     * it loaded, those the early bundle applies or the opener's this tab shares (early-handle.ts).
     */
    const timeLocaleParam = () => {
      const early = earlyHandle(top)?.timeLocale?.state ?? openerTimeLocale(top);
      const value =
        registry.pageTimeLocale ??
        (early?.timeZone || early?.locale ? { timeZone: early.timeZone, locale: early.locale } : undefined);
      return value ? TIME_LOCALE_PARAM + encodeURIComponent(JSON.stringify(value)) : '';
    };
    /** Whether the page's policies, as far as known, let the agent's script be a worker. */
    const allowed = () => {
      if (policy?.coep && !/^\s*unsafe-none\b/.test(policy.coep)) return false;
      const metas = Array.from(w.document.querySelectorAll('meta[http-equiv]'), meta =>
        /^content-security-policy$/i.test(meta.getAttribute('http-equiv') ?? '')
          ? (meta.getAttribute('content') ?? '')
          : ''
      ).filter(Boolean);
      return allowsWorker([...(policy?.csp ?? []), ...metas], new URL(agent), w.location.origin);
    };

    const done = (url: string) => {
      const n = (loading.get(url) ?? 1) - 1;
      if (n > 0) {
        loading.set(url, n);
        return;
      }
      loading.delete(url);
      if (revoked.delete(url)) revoke.call(w.URL, url);
    };
    const end = (record: WorkerRecord) => {
      if (record.ended) return;
      record.ended = true;
      const at = list.indexOf(record);
      if (at >= 0) list.splice(at, 1);
      endListeners.forEach(listener => listener(record));
      // Nothing more comes from a worker that is gone.
      record.port.close();
      record.control?.close();
    };

    w.URL.revokeObjectURL = hide(w, revoke, {
      apply(target, self, args) {
        const url = String(args[0]);
        if (!loading.has(url)) return Reflect.apply(target, self, args);
        revoked.add(url);
      },
    });

    /** The browser's worker of the page's arguments, in place of the agent's that failed to start. */
    function fallBack(worker: Worker, state: Starting, args: unknown[], blob: string | undefined) {
      const native: Worker = Reflect.construct(Native, args);
      state.native = native;
      if (blob) done(blob);
      for (const type of ['message', 'messageerror', 'error'])
        listen.call(native, type, event => {
          const copy =
            event instanceof MessageEvent
              ? new MessageEvent(type, { data: event.data, ports: [...event.ports], origin: event.origin })
              : event instanceof ErrorEvent
                ? new ErrorEvent(type, event)
                : new Event(type);
          if (!dispatch.call(worker, copy)) event.preventDefault();
        });
      for (const { data, transfer } of state.queue.splice(0)) post.call(native, data, { transfer });
    }

    const proxy = hide(w, Native, {
      construct(target, args: unknown[], newTarget) {
        let url: URL | undefined;
        try {
          url = args.length ? new URL(String(args[0]), w.document.baseURI) : undefined;
        } catch {}
        const ours =
          url &&
          /^(https?|blob):$/.test(url.protocol) &&
          url.origin === w.location.origin &&
          !isTrustedUrl(args[0]) &&
          !trustedTypesEnforced &&
          allowed();
        if (!url || !ours) return Reflect.construct(target, args, newTarget);
        const options: unknown = args[1];
        const type = typeof options === 'object' && options !== null ? Reflect.get(options, 'type') : undefined;
        const href = url.href;
        const kind = (type === 'module' ? MODULE : CLASSIC) + (registry.waitForDebugger ? WAIT : '');
        let worker: Worker;
        try {
          worker = Reflect.construct(
            target,
            [`${agent}#${kind}${encodeURIComponent(href)}${pageUserAgent()}`, ...args.slice(1)],
            newTarget
          );
        } catch (error) {
          // Trusted Types refused the URL, as it refuses the page's own plain URL: the browser's
          // error, without a second violation for the page's arguments.
          // Known from then on: the page's next workers are the browser's, with no violation of ours.
          if (error instanceof w.TypeError && /TrustedScriptURL/.test(error.message)) {
            trustedTypesEnforced = true;
            throw error;
          }
          return Reflect.construct(target, args, newTarget);
        }
        const blob = url.protocol === 'blob:' ? href : undefined;
        if (blob) loading.set(blob, (loading.get(blob) ?? 0) + 1);
        const state: Starting = { queue: [], up: false, blob };
        starting.set(worker, state);
        // Until the page's agent listens, what the worker says waits in the first port; the second
        // is the probe's own, for what it needs to know at once.
        const channel = new w.MessageChannel();
        const control = new w.MessageChannel();
        post.call(worker, { [HELLO]: 1, t: w.performance.timeOrigin }, { transfer: [channel.port2, control.port2] });
        const name = typeof options === 'object' && options !== null ? Reflect.get(options, 'name') : undefined;
        const record: WorkerRecord = {
          url: href,
          name: name === undefined ? '' : String(name),
          port: channel.port1,
          control: control.port1,
          frameId,
          ended: false,
          waiting: registry.waitForDebugger,
        };
        // Before the page's own listeners: the agent's first message says it runs; an error before
        // it, that it did not start.
        listen.call(worker, 'message', event => {
          const data = (event as MessageEvent<Record<string, unknown> | null>).data;
          // The page's script failed to load or to run: the worker's error as the browser fires it,
          // in its place among the worker's messages (worker/index.ts, report).
          if (state.up && !state.native && data?.[HELLO] === FAILED) {
            event.stopImmediatePropagation();
            const failed = (data as PortMessage).failed;
            if (failed)
              dispatch.call(
                worker,
                failed.message === undefined ? new Event('error') : new ErrorEvent('error', failed)
              );
            return;
          }
          if (state.up || data?.[HELLO] !== UP) return;
          event.stopImmediatePropagation();
          state.up = true;
          byWorker.set(worker, record);
          if (registry.pageOffline.length) control.port1.postMessage({ pageOffline: registry.pageOffline });
          for (const { data, transfer } of state.queue.splice(0)) post.call(worker, data, { transfer });
          list.push(record);
          listeners.forEach(listener => listener(record));
        });
        listen.call(worker, 'error', event => {
          if (state.up || state.native) return;
          event.stopImmediatePropagation();
          event.preventDefault();
          fallBack(worker, state, args, blob);
        });
        control.port1.onmessage = (event: MessageEvent<PortMessage>) => {
          if (event.data.loaded && blob) done(blob);
          if (event.data.closed) end(record);
          if (event.data.resumed) record.waiting = false;
        };
        if (blob) setTimeout(() => loading.has(blob) && done(blob), REVOKE_DELAY);
        return worker;
      },
    });
    Native.prototype.postMessage = hide(w, post, {
      apply(target, self: Worker, args: unknown[]) {
        const state = starting.get(self);
        if (!state || (state.up && !state.native)) return Reflect.apply(target, self, args);
        if (state.native) return Reflect.apply(target, state.native, args);
        // Cloned now, as the browser would, its transfers taken from the page: posted once a worker runs.
        const [data, options] = args;
        const transfer: Transferable[] = Array.isArray(options)
          ? options
          : ((typeof options === 'object' && options !== null ? Reflect.get(options, 'transfer') : undefined) ?? []);
        if (!args.length) return Reflect.apply(target, self, args);
        state.queue.push(w.structuredClone({ data, transfer }, { transfer }));
      },
    });
    Native.prototype.terminate = hide(w, terminate, {
      apply(target, self: Worker, args) {
        const result = Reflect.apply(target, self, args);
        const state = starting.get(self);
        if (state?.native) Reflect.apply(target, state.native, []);
        // Done with: what the page posts next is dropped, as by a terminated worker, and a blob it
        // had yet to load may go.
        if (state && !state.up && !state.native && state.blob) done(state.blob);
        starting.delete(self);
        const record = byWorker.get(self);
        if (record) end(record);
        return result;
      },
    });
    // `constructor` names it, so that `worker.constructor === Worker` holds as before.
    Object.defineProperty(Native.prototype, 'constructor', { value: proxy });
    w.Worker = proxy;
  }
}
