// A dedicated worker's requests, as its own target's Network domain reports them in Chrome: each
// worker has a session of its own, where the client enables Network and sets blocked URLs, extra
// headers, the cache disabled, offline and the user agent, for that worker only. Requests made with
// fetch() and XHR are hooked; the worker's own script and importScripts() are not seen.
import type { Protocol } from 'devtools-protocol';
import { parseStack } from '../core/stack';
import { CdpError } from '../core/session';
import { WORKER_SCRIPT } from './protocol';

/** A worker's global scope, as far as the agent uses it (the page's types are the DOM's). */
export type Wg = typeof globalThis & {
  importScripts?: (...urls: string[]) => void;
  close(): void;
  WorkerLocation?: { prototype: object };
};

/** What one session asked for. */
export interface Settings {
  patterns: Protocol.Network.BlockPattern[];
  /** setBlockedURLs' deprecated `urls`, as regular expressions. */
  wildcards: RegExp[];
  headers: Record<string, string>;
  cacheDisabled: boolean;
  /** Offline for every request (true), for those matching the rules' patterns, or not at all. */
  offline: boolean | Protocol.Network.NetworkConditions[];
  userAgent?: Protocol.Network.SetUserAgentOverrideRequest | undefined;
}

export const noSettings = (): Settings => ({
  patterns: [],
  wildcards: [],
  headers: {},
  cacheDisabled: false,
  offline: false,
});

/** A request of the worker's, as far as it went. */
export interface WorkerRequest {
  id: string;
  url: string;
  method: string;
  type: 'Fetch' | 'XHR';
  headers: Record<string, string>;
  postData?: string | undefined;
  stack: string | undefined;
  start: number;
  wall: number;
  state: 'sent' | 'headers' | 'done' | 'failed';
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  responseTime?: number;
  endTime?: number;
  errorText?: string;
  blockedReason?: Protocol.Network.BlockedReason;
  canceled?: boolean;
  size?: number;
  /** The body, once read: text, or base64. */
  body?: { body: string; base64Encoded: boolean };
}

/** Whether a URLPattern string matches `url`; one that does not parse matches nothing. */
function matches(pattern: string, url: string): boolean {
  try {
    return new URLPattern(pattern).test(url);
  } catch {
    return false;
  }
}

/** A wildcard pattern of setBlockedURLs' `urls` ('*' for anything) as a regular expression. */
export const wildcard = (pattern: string) =>
  new RegExp(
    '^' +
      pattern
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$'
  );

function blocks(s: Settings, url: string): boolean {
  for (const { urlPattern, block } of s.patterns) if (matches(urlPattern, url)) return block;
  return s.wildcards.some(re => re.test(url));
}

function offlineFor(s: Settings, url: string): boolean {
  if (typeof s.offline === 'boolean') return s.offline;
  const rule = s.offline.find(c => !c.urlPattern || matches(c.urlPattern, url));
  return !!rule?.offline;
}

const NO_THROTTLING = 'Not supported in the page: requests are throttled by the browser';

/** Whether conditions slow requests down; 0 or less is no limit, as in Chrome. */
const throttles = (c: Protocol.Network.NetworkConditions | Protocol.Network.EmulateNetworkConditionsRequest) =>
  [c.latency, c.downloadThroughput, c.uploadThroughput, c.packetLoss].some(v => (v ?? 0) > 0);

/** How many requests are kept for a session that enables Network later, the oldest dropped first. */
const KEPT_REQUESTS = 1000;

/** The worker's requests and what its sessions ask of them. */
export class WorkerNetwork {
  readonly requests: WorkerRequest[] = [];
  readonly settings = new Map<object, Settings>();
  readonly #listeners = new Set<(rec: WorkerRequest) => void>();
  #seq = 0;
  /** Monotonic time in ms on the page's clock (its performance.now()), for timestamps the frontend compares with the page's. */
  now: () => number;

  constructor(
    private readonly w: Wg,
    /** Resolves a URL the worker's code gave against its script's URL. */
    private readonly resolve: (url: string) => string,
    pageTimeOrigin: number
  ) {
    const perf = w.performance;
    this.now = () => perf.timeOrigin + perf.now() - pageTimeOrigin;
    this.#hookFetch();
    this.#hookXhr();
  }

  onRequest(listener: (rec: WorkerRequest) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(rec: WorkerRequest) {
    this.#listeners.forEach(listener => listener(rec));
  }

  #start(url: string, method: string, type: 'Fetch' | 'XHR', headers: Record<string, string>, postData?: string) {
    const rec: WorkerRequest = {
      id: `w${++this.#seq}`,
      url,
      method: method.toUpperCase(),
      type,
      headers,
      postData,
      stack: new Error().stack,
      start: this.now(),
      wall: Date.now(),
      state: 'sent',
    };
    this.requests.push(rec);
    if (this.requests.length > KEPT_REQUESTS) this.requests.splice(0, this.requests.length - KEPT_REQUESTS);
    return rec;
  }

  #fail(rec: WorkerRequest, errorText: string, extra: Partial<WorkerRequest> = {}) {
    Object.assign(rec, { state: 'failed', endTime: this.now(), errorText }, extra);
    this.#changed(rec);
  }

  /** What every session asks of a request: to fail it, or the headers and cache mode it goes with. */
  intercept(url: string): { fail?: Partial<WorkerRequest>; headers: Record<string, string>; noCache: boolean } {
    const all = [...this.settings.values()];
    // Chrome fails a blocked request before it would go out, offline or not.
    if (all.some(s => blocks(s, url)))
      return {
        fail: { errorText: 'net::ERR_BLOCKED_BY_CLIENT', blockedReason: 'inspector' },
        headers: {},
        noCache: false,
      };
    if (all.some(s => offlineFor(s, url)))
      return { fail: { errorText: 'net::ERR_INTERNET_DISCONNECTED' }, headers: {}, noCache: false };
    const headers: Record<string, string> = {};
    let noCache = false;
    for (const s of all) {
      Object.assign(headers, s.headers);
      if (s.userAgent) {
        headers['User-Agent'] = s.userAgent.userAgent;
        if (s.userAgent.acceptLanguage) headers['Accept-Language'] = s.userAgent.acceptLanguage;
      }
      noCache ||= s.cacheDisabled;
    }
    return { headers, noCache };
  }

  #hookFetch() {
    const { w } = this;
    const native = w.fetch;
    if (!native) return;
    const NativeRequest = w.Request;
    // oxlint-disable-next-line typescript/no-this-alias -- the proxies' traps have their own `this`
    const net = this;
    w.fetch = new Proxy(native, {
      apply(target, self, args: unknown[]) {
        let input = args[0];
        const init: RequestInit =
          typeof args[1] === 'object' && args[1] !== null ? { ...(args[1] as RequestInit) } : {};
        if (!(input instanceof NativeRequest)) {
          try {
            input = net.resolve(String(input));
          } catch {
            return Promise.reject(
              new TypeError(
                `Failed to execute 'fetch' on 'WorkerGlobalScope': Failed to parse URL from ${String(input)}`
              )
            );
          }
        }
        let request: Request;
        try {
          request = new NativeRequest(input as RequestInfo, init);
        } catch (error) {
          return Promise.reject(error);
        }
        const { fail, headers, noCache } = net.intercept(request.url);
        const sent: Record<string, string> = {};
        request.headers.forEach((value, name) => (sent[name] = value));
        Object.assign(sent, headers);
        const body = typeof init.body === 'string' ? init.body : undefined;
        const rec = net.#start(request.url, request.method, 'Fetch', sent, body);
        net.#changed(rec);
        if (fail) {
          net.#fail(rec, fail.errorText ?? '', fail);
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        const extra: RequestInit = {};
        if (Object.keys(headers).length) {
          const merged = new Headers(request.headers);
          for (const [name, value] of Object.entries(headers)) merged.set(name, value);
          extra.headers = merged;
        }
        if (noCache) extra.cache = 'no-store';
        const final = Object.keys(extra).length ? new NativeRequest(request, extra) : request;
        return (Reflect.apply(target, self, [final]) as Promise<Response>).then(
          (response: Response) => {
            net.#responded(rec, response.status, response.statusText, response.headers);
            void response
              .clone()
              .arrayBuffer()
              .then(
                buffer => net.#finish(rec, buffer, response.headers.get('content-type')),
                () => net.#fail(rec, 'net::ERR_FAILED')
              );
            return response;
          },
          (error: unknown) => {
            const aborted = error instanceof DOMException && error.name === 'AbortError';
            net.#fail(rec, aborted ? 'net::ERR_ABORTED' : 'net::ERR_FAILED', { canceled: aborted });
            throw error;
          }
        );
      },
    });
  }

  #responded(rec: WorkerRequest, status: number, statusText: string, headers: Headers | Record<string, string>) {
    const responseHeaders: Record<string, string> = {};
    if (headers instanceof Headers) headers.forEach((value, name) => (responseHeaders[name] = value));
    else Object.assign(responseHeaders, headers);
    const type = responseHeaders['content-type'] ?? '';
    Object.assign(rec, {
      state: 'headers',
      status,
      statusText,
      responseHeaders,
      mimeType: type.split(';')[0]?.trim() ?? '',
      responseTime: this.now(),
    });
    this.#changed(rec);
  }

  #finish(rec: WorkerRequest, buffer: ArrayBuffer, type: string | null) {
    const bytes = new Uint8Array(buffer);
    const text = !type || /^text\/|json|javascript|xml/.test(type);
    let body: string;
    if (text) body = new TextDecoder().decode(bytes);
    else {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      body = btoa(binary);
    }
    Object.assign(rec, {
      state: 'done',
      endTime: this.now(),
      size: bytes.length,
      body: { body, base64Encoded: !text },
    });
    this.#changed(rec);
  }

  #hookXhr() {
    const { w } = this;
    const proto = w.XMLHttpRequest?.prototype;
    if (!proto) return;
    // oxlint-disable-next-line typescript/no-this-alias -- the proxies' traps have their own `this`
    const net = this;
    const state = new WeakMap<
      XMLHttpRequest,
      { method: string; url: string; async: boolean; headers: Record<string, string> }
    >();
    const open = proto.open;
    proto.open = new Proxy(open, {
      apply(target, self: XMLHttpRequest, args: unknown[]) {
        const url = net.resolve(String(args[1]));
        state.set(self, { method: String(args[0]), url, async: args[2] !== false, headers: {} });
        return Reflect.apply(target, self, [args[0], url, ...args.slice(2)]);
      },
    });
    proto.setRequestHeader = new Proxy(proto.setRequestHeader, {
      apply(target, self: XMLHttpRequest, args: unknown[]) {
        const s = state.get(self);
        Reflect.apply(target, self, args);
        if (s) s.headers[String(args[0])] = String(args[1]);
      },
    });
    proto.send = new Proxy(proto.send, {
      apply(target, self: XMLHttpRequest, args: unknown[]) {
        const s = state.get(self);
        if (!s) return Reflect.apply(target, self, args);
        const { fail, headers, noCache } = net.intercept(s.url);
        const rec = net.#start(
          s.url,
          s.method,
          'XHR',
          { ...s.headers, ...headers },
          typeof args[0] === 'string' ? args[0] : undefined
        );
        net.#changed(rec);
        for (const [name, value] of Object.entries(headers)) self.setRequestHeader(name, value);
        // XHR has no cache mode: the headers Chrome sends then make the server answer anew. Same
        // origin only, where they need no CORS preflight that Chrome's would not.
        if (noCache && new URL(s.url).origin === w.location.origin) {
          self.setRequestHeader('Cache-Control', 'no-cache');
          self.setRequestHeader('Pragma', 'no-cache');
        }
        if (fail) {
          // Sent to a blob URL that does not exist, so that the worker's XHR fails as Chrome's does,
          // with a network error, without anything going out.
          net.#fail(rec, fail.errorText ?? '', fail);
          Reflect.apply(open, self, [s.method, `blob:${w.location.origin}/devtools-anywhere-blocked`, s.async]);
          return Reflect.apply(target, self, []);
        }
        const onDone = () => {
          if (rec.state === 'failed' || rec.state === 'done') return;
          if (self.status === 0) return net.#fail(rec, 'net::ERR_FAILED');
          if (rec.state === 'sent')
            net.#responded(rec, self.status, self.statusText, parseHeaders(self.getAllResponseHeaders()));
          const response: unknown =
            self.responseType === '' || self.responseType === 'text' ? self.responseText : self.response;
          if (typeof response === 'string')
            void net.#finish(rec, new TextEncoder().encode(response).buffer, rec.mimeType || 'text/plain');
          else if (response instanceof ArrayBuffer) void net.#finish(rec, response, rec.mimeType ?? null);
          else void net.#finish(rec, new ArrayBuffer(0), rec.mimeType ?? null);
        };
        self.addEventListener('readystatechange', () => {
          if (self.readyState === 2 && rec.state === 'sent')
            net.#responded(rec, self.status, self.statusText, parseHeaders(self.getAllResponseHeaders()));
          if (self.readyState === 4) onDone();
        });
        self.addEventListener(
          'abort',
          () => rec.state !== 'failed' && net.#fail(rec, 'net::ERR_ABORTED', { canceled: true })
        );
        try {
          const result = Reflect.apply(target, self, args);
          // A synchronous request is over by now.
          if (self.readyState === 4) onDone();
          return result;
        } catch (error) {
          net.#fail(rec, 'net::ERR_FAILED');
          throw error;
        }
      },
    });
  }
}

function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.trim().split(/[\r\n]+/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

/** The CDP events of a request, from where it was last reported to where it is. */
export function requestEvents(
  rec: WorkerRequest,
  done: Set<string>,
  documentURL: string,
  scriptIdOf: (url: string) => string
): [string, object][] {
  const events: [string, object][] = [];
  if (!done.has('request')) {
    done.add('request');
    const callFrames = parseStack(rec.stack, scriptIdOf).filter(f => !f.url.includes(WORKER_SCRIPT));
    const request: Protocol.Network.Request = {
      url: rec.url,
      method: rec.method,
      headers: rec.headers,
      initialPriority: 'High',
      referrerPolicy: 'strict-origin-when-cross-origin',
    };
    if (rec.postData !== undefined) Object.assign(request, { postData: rec.postData, hasPostData: true });
    events.push([
      'Network.requestWillBeSent',
      {
        requestId: rec.id,
        // A worker's requests have no loader, as in Chrome.
        loaderId: '',
        documentURL,
        request,
        timestamp: rec.start / 1000,
        wallTime: rec.wall / 1000,
        initiator: callFrames.length ? { type: 'script', stack: { callFrames } } : { type: 'other' },
        redirectHasExtraInfo: false,
        type: rec.type,
        hasUserGesture: false,
      } satisfies Protocol.Network.RequestWillBeSentEvent,
    ]);
  }
  if ((rec.state === 'headers' || rec.state === 'done') && !done.has('response')) {
    done.add('response');
    events.push([
      'Network.responseReceived',
      {
        requestId: rec.id,
        loaderId: '',
        timestamp: (rec.responseTime ?? rec.start) / 1000,
        type: rec.type,
        response: {
          url: rec.url,
          status: rec.status ?? 0,
          statusText: rec.statusText ?? '',
          headers: rec.responseHeaders ?? {},
          mimeType: rec.mimeType ?? '',
          charset: '',
          connectionReused: false,
          connectionId: 0,
          encodedDataLength: 0,
          securityState: 'unknown',
        },
        hasExtraInfo: false,
      } satisfies Protocol.Network.ResponseReceivedEvent,
    ]);
  }
  if (rec.state === 'done' && !done.has('end')) {
    done.add('end');
    events.push([
      'Network.loadingFinished',
      {
        requestId: rec.id,
        timestamp: (rec.endTime ?? rec.start) / 1000,
        encodedDataLength: rec.size ?? 0,
      } satisfies Protocol.Network.LoadingFinishedEvent,
    ]);
  } else if (rec.state === 'failed' && !done.has('end')) {
    done.add('end');
    events.push([
      'Network.loadingFailed',
      {
        requestId: rec.id,
        timestamp: (rec.endTime ?? rec.start) / 1000,
        type: rec.type,
        errorText: rec.errorText ?? '',
        canceled: !!rec.canceled,
        ...(rec.blockedReason && { blockedReason: rec.blockedReason }),
      } satisfies Protocol.Network.LoadingFailedEvent,
    ]);
  }
  return events;
}

/** The Network commands of one session, on `settings` (the session's entry in WorkerNetwork.settings). */
export function networkSettingsHandlers(settings: Settings, apply: () => void) {
  const set = (patch: Partial<Settings>) => {
    Object.assign(settings, patch);
    apply();
  };
  return {
    setUserAgentOverride: (params: Protocol.Network.SetUserAgentOverrideRequest) =>
      set({ userAgent: params.userAgent ? params : undefined }),
    setBlockedURLs: (params: Protocol.Network.SetBlockedURLsRequest) =>
      set({ patterns: params.urlPatterns ?? [], wildcards: (params.urls ?? []).map(wildcard) }),
    setExtraHTTPHeaders: ({ headers }: Protocol.Network.SetExtraHTTPHeadersRequest) =>
      set({ headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])) }),
    setCacheDisabled: ({ cacheDisabled }: Protocol.Network.SetCacheDisabledRequest) => set({ cacheDisabled }),
    emulateNetworkConditions: (params: Protocol.Network.EmulateNetworkConditionsRequest) => {
      if (throttles(params)) throw new CdpError(NO_THROTTLING);
      set({ offline: params.offline });
    },
    emulateNetworkConditionsByRule: (params: Protocol.Network.EmulateNetworkConditionsByRuleRequest) => {
      const rules = params.matchedNetworkConditions;
      if (rules.some(throttles)) throw new CdpError(NO_THROTTLING);
      // Chrome's worker session goes by the rules only: `offline` with no rule leaves requests alone.
      set({ offline: rules.every(c => !c.urlPattern) ? rules.some(c => c.offline) : rules });
      return { ruleIds: rules.map((_, i) => `rule-${i}`) };
    },
    // Chrome's answer on a worker's session.
    overrideNetworkState: () => {
      throw new CdpError('Not supported');
    },
  };
}
