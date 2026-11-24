import { CLASSIC, HELLO, MODULE, type PortMessage, WORKER_SCRIPT } from '../worker/protocol';
import { allowsWorker } from './csp';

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
  /** The probe's own port to the worker's agent. */
  readonly control?: MessagePort;
}

export interface WorkerRegistry {
  readonly list: WorkerRecord[];
  /** Listens to new workers; returns its removal. */
  onWorker(listener: (record: WorkerRecord) => void): () => void;
  /** Listens to workers ending; returns its removal. */
  onEnd(listener: (record: WorkerRecord) => void): () => void;
}

/** How long, in ms, a blob URL the page revoked stays usable for a worker that has not loaded it. */
const REVOKE_DELAY = 10_000;

/**
 * Starts each dedicated worker of the page's origin (a same-origin script, or a blob: of the origin)
 * with the worker agent's script (next to the `bundle`) in front of the page's (src/cdp-agent/worker/), and hands
 * it two ports: the page's agent makes the worker a target of its own on it (domains/target/workers.ts).
 * Only when that script is of the page's origin, as a worker's script must be; data: URLs and other
 * origins' scripts are left as they are. The `Worker` the page sees is a proxy of its own: its name,
 * length, prototype and `instanceof` are the browser's.
 *
 * Never where it could fail as the page's own would not: only once the page's policies are known to
 * let the agent's script be a worker and to ask for no Trusted Types (csp.ts), those of its `<meta>`
 * elements at the time and those of its response, read from the HTTP cache with `fetch` (the
 * page's own, before it was hooked) without going to the network; till then, and when the
 * response is not in the cache or a Service Worker other than the shell's (`ownController`) would
 * see the read, or when the page has an embedder policy (COEP), workers are the browser's. Nor for a Trusted Types URL, nor when making ours throws.
 */
export function hookWorkers(
  w: Window & typeof globalThis,
  bundle: string,
  fetch: typeof globalThis.fetch,
  ownController: (worker: ServiceWorker) => boolean
): WorkerRegistry | undefined {
  const agent = new URL(WORKER_SCRIPT, bundle).href;
  const Native = w.Worker;
  if (!Native || !w.MessageChannel || new URL(agent).origin !== w.location.origin) return undefined;
  const list: WorkerRecord[] = [];
  const listeners = new Set<(record: WorkerRecord) => void>();
  const endListeners = new Set<(record: WorkerRecord) => void>();
  const post = Native.prototype.postMessage;
  const terminate = Native.prototype.terminate;
  const revoke = w.URL.revokeObjectURL;
  /** Blob URLs a worker has yet to load: the page's revocations of them wait. */
  const loading = new Map<string, number>();
  const revoked = new Set<string>();
  const byWorker = new WeakMap<Worker, WorkerRecord>();
  const dispatch = w.EventTarget.prototype.dispatchEvent;
  /** The policies of the page's response; undefined till known, or when it cannot be. */
  let responsePolicies: string[] | undefined;
  let controller: ServiceWorker | null | undefined;
  try {
    controller = w.navigator.serviceWorker?.controller;
  } catch {}
  const read = () =>
    fetch(w.location.href, { cache: 'only-if-cached', mode: 'same-origin' }).then(
      response => {
        const { headers } = response;
        // A worker of a page with an embedder policy needs one in its own script's response, which
        // the agent's may not have: the page's own workers are left alone there.
        const coep = headers.get('cross-origin-embedder-policy');
        if (coep && !/^\s*unsafe-none\b/.test(coep)) return;
        responsePolicies = ['content-security-policy', 'content-security-policy-report-only'].flatMap(
          name => headers.get(name) ?? []
        );
      },
      () => {}
    );
  if (!controller || ownController(controller)) void read();
  const trusted: unknown = Reflect.get(w, 'trustedTypes');
  const isTrustedUrl = (value: unknown) =>
    typeof trusted === 'object' &&
    trusted !== null &&
    Reflect.apply(Reflect.get(trusted, 'isScriptURL'), trusted, [value]) === true;
  /** Whether the page's policies now surely let the agent's script be a worker. */
  const allowed = () => {
    if (!responsePolicies) return false;
    const metas = Array.from(w.document.querySelectorAll('meta[http-equiv]'), meta =>
      /^content-security-policy$/i.test(meta.getAttribute('http-equiv') ?? '')
        ? (meta.getAttribute('content') ?? '')
        : ''
    ).filter(Boolean);
    return allowsWorker([...responsePolicies, ...metas], new URL(agent), w.location.origin);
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
    list.splice(list.indexOf(record), 1);
    endListeners.forEach(listener => listener(record));
    // Nothing more comes from a worker that is gone.
    record.port.close();
    record.control?.close();
  };

  w.URL.revokeObjectURL = new Proxy(revoke, {
    apply(target, self, args) {
      const url = String(args[0]);
      if (!loading.has(url)) return Reflect.apply(target, self, args);
      revoked.add(url);
    },
  });

  const proxy = new Proxy(Native, {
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
        allowed();
      if (!url || !ours) return Reflect.construct(target, args, newTarget);
      const options: unknown = args[1];
      const type = typeof options === 'object' && options !== null ? Reflect.get(options, 'type') : undefined;
      const href = url.href;
      const kind = type === 'module' ? MODULE : CLASSIC;
      let worker: Worker;
      try {
        worker = Reflect.construct(
          target,
          [`${agent}#${kind}${encodeURIComponent(href)}`, ...args.slice(1)],
          newTarget
        );
      } catch {
        return Reflect.construct(target, args, newTarget);
      }
      const blob = url.protocol === 'blob:';
      if (blob) loading.set(href, (loading.get(href) ?? 0) + 1);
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
        ended: false,
      };
      byWorker.set(worker, record);
      control.port1.onmessage = (event: MessageEvent<PortMessage>) => {
        if (event.data.loaded && blob) done(href);
        if (event.data.closed) end(record);
        // The page's script failed to load or to run: the worker's error as the browser fires it.
        const failed = event.data.failed;
        if (failed)
          dispatch.call(worker, failed.message === undefined ? new Event('error') : new ErrorEvent('error', failed));
      };
      if (blob) setTimeout(() => loading.has(href) && done(href), REVOKE_DELAY);
      list.push(record);
      listeners.forEach(listener => listener(record));
      return worker;
    },
  });
  Native.prototype.terminate = new Proxy(terminate, {
    apply(target, self: Worker, args) {
      const result = Reflect.apply(target, self, args);
      const record = byWorker.get(self);
      if (record) end(record);
      return result;
    },
  });
  // `constructor` names it, so that `worker.constructor === Worker` holds as before.
  Object.defineProperty(Native.prototype, 'constructor', { value: proxy });
  w.Worker = proxy;

  return {
    list,
    onWorker(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onEnd(listener) {
      endListeners.add(listener);
      return () => endListeners.delete(listener);
    },
  };
}
