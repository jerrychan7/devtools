// The probe's network hooks: fetch, XHR and WebSocket wrapped, and the other requests read from
// Resource Timing, for one window. Every global is taken from that window, so that the same hooks
// work in a same-origin iframe, whose `fetch`, `XMLHttpRequest`, … are its own.
import { RESPONSE_DETAILS } from './messages';
import { hide, onListen } from './natives';
import type { FrameTag, Probe, ProbeRequest, RequestType, SocketRecord } from './types';

/** `performance.now()`, written once: it is called in many places, and the probe is kept small. */
export const now = () => performance.now();

/** The page's setTimeout before its code runs. */
const later = setTimeout;
/** How long after the document is parsed a status-0 entry waits for the worker's report (ms). */
const HOLD = 100;

/** Drops the oldest entries of `list` past `max`. */
export function keep(list: unknown[], max: number): void {
  if (list.length > max) list.splice(0, list.length - max);
}

type Track = (record: Omit<ProbeRequest, 'requestId' | 'startTime' | 'wallTime' | 'state'>) => ProbeRequest;
type Update = (rec: ProbeRequest, patch: Partial<ProbeRequest>) => void;
type Listen = EventTarget['addEventListener'];
/** A window with its own globals: the top one or a same-origin iframe's. */
export type Realm = Window & typeof globalThis;

/** Where the hooks of every window put what they record. */
export interface NetworkSink {
  /** Gives a new request record its id and publishes it. */
  add(rec: ProbeRequest): ProbeRequest;
  /** Changes a request record and publishes the change. */
  update: Update;
  /** Publishes a new or changed WebSocket record, giving it an id the first time. */
  socket(rec: SocketRecord): void;
  /** The request records kept. */
  requests: ProbeRequest[];
}

/**
 * Where a request DevTools fails as offline goes instead, so that the page sees a network error
 * without anything sent: port 1 is one browsers refuse to connect to.
 */
const NOWHERE = '//0.0.0.0:1/';

/** EventSources' attempts that failed before opening, waiting for their Resource Timing entry. */
const refused = new WeakSet<ProbeRequest>();

/**
 * Ends an attempt that failed before opening as Chrome does: finished when the source refused a
 * response (an error status, another type), failed otherwise (CORS, no response). Resource Timing
 * gives such a response's start, not its status: 0 (another origin's start too, without
 * Timing-Allow-Origin).
 */
function settleRefused(rec: ProbeRequest, entry: PerformanceResourceTiming, update: Update) {
  refused.delete(rec);
  update(
    rec,
    entry.responseStart
      ? { state: 'done', status: entry.responseStatus, endTime: now() }
      : { state: 'failed', errorText: 'net::ERR_FAILED', endTime: now() }
  );
}

/** Marks a hooked window (its global object: a navigation may replace it), with what tags its requests. */
const HOOKED = Symbol();

/**
 * Hooks the network APIs of `w`, once per global object. `listen` is the page's addEventListener
 * before it was hooked: the hooks' own listeners are not the page's. `frame` tags the requests
 * of an iframe's window. `serviceWorkerUrl` is shell mode's worker, which reports what Resource
 * Timing does not expose (the top window only).
 */
export function hookNetwork(
  probe: Probe,
  sink: NetworkSink,
  w: Realm,
  listen: Listen,
  frame?: () => FrameTag,
  serviceWorkerUrl?: string | undefined
): void {
  const found: { frame?: (() => FrameTag) | undefined } | undefined = Reflect.get(w, HOOKED);
  if (found) {
    found.frame = frame;
    return;
  }
  const state = { frame };
  Object.defineProperty(w, HOOKED, { value: state });
  const add = (rec: ProbeRequest) => {
    const tag = state.frame?.();
    if (tag) rec.frame = tag;
    return sink.add(rec);
  };
  const track: Track = record =>
    add({ ...record, requestId: '', startTime: now(), wallTime: Date.now(), state: 'pending' });
  hookWebSocket(probe, w, listen, sink.socket);
  hookFetch(track, sink.update, probe, w);
  hookXhr(track, sink.update, listen, probe, w);
  hookBeacon(track, sink.update, probe, w);
  hookEventSource(track, sink.update, listen, probe, w);
  observeResources(probe, { ...sink, add }, w, listen, serviceWorkerUrl);
}

// ---- other requests (Resource Timing) ----

/** CDP resource type of a Resource Timing entry, from its MIME type or initiator. */
function resourceType(entry: PerformanceResourceTiming, mimeType: string): RequestType {
  if (entry.entryType === 'navigation') return 'Document';
  if (entry.initiatorType === 'fetch') return 'Fetch';
  if (entry.initiatorType === 'xmlhttprequest') return 'XHR';
  if (/^text\/css\b/.test(mimeType)) return 'Stylesheet';
  if (/javascript|ecmascript/.test(mimeType)) return 'Script';
  if (mimeType.startsWith('image/')) return 'Image';
  if (/^font\/|woff|opentype|truetype/.test(mimeType)) return 'Font';
  if (/^(audio|video)\//.test(mimeType)) return 'Media';
  if (/^text\/html\b/.test(mimeType)) return 'Document';
  switch (entry.initiatorType) {
    case 'img':
    case 'image':
    case 'input':
      return 'Image';
    case 'script':
      return 'Script';
    case 'audio':
    case 'video':
    case 'track':
      return 'Media';
    case 'iframe':
    case 'frame':
      return 'Document';
    case 'beacon':
      return 'Ping';
    default:
      return 'Other';
  }
}

/**
 * Records the requests that cannot be hooked (the document, style sheets, scripts, images,
 * fonts, …) from Resource Timing. Entries are only created once a request has finished, and
 * `buffered` also delivers those from before the probe ran, such as the document itself and
 * fetch() and XHR requests made before the hooks (in an iframe, those of its first scripts).
 */
function observeResources(
  probe: Probe,
  sink: NetworkSink,
  w: Realm,
  listen: Listen,
  serviceWorkerUrl: string | undefined
) {
  const { add, update, requests } = sink;
  if (typeof w.PerformanceObserver === 'undefined') return;
  // An iframe's entries are timed from its own time origin; records from the top one's.
  const shift = w.performance.timeOrigin - performance.timeOrigin;
  const hooked = w.performance.now();
  // In shell mode with the Service Worker, it reports what Resource Timing does not expose
  // (headers, status text) of same-origin subresources, before the request's entry exists.
  // They are matched by URL; a late report still completes the record, but only one that was
  // loaded under our worker and has had no report yet, the latest first: an older one of the
  // same URL (from before the worker took over) must not take the next request's report.
  const details = new Map<string, Partial<ProbeRequest>[]>();
  const awaiting = new WeakSet<ProbeRequest>();
  // A request the worker failed (DevTools' conditions) has an entry of status 0, which may come before the report
  // saying so: such entries wait for it, until a little after the document is parsed (the reports are delivered
  // from then on), then are taken as they are. Cross-origin entries without CORS have status 0 too.
  const held: ProbeRequest[] = [];
  const release = (rec: ProbeRequest, patch?: Partial<ProbeRequest>) => {
    const i = held.indexOf(rec);
    if (i < 0) return;
    held.splice(i, 1);
    if (patch) Object.assign(rec, patch);
    else awaiting.add(rec);
    add(rec);
  };
  const hold = (rec: ProbeRequest) => {
    held.push(rec);
    const wait = () => later(() => release(rec), HOLD);
    if (w.document.readyState === 'loading') listen.call(w.document, 'DOMContentLoaded', wait, { once: true });
    else wait();
  };
  let isOurs = (_source: unknown) => false;
  let container: ServiceWorkerContainer | undefined;
  /**
   * Reads the window's ServiceWorkerContainer and listens to our worker, once its document is not the initial
   * about:blank: read there, the container stays that document's after the window goes on to the frame's first
   * document (the same window), whose controller it then never shows nor whose messages it gets (Chrome 159).
   */
  let attached = false;
  const attach = () => {
    if (attached || w.location.href === 'about:blank') return;
    attached = true;
    // Reading it throws in an opaque origin (a sandbox without allow-same-origin).
    try {
      container = w.navigator.serviceWorker;
    } catch {}
    if (container && serviceWorkerUrl) listenToWorker(container, serviceWorkerUrl);
  };
  const listenToWorker = (container: ServiceWorkerContainer, serviceWorkerUrl: string) => {
    // Only reports from our own worker (its URL differs in the query only), and only the
    // fields it sends: the page's own worker must not rewrite the records.
    const ours = new URL(serviceWorkerUrl, w.location.href);
    isOurs = (source: unknown) => {
      if (!(source instanceof w.ServiceWorker)) return false;
      const url = new URL(source.scriptURL);
      return url.origin === ours.origin && url.pathname === ours.pathname;
    };
    const headers = (value: unknown): Record<string, string> | undefined => {
      if (!value || typeof value !== 'object') return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
      return out;
    };
    container.addEventListener('message', event => {
      const data: unknown = event.data;
      if (!data || typeof data !== 'object' || !isOurs(event.source)) return;
      const { type, url, requestHeaders, status, statusText, responseHeaders, errorText, blockedReason, navigation } =
        data as Record<string, unknown>;
      if (type !== RESPONSE_DETAILS || typeof url !== 'string') return;
      // This frame's own navigation, failed by the worker: Resource Timing has no entry for it anywhere.
      if (navigation === true && typeof errorText === 'string') {
        const time = now();
        add({
          requestId: '',
          type: 'Document',
          initiatorType: 'navigation',
          method: 'GET',
          url,
          requestHeaders: headers(requestHeaders) ?? {},
          startTime: time,
          wallTime: Date.now(),
          state: 'failed',
          errorText,
          endTime: time,
        });
        return;
      }
      const patch: Partial<ProbeRequest> = {};
      // Failed by the worker (DevTools' conditions): its Resource Timing entry has status 0.
      if (typeof errorText === 'string') {
        patch.state = 'failed';
        patch.errorText = errorText;
        if (blockedReason === 'inspector') patch.blockedReason = blockedReason;
      }
      const req = headers(requestHeaders);
      if (req) patch.requestHeaders = req;
      if (typeof status === 'number') patch.status = status;
      if (typeof statusText === 'string') patch.statusText = statusText;
      const res = headers(responseHeaders);
      if (res) patch.responseHeaders = res;
      const waiting = held.find(r => r.url === url);
      if (waiting) return release(waiting, patch);
      let rec: ProbeRequest | undefined;
      for (let i = requests.length; i-- && !rec;) {
        const r = requests[i];
        if (r && r.url === url && awaiting.has(r)) rec = r;
      }
      if (rec) {
        awaiting.delete(rec);
        update(rec, patch);
      } else {
        let list = details.get(url);
        if (!list) details.set(url, (list = []));
        list.push(patch);
      }
    });
    // No startMessages(): that would start delivering before the page's own listeners exist,
    // and its Service Worker's early messages would be lost. The queue starts by itself once
    // the document is parsed, and late reports still complete their records.
  };
  attach();
  // The navigation entry can be delivered again once the page has loaded. Only it is kept:
  // resource entries are delivered once, and keeping them all would grow without bound.
  const seen = new WeakSet<PerformanceEntry>();
  const record = (entry: PerformanceResourceTiming) => {
    attach();
    if (seen.has(entry)) return;
    if (entry.entryType === 'navigation') {
      seen.add(entry);
      // An iframe's about:blank or about:srcdoc document: Chrome reports no request for it.
      if (!entry.name.startsWith('http')) return;
    }
    // fetch() and XHR are hooked from then on, with more detail; DevTools' own fetches are unhooked.
    if ((entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest') && entry.startTime >= hooked)
      return;
    // An EventSource's requests and beacons are hooked too: a beacon's entry completes its record.
    if (entry.startTime >= hooked && entry.initiatorType !== 'navigation') {
      const own =
        requests.find(r => r.url === entry.name && refused.has(r)) ??
        requests.find(
          r => r.url === entry.name && (r.type === 'EventSource' || (r.type === 'Ping' && r.state === 'pending'))
        );
      if (own) {
        if (refused.has(own)) settleRefused(own, entry, update);
        else if (own.type === 'Ping')
          update(own, {
            state: 'done',
            responseTime: (entry.responseStart || entry.responseEnd) + shift,
            status: entry.responseStatus,
            endTime: entry.responseEnd + shift,
            encodedDataLength: entry.transferSize,
          });
        return;
      }
    }
    // Where offline requests are sent instead (hookEventSource).
    if (entry.name === 'http:' + NOWHERE) return;
    // The browser's own favicon request is not the page's, and Chrome does not report it.
    if (entry.initiatorType === 'other' && (entry.name.split(/[?#]/)[0] ?? '').endsWith('/favicon.ico')) return;
    // Not in TypeScript's DOM types yet (Chrome 129+).
    const mimeType = (entry as PerformanceResourceTiming & { contentType?: string }).contentType || '';
    const status = entry.responseStatus || 0;
    const patch = details.get(entry.name)?.shift();
    const rec: ProbeRequest = {
      requestId: '',
      type: resourceType(entry, mimeType),
      initiatorType: entry.entryType === 'navigation' ? 'navigation' : entry.initiatorType,
      method: 'GET',
      url: entry.name,
      requestHeaders: {},
      startTime: entry.startTime + shift,
      wallTime: w.performance.timeOrigin + entry.startTime,
      state: 'done',
      responseTime: (entry.responseStart || entry.responseEnd) + shift,
      status,
      statusText: '',
      responseHeaders: {},
      mimeType,
      encodedDataLength: entry.transferSize,
      endTime: entry.responseEnd + shift,
      ...patch,
    };
    if (!patch && isOurs(container?.controller)) {
      // Only what the worker may fail and report on: a same-origin request (status 0 only when it fails), or one
      // DevTools blocks or has offline (probe.intercept); another (a cross-origin one without CORS) is not held back.
      if (
        entry.entryType === 'resource' &&
        !status &&
        !entry.transferSize &&
        (new URL(entry.name).origin === w.location.origin || probe.intercept?.(entry.name, 'Other', () => {})?.fail)
      )
        return hold(rec);
      awaiting.add(rec);
    }
    add(rec);
  };
  for (const type of ['navigation', 'resource']) {
    try {
      new w.PerformanceObserver(list => list.getEntries().forEach(e => record(e as PerformanceResourceTiming))).observe(
        {
          type,
          buffered: true,
        }
      );
    } catch {
      // Entry type not supported.
    }
  }
}

// ---- WebSocket ----

/** How DevTools fails a request to `url` (setBlockedURLs, offline), if it does. */
const failOf = (probe: Probe, url: string, type: RequestType) => probe.intercept?.(url, type, () => {})?.fail;

/**
 * Hooks the constructor `C` of `w`: `make` builds each instance from the page's arguments with
 * `construct`. Instances keep the browser's prototype, whose constructor becomes the hook.
 */
function hookClass<T extends object, C extends { new (...args: never[]): T; prototype: T }>(
  w: Realm,
  C: C,
  make: (args: unknown[], construct: (args: unknown[]) => T) => T
) {
  const hooked = hide(w, C, {
    construct: (f, args, target) => make(args, a => Reflect.construct(f, a, target) as T),
  });
  C.prototype.constructor = hooked;
  return hooked;
}

/** Has the getter `key` of `proto` give what `value` gives for an instance, when it gives something. */
function redirect(w: Realm, proto: object, key: string, value: (self: object) => unknown) {
  const d = Object.getOwnPropertyDescriptor(proto, key);
  if (d?.get)
    Object.defineProperty(proto, key, {
      ...d,
      get: hide(w, d.get, { apply: (f, self: object, args) => value(self) ?? Reflect.apply(f, self, args) }),
    });
}

/**
 * Hooks WebSocket to record connection, frames and close. `notify` assigns the record an id the
 * first time and publishes every change.
 */
function hookWebSocket(probe: Probe, w: Realm, listen: Listen, notify: (rec: SocketRecord) => void) {
  const WS = w.WebSocket;
  if (!WS) return;
  const records = new WeakMap<object, SocketRecord>();
  const push = (rec: SocketRecord, type: 'sent' | 'received' | 'error', data?: unknown) => {
    rec.events.push({ type, time: now(), data });
    keep(rec.events, probe.limits.socketEvents);
    notify(rec);
  };
  const urls = new WeakMap<object, string>();
  w.WebSocket = hookClass<WebSocket, typeof WS>(w, WS, ([url, ...rest], construct) => {
    // Offline, the connection fails as the browser's would, without being made. Chrome does not
    // block WebSockets with Network.setBlockedURLs: the agent only fails them offline.
    let href: string | undefined;
    let fail: string | undefined;
    try {
      href = new URL(url as string, w.document.baseURI).href.replace(/^http/, 'ws');
      fail = failOf(probe, href, 'WebSocket')?.errorText;
    } catch {}
    const ws = construct([fail ? 'ws:' + NOWHERE : url, ...rest]);
    if (fail && href) urls.set(ws, href);
    const rec: SocketRecord = {
      requestId: '',
      url: ws.url,
      failed: fail,
      stack: new Error().stack,
      startTime: now(),
      wallTime: Date.now(),
      events: [],
    };
    records.set(ws, rec);
    notify(rec);
    listen.call(ws, 'open', () => {
      rec.openTime = now();
      notify(rec);
    });
    listen.call(ws, 'message', e => push(rec, 'received', (e as MessageEvent).data));
    listen.call(ws, 'error', () => push(rec, 'error'));
    listen.call(ws, 'close', () => {
      rec.closeTime = now();
      notify(rec);
    });
    return ws;
  });
  const proto = WS.prototype;
  proto.send = hide(w, proto.send, {
    apply(f, self: WebSocket, args) {
      Reflect.apply(f, self, args);
      const rec = records.get(self);
      // Frames given to a closing socket are dropped, and Chrome does not report them.
      if (rec && self.readyState === 1) push(rec, 'sent', args[0]);
    },
  });
  redirect(w, proto, 'url', self => urls.get(self));
}

// ---- sendBeacon ----

/** Records beacons with the stack that sent them; their Resource Timing entry completes the record. */
function hookBeacon(track: Track, update: Update, probe: Probe, w: Realm) {
  const proto = w.Navigator?.prototype;
  const beacon = proto?.sendBeacon;
  if (!beacon) return;
  proto.sendBeacon = hide(w, beacon, {
    apply(f, self, args) {
      let href: string;
      try {
        href = new URL(args[0], w.document.baseURI).href;
      } catch {
        return Reflect.apply(f, self, args);
      }
      const rec = () =>
        track({
          type: 'Ping',
          method: 'POST',
          url: href,
          requestHeaders: {},
          postData: bodyToString(args[1]),
          stack: new Error().stack,
        });
      const fail = failOf(probe, href, 'Ping');
      if (fail) {
        update(rec(), { state: 'failed', ...fail, endTime: now() });
        // Chrome refuses a blocked beacon; offline, it takes it and drops it.
        return !fail.blockedReason;
      }
      const sent: boolean = Reflect.apply(f, self, args);
      if (sent) rec();
      return sent;
    },
  });
}

// ---- EventSource ----

/**
 * Hooks EventSource to record each connection (a new one for each reconnection) and its
 * messages, those of named events once the page listens to them.
 */
function hookEventSource(track: Track, update: Update, listen: Listen, probe: Probe, w: Realm) {
  const ES = w.EventSource;
  if (!ES) return;
  const urls = new WeakMap<object, string>();
  // The record of each source's connection in progress.
  const current = new WeakMap<object, ProbeRequest>();
  // The source of the real URL that took over one DevTools had offline (see below).
  const real = new WeakMap<object, EventSource>();
  const end = (es: object, patch: Partial<ProbeRequest>) => {
    const rec = current.get(es);
    current.delete(es);
    if (rec) update(rec, { ...patch, endTime: now() });
  };
  w.EventSource = hookClass<EventSource, typeof ES>(w, ES, ([url, ...rest], construct) => {
    let href = '';
    let fail: Partial<ProbeRequest> | undefined;
    try {
      href = new URL(url as string, w.document.baseURI).href;
      fail = failOf(probe, href, 'EventSource');
    } catch {}
    // A blocked source is closed, as by a response of the wrong type; offline, it keeps
    // reconnecting, as on a network error.
    const es = construct([fail ? (fail.blockedReason ? 'data:,' : 'http:' + NOWHERE) : url, ...rest]);
    const start = () => {
      const rec = track({ type: 'EventSource', method: 'GET', url: href || es.url, requestHeaders: {}, messages: [] });
      current.set(es, rec);
      return rec;
    };
    // The types the page listens to: named events are only dispatched to listeners.
    const types = new Set<string>();
    let heard: ((type: string) => void) | undefined;
    onListen.set(es, type => {
      if (type === 'open' || type === 'error' || types.has(type)) return;
      types.add(type);
      heard?.(type);
    });
    const message = (e: Event) => {
      const rec = current.get(es);
      if (!rec?.messages) return;
      const { type, lastEventId, data } = e as MessageEvent;
      rec.messages.push({ time: now(), name: type, id: lastEventId, data: String(data) });
      keep(rec.messages, probe.limits.socketEvents);
      update(rec, {});
    };
    /** Records the connections of the source from its events, and its messages unless `passed` on. */
    const watch = (passed?: boolean) => {
      if (!passed) {
        listen.call(es, 'message', message);
        for (const type of types) listen.call(es, type, message);
        heard = type => listen.call(es, type, message);
      }
      listen.call(es, 'open', () =>
        update(current.get(es) ?? start(), {
          state: 'headers',
          responseTime: now(),
          status: 200,
          mimeType: 'text/event-stream',
        })
      );
      // A stream that ended is reconnected (readyState 0): its request finished. An attempt that
      // failed before opening is a request of its own, as each retry; one that closed the source is
      // settled by its Resource Timing entry (settleRefused).
      listen.call(es, 'error', () => {
        const rec = current.get(es) ?? start();
        if (rec.state === 'pending' && es.readyState === 2) {
          // Its Resource Timing entry tells what failed: now, or once it comes.
          current.delete(es);
          refused.add(rec);
          const entry = w.performance.getEntriesByName(rec.url).pop() as PerformanceResourceTiming | undefined;
          if (entry && entry.startTime + w.performance.timeOrigin >= rec.startTime + performance.timeOrigin)
            settleRefused(rec, entry, update);
        } else end(es, rec.state === 'headers' ? { state: 'done' } : { state: 'failed', errorText: 'net::ERR_FAILED' });
      });
    };
    if (!fail) {
      start();
      watch();
      return es;
    }
    urls.set(es, href);
    start();
    end(es, { state: 'failed', ...fail });
    // Offline, it retries every 3 s, as Chrome's: each attempt is a request, failed while DevTools
    // still has it offline. Once online, Chrome's next attempt connects; this source cannot be
    // pointed elsewhere, so one of the real URL takes over, its events passed on to the page's.
    let retry = false;
    listen.call(es, 'error', e => {
      if (!retry || real.has(es)) return void (retry = true);
      const again = failOf(probe, href, 'EventSource');
      if (again) {
        start();
        end(es, { state: 'failed', ...again });
        return;
      }
      e.stopImmediatePropagation();
      Reflect.apply(close, es, []);
      const source = Reflect.construct(ES, [href, ...rest]) as EventSource;
      real.set(es, source);
      // Messages are recorded before the page's listeners run, which may close the source.
      const pass = (event: Event) => {
        const plain = event.type === 'open' || event.type === 'error';
        if (!plain) message(event);
        es.dispatchEvent(plain ? new w.Event(event.type) : new w.MessageEvent(event.type, event as MessageEventInit));
      };
      for (const type of ['open', 'error', 'message', ...types]) listen.call(source, type, pass);
      heard = type => listen.call(source, type, pass);
      start();
      watch(true);
    });
    return es;
  });
  const proto = ES.prototype;
  const close = proto.close;
  proto.close = hide(w, close, {
    apply(f, self: EventSource, args) {
      if (self.readyState !== 2) end(self, { state: 'failed', errorText: 'net::ERR_ABORTED', canceled: true });
      real.get(self)?.close();
      return Reflect.apply(f, self, args);
    },
  });
  redirect(w, proto, 'url', self => urls.get(self));
  redirect(w, proto, 'readyState', self => real.get(self)?.readyState);
}

// ---- fetch ----

/**
 * An object's class, whichever window made it: frames of one origin pass each other Requests and
 * bodies, which are not instanceof the hooked window's classes.
 */
const kind = (x: unknown) => Object.prototype.toString.call(x).slice(8, -1);

function bodyToString(body: unknown): string | undefined {
  if (typeof body === 'string') return body;
  if (kind(body) === 'URLSearchParams') return String(body);
  return undefined;
}

function hookFetch(track: Track, update: Update, probe: Probe, w: Realm) {
  const origFetch = w.fetch;
  if (!origFetch) return;
  const failed = (rec: ProbeRequest, err: unknown) =>
    update(rec, {
      state: 'failed',
      // Like Chrome, a request stopped through its AbortSignal is reported as canceled.
      ...(err instanceof w.DOMException && err.name === 'AbortError'
        ? { errorText: 'net::ERR_ABORTED', canceled: true }
        : // The page only sees a TypeError; the net error behind it is not exposed.
          { errorText: 'net::ERR_FAILED' }),
      endTime: now(),
    });
  w.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    const req = kind(input) === 'Request' ? (input as Request) : null;
    const headers = init?.headers || req?.headers;
    let url: string;
    let requestHeaders: Headers;
    try {
      // Against the document's base URL, as fetch() does: a srcdoc iframe's location is about:srcdoc.
      url = new URL(req ? req.url : String(input), w.document.baseURI).href;
      requestHeaders = new Headers(headers);
    } catch {
      // An invalid URL or header: fetch itself rejects, without making a request.
      return origFetch.call(this, input, init);
    }
    // What DevTools does to it (Network.setBlockedURLs, …): its headers are the ones reported.
    const x = probe.intercept?.(url, 'Fetch', (k, v) => requestHeaders.set(k, v));
    const postData = bodyToString(init?.body);
    // Other bodies (in a Request, FormData, Blob, buffers) are read from a copy, afterwards.
    let copy: Request | undefined;
    if (postData === undefined) {
      const body = init?.body;
      try {
        if (/^(Blob|File|FormData|ArrayBuffer)$/.test(kind(body)) || ArrayBuffer.isView(body))
          copy = new w.Request(url, { method: 'POST', body: body ?? null });
        else if (body == null && req?.body) copy = req.clone();
      } catch {
        // A body already used: fetch rejects it.
      }
    }
    const rec = track({
      type: 'Fetch',
      method: String(init?.method || req?.method || 'GET').toUpperCase(),
      url,
      requestHeaders,
      postData,
      ...(copy ? { hasPostData: true } : {}),
      stack: new Error().stack,
    });
    copy?.text().then(
      text => {
        if (text.length <= probe.limits.body) update(rec, { postData: text });
      },
      () => {}
    );
    if (x?.fail) {
      update(rec, { state: 'failed', ...x.fail, endTime: now() });
      return Promise.reject(new w.TypeError('Failed to fetch'));
    }
    let promise: Promise<Response>;
    try {
      promise = x
        ? origFetch.call(
            this,
            new w.Request(input, { ...init, headers: requestHeaders, ...(x.noCache && { cache: 'no-store' }) })
          )
        : origFetch.call(this, input, init);
    } catch (err) {
      failed(rec, err);
      return Promise.reject(err);
    }
    promise.then(
      res => {
        const contentType = res.headers.get('content-type');
        update(rec, {
          state: 'headers',
          responseTime: now(),
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
        // Never read streams that may not end, or bodies that are too large to keep.
        if (
          !res.body ||
          contentType?.split(';')[0]?.trim() === 'text/event-stream' ||
          Number(res.headers.get('content-length')) > probe.limits.body
        ) {
          update(rec, { state: 'done', endTime: now(), encodedDataLength: 0 });
          return;
        }
        const copy = res.clone().body;
        if (!copy) return;
        readCapped(copy, contentType ?? '', probe.limits.body).then(
          ({ blob, size }) =>
            update(rec, {
              state: 'done',
              body: blob,
              encodedDataLength: size,
              endTime: now(),
            }),
          err => failed(rec, err)
        );
      },
      err => failed(rec, err)
    );
    return promise;
  };
}

/**
 * Reads a copy of a response body chunk by chunk, up to `max` bytes: past it the copy is
 * cancelled, so a body without content-length that turns out large, or a stream that does not
 * end, is never buffered whole (neither here nor in the tee feeding the page's copy).
 */
async function readCapped(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  type: string,
  max: number
): Promise<{ blob?: Blob; size: number }> {
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { blob: new Blob(chunks, { type }), size };
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      return { size };
    }
    chunks.push(value);
  }
}

// ---- XHR ----

interface XhrInfo {
  method: string;
  url: string;
  headers: Record<string, string>;
  async: boolean;
}

function hookXhr(track: Track, update: Update, listen: Listen, probe: Probe, w: Realm) {
  const proto = w.XMLHttpRequest.prototype;
  const origOpen = proto.open;
  const origSend = proto.send;
  const origSetRequestHeader = proto.setRequestHeader;
  const infos = new WeakMap<XMLHttpRequest, XhrInfo>();
  // The record of the request each XHR is making now: an XHR can be reused for another one.
  const current = new WeakMap<XMLHttpRequest, ProbeRequest>();
  const watched = new WeakSet<XMLHttpRequest>();

  proto.open = function (
    this: XMLHttpRequest,
    ...args: [method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null]
  ) {
    // open() stops the request in progress without any event.
    const rec = current.get(this);
    if (rec) {
      current.delete(this);
      update(rec, { state: 'failed', errorText: 'net::ERR_ABORTED', canceled: true, endTime: now() });
    }
    infos.set(this, {
      method: String(args[0]).toUpperCase(),
      url: new URL(String(args[1]), w.document.baseURI).href,
      headers: {},
      async: args[2] !== false,
    });
    return Reflect.apply(origOpen, this, args);
  } as typeof proto.open;

  proto.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const info = infos.get(this);
    if (info) info.headers[name] = value;
    return origSetRequestHeader.call(this, name, value);
  };

  proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const info = infos.get(this);
    if (info) {
      const previous = current.get(this);
      const requestHeaders = { ...info.headers };
      const x = probe.intercept?.(info.url, 'XHR', (k, v) => {
        origSetRequestHeader.call(this, k, v);
        requestHeaders[k] = v;
      });
      // Tracked before sending: a synchronous request completes within send().
      const rec = track({
        type: 'XHR',
        method: info.method,
        url: info.url,
        requestHeaders,
        postData: bodyToString(body),
        stack: new Error().stack,
      });
      if (x?.fail) {
        update(rec, { state: 'failed', ...x.fail, endTime: now() });
        // A URL that cannot load fails it as the network would: an error event, or a throw when synchronous.
        origOpen.call(this, info.method, 'x:', info.async);
        return origSend.call(this);
      }
      if (!watched.has(this)) {
        watched.add(this);
        watchXhr(this, current, update, listen, probe, w);
      }
      current.set(this, rec);
      try {
        return origSend.call(this, body);
      } catch (err) {
        // Not sent (sent twice, …): the request in progress, if any, goes on.
        if (previous) current.set(this, previous);
        else if (current.get(this) === rec) current.delete(this);
        update(rec, {
          state: 'failed',
          errorText: String((err instanceof w.Error && err.message) || err),
          endTime: now(),
        });
        throw err;
      }
    }
    return origSend.call(this, body);
  };
}

/** Updates the record of the XHR's current request as it progresses. */
function watchXhr(
  xhr: XMLHttpRequest,
  current: WeakMap<XMLHttpRequest, ProbeRequest>,
  update: Update,
  listen: Listen,
  probe: Probe,
  w: Realm
) {
  const finish = (patch: Partial<ProbeRequest>) => {
    const rec = current.get(xhr);
    if (!rec) return;
    current.delete(xhr);
    update(rec, { ...patch, endTime: now() });
  };
  const responseMeta = () => ({ status: xhr.status, statusText: xhr.statusText, headers: xhr.getAllResponseHeaders() });
  listen.call(xhr, 'readystatechange', () => {
    const rec = current.get(xhr);
    if (!rec) return;
    if (xhr.readyState === 2) {
      update(rec, { state: 'headers', responseTime: now(), ...responseMeta() });
    } else if (xhr.readyState === 4) {
      // Failures are told apart by the event that follows: abort, timeout or error.
      if (!xhr.status) return;
      const type = xhr.responseType;
      let body: string | Blob | undefined;
      if (type === '' || type === 'text') body = xhr.responseText;
      else if (type === 'json') body = JSON.stringify(xhr.response);
      else if (type === 'blob' && xhr.response instanceof w.Blob) body = xhr.response;
      // The body's UTF-8 size: bytes on the wire when content-length is absent, as for fetch().
      let size = typeof body === 'string' ? new Blob([body]).size : body?.size || 0;
      if (type === 'arraybuffer' && xhr.response instanceof w.ArrayBuffer) {
        // Copied only when kept: the page may still change its buffer.
        size = xhr.response.byteLength;
        if (size <= probe.limits.body) body = new Blob([xhr.response]);
      }
      // Like fetch(), bodies too large to keep are left out; only their length is reported.
      finish({
        state: 'done',
        ...responseMeta(),
        body: size > probe.limits.body ? undefined : body,
        encodedDataLength: size,
      });
    }
  });
  listen.call(xhr, 'abort', () => finish({ state: 'failed', errorText: 'net::ERR_ABORTED', canceled: true }));
  // Chrome reports a timed-out XHR as aborted too.
  listen.call(xhr, 'timeout', () => finish({ state: 'failed', errorText: 'net::ERR_ABORTED', canceled: true }));
  listen.call(xhr, 'error', () => finish({ state: 'failed', errorText: 'net::ERR_FAILED' }));
}
