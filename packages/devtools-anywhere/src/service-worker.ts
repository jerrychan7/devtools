// devtools-anywhere-service-worker.js: optional Service Worker for shell mode.
//
// While shell mode is on, it injects the probe at the top of <head> of every same-origin
// page loaded into an iframe, so pages that do not include the probe themselves are still
// captured when the page iframe navigates to them. The shell registers it with the probe
// URL in the query string (`?probe=…&shell`) and unregisters it when shell mode ends. The
// DevTools frontend page is left alone even if same-origin: recognized by its content (the
// anywhere_app entry point, or a `<meta name="devtools-anywhere-frontend">` right after
// <head>) by the time the probe would go in, whatever URL it is opened at.
//
// Shell mode can end without the shell unregistering the worker (sessionStorage cleared, the
// tab navigated away, the shell closed), so the worker checks it on every request: each shell
// document posts a handshake once it controls the worker (kept in the Cache API, as the worker
// may be restarted at any time), and requests are only touched while one of those shells is
// still open as a top-level window. Navigation requests carry no clientId (resultingClientId is
// the new page), so an iframe navigation is checked against the shells alone; a subresource is
// also passed through when its page is a top-level window (not inside a shell). Pages not in
// shell mode also unregister the worker when the probe loads (see probe.ts), unless it answers
// that a shell (in another tab) is still open.
//
// It also reports the details Resource Timing does not expose (request and response headers,
// status text) of same-origin subresources (style sheets, scripts, images, fonts) to
// the page that requested them; the probe adds them to its records. Cross-origin, ranged and
// non-GET requests pass through untouched, so the page's behavior does not change.
//
// It applies DevTools' network conditions (blocked URLs, offline, extra headers, the cache disabled) to the
// requests of the shell's page and its workers, which the probe's fetch() and XHR hooks do not see: the agent posts
// them (cdp-agent/domains/network/sw-conditions.ts). A request DevTools blocks or has offline fails as in Chrome,
// and the page is told how; headers go only where the request's mode lets a worker add them. Requests served from
// the memory cache never reach the worker.
//
// A page's own scripts cannot be paused, so in the same-origin scripts it passes through, each
// `debugger` statement is replaced by a statement of the same length calling a function the probe defines,
// which logs a warning with the stack instead. Lines and columns stay as they were. The Sources
// panel still shows the original: it fetches scripts itself, which this worker does not touch.
// The function is always there first: scripts are only rewritten in shell mode, for pages in the
// shell's iframe, where this worker put the probe first in <head> (or the page has it there itself)
// and the probe defines it as it runs. Scripts of workers (importScripts, which also has the
// `script` destination) are not rewritten: the probe is not in workers. Neither are scripts with
// an integrity hash (the rewrite would fail the check) or in an encoding that is not UTF-8 or
// single-byte. What each script needs is remembered by the hash of its bytes (see
// debugger-rewrite/cache.ts), so a script served again is not lexed again; that memory is dropped
// when a new version of this worker activates.
//
// A Service Worker needs a secure context (HTTPS or localhost), and its scope must cover
// the pages: serve this file from the site root or with `Service-Worker-Allowed: /`.

// Type-checked with the WebWorker library (tsconfig.service-worker.json), separately from the DOM code.
declare const self: ServiceWorkerGlobalScope;
/** Hash of the lexer and the rewrite (build.ts), which the rewrite cache's record is tied to. */
declare const DEVTOOLS_ANYWHERE_REWRITE_BUILD: string;
// The lexer alone (through the rewrite): the agent's entry points would bring DOM code into the worker.
import { RewriteCache, cacheStore } from './debugger-rewrite/cache';
import { rewriteDebugger } from './debugger-rewrite/rewrite';
import {
  CLIENT_TAB,
  NETWORK_CONDITIONS,
  RESPONSE_DETAILS,
  type NetworkConditions,
  type ResponseDetails,
} from './cdp-agent/probe/messages';
import { blocks, offlineFor } from './cdp-agent/probe/sw-conditions';
import type { WorkerPolicy } from './cdp-agent/probe/worker-policy';
import type { ProbeScriptAttributes } from './probe-script';
import { REWRITE_CACHE, SHELL_HANDSHAKE, SHELL_QUERY } from './shell-messages';

const params = new URL(self.location.href).searchParams;
const probe = params.get('probe');
/** The probe's URL, resolved: DevTools' conditions leave it alone. */
const probeHref = probe && new URL(probe, self.location.href).href;
const SNIFF_LIMIT = 64 * 1024;
/** Text re-searched before each new chunk, so a tag split across chunks is still found. */
const SNIFF_OVERLAP = 1024;
/** Marks the DevTools frontend page, which must not get the probe. */
const FRONTEND =
  /<meta\b[^>]*\bname\s*=\s*["']?devtools-anywhere-frontend\b|entrypoints\/anywhere_app\/anywhere_app\.js/i;
const DESTINATIONS = new Set(['style', 'script', 'image', 'font']);
const SHELL_CACHE = 'devtools-anywhere-service-worker-shells';
const shellKey = (id: string) =>
  new URL(`/__devtools-anywhere-shell/${encodeURIComponent(id)}`, self.location.href).href;

/**
 * The documents this worker gave the probe (by client id), each with the same-origin scripts its
 * markup has an integrity hash for (see `inject`): not rewritten, or the check would fail. Only
 * these documents' scripts are rewritten: elsewhere (an about:blank or srcdoc frame, the DevTools
 * frontend) there is no probe to define the hook. Documents that are gone are dropped.
 */
const probed = new Map<string, Set<string>>();

/** Where the `debugger` statements of the scripts served before are. */
const rewriteStore = cacheStore(self.location.href);
const rewrites = new RewriteCache({ store: rewriteStore, build: DEVTOOLS_ANYWHERE_REWRITE_BUILD });

/** Shell documents that made the handshake, by client id, with their tab (loaded lazily from the cache). */
let shells: Promise<Map<string, string>> | undefined;
const loadShells = () =>
  (shells ??= caches
    .open(SHELL_CACHE)
    .then(async cache => {
      const out = new Map<string, string>();
      for (const key of await cache.keys())
        out.set(
          decodeURIComponent(key.url.slice(key.url.lastIndexOf('/') + 1)),
          (await (await cache.match(key))?.text()) ?? ''
        );
      return out;
    })
    .catch(() => new Map<string, string>()));

/** The tabs of the shells that made the handshake and are still open as top-level windows. */
async function openTabs(): Promise<Set<string>> {
  const ids = await loadShells();
  const tabs = new Set<string>();
  for (const [id, tab] of ids) {
    const client = await self.clients.get(id);
    if (client && client.frameType === 'top-level') tabs.add(tab);
    else if (!client) {
      ids.delete(id);
      void caches.open(SHELL_CACHE).then(cache => cache.delete(shellKey(id)));
    }
  }
  return tabs;
}

/** True while a shell that made the handshake is still open as a top-level window. */
const shellOpen = async () => (await openTabs()).size > 0;

/**
 * The tab of each document under shell mode, by client id (CLIENT_TAB): a request's conditions are those of the
 * tab of the document that made it. Kept in the Cache API, as the worker may be restarted at any time while the
 * documents stay; those gone are dropped as it is written.
 */
const clientTabs = new Map<string, string>();
const clientTabsKey = new URL('/__devtools-anywhere-client-tabs', self.location.href).href;
const clientTabsLoaded = caches
  .open(SHELL_CACHE)
  .then(cache => cache.match(clientTabsKey))
  .then(response => response?.json() as Promise<[string, string][]> | undefined)
  .catch(() => undefined)
  .then(stored => {
    // Those told since the worker started are newer.
    for (const [id, tab] of Array.isArray(stored) ? stored : []) if (!clientTabs.has(id)) clientTabs.set(id, tab);
  });

/** Notes the tab of a document, and keeps the documents' tabs. */
async function rememberTab(id: string, tab: string) {
  clientTabs.set(id, tab);
  await clientTabsLoaded;
  const alive = new Set((await self.clients.matchAll({ includeUncontrolled: true })).map(c => c.id));
  for (const known of clientTabs.keys()) if (!alive.has(known)) clientTabs.delete(known);
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(clientTabsKey, new Response(JSON.stringify([...clientTabs])));
}

/** No conditions, for `tab`. */
const none = (tab: string): NetworkConditions => ({
  type: NETWORK_CONDITIONS,
  sessions: [],
  headers: {},
  cacheDisabled: false,
  own: [],
  tab,
});

self.addEventListener('message', event => {
  const source = event.source;
  // A page outside shell mode asks before unregistering this worker (see probe.ts).
  const port = event.ports[0];
  if (event.data?.type === SHELL_QUERY && port) {
    event.waitUntil(shellOpen().then(open => port.postMessage(open)));
    return;
  }
  if (!(source instanceof Client)) return;
  const tab = String(event.data?.tab ?? '');
  if (event.data?.type === CLIENT_TAB) {
    event.waitUntil(rememberTab(source.id, tab));
    return;
  }
  if (event.data?.type === NETWORK_CONDITIONS) {
    event.waitUntil(storeConditions({ ...(event.data as NetworkConditions), tab }));
    return;
  }
  if (event.data?.type !== SHELL_HANDSHAKE) return;
  event.waitUntil(
    loadShells().then(async ids => {
      // A new shell is a new DevTools, which sends its own conditions: those of the tab's shell before are
      // dropped. A shell makes the handshake several times as it starts (in the probe, then before and after
      // registering the worker), by which time its DevTools may have sent them: only the first drops them. One back from the back/forward
      // cache keeps its DevTools and theirs (its id may have been dropped meanwhile: a cached client is not found).
      const known = ids.has(source.id);
      ids.set(source.id, tab);
      const cache = await caches.open(SHELL_CACHE);
      await Promise.all([
        rememberTab(source.id, tab),
        cache.put(shellKey(source.id), new Response(tab)),
        known || event.data.restored || storeConditions(none(tab)),
      ]);
    })
  );
});

/**
 * What DevTools changes about the requests of each tab's page (cdp-agent/domains/network/sw-conditions.ts), as its
 * agent last posted it: kept in the Cache API, as the worker may be restarted at any time, and kept while the page
 * reloads, until its new agent posts them again. `current` is what is known synchronously, to decide in the fetch
 * event whether to answer a request at all; undefined until loaded.
 */
let current: Map<string, NetworkConditions> | undefined;
const conditionsKey = new URL('/__devtools-anywhere-conditions', self.location.href).href;
const conditionsLoaded = caches
  .open(SHELL_CACHE)
  .then(cache => cache.match(conditionsKey))
  .then(response => response?.json() as Promise<[string, NetworkConditions][]> | undefined)
  .catch(() => undefined)
  .then(stored => (current ??= new Map(Array.isArray(stored) ? stored : [])));

/** Whether the conditions change anything. */
const active = (c: NetworkConditions | null | undefined): c is NetworkConditions =>
  !!c &&
  (c.cacheDisabled ||
    Object.keys(c.headers).length > 0 ||
    c.sessions.some(s => s.patterns.length || s.wildcards.length || s.offline !== false));

async function storeConditions(conditions: NetworkConditions) {
  const all = (current ??= new Map());
  const tab = conditions.tab;
  if (active(conditions)) all.set(tab, conditions);
  else all.delete(tab);
  const cache = await caches.open(SHELL_CACHE);
  if (all.size) await cache.put(conditionsKey, new Response(JSON.stringify([...all])));
  else await cache.delete(conditionsKey);
}

/**
 * The tab a request is made in: that of its document (for a navigation, the document the frame has before it, if
 * any); else that of the documents at its referrer (a new iframe's parent, for its first navigation), when they are
 * all of one tab; else that of the only shell open.
 */
async function tabOf(event: FetchEvent, tabs: Set<string>): Promise<string | undefined> {
  await clientTabsLoaded;
  const known = clientTabs.get(event.clientId);
  if (known !== undefined) return known;
  const referrer = event.request.referrer;
  if (referrer) {
    const found = new Set<string>();
    for (const c of await self.clients.matchAll({ type: 'window' })) {
      const tab = c.url === referrer ? clientTabs.get(c.id) : undefined;
      if (tab !== undefined) found.add(tab);
    }
    if (found.size === 1) return [...found][0];
  }
  return tabs.size === 1 ? [...tabs][0] : undefined;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event =>
  // Plans an older worker made may come from an older lexer.
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      // A handle opened before this deletion would be orphaned: the record must go in the new cache.
      caches.delete(REWRITE_CACHE).then(() => rewriteStore.forget()),
    ])
  )
);

/** Same-origin subresources whose details are reported (see `report`). */
const reported = (request: Request) =>
  DESTINATIONS.has(request.destination) &&
  request.method === 'GET' &&
  !request.headers.has('range') &&
  new URL(request.url).origin === self.location.origin;

self.addEventListener('fetch', event => {
  const request = event.request;
  if (!probe) return;
  const navigation = request.mode === 'navigate';
  // Only iframe navigations: top-level pages pass through untouched.
  if (navigation && request.destination !== 'iframe') return;
  // Other requests only while DevTools changes requests (or before that is known): passed through otherwise.
  if (!navigation && !reported(request) && current && !current.size) return;
  event.respondWith(handle(event, probe));
});

/**
 * Answers a request the shell's page (or a worker of it) makes: as DevTools' conditions have it (failed, or
 * with headers added and the HTTP cache bypassed), the page given the probe, the subresource reported.
 */
async function handle(event: FetchEvent, probeUrl: string): Promise<Response> {
  const request = event.request;
  const navigation = request.mode === 'navigate';
  const [tabs, client] = await Promise.all([
    openTabs(),
    navigation ? undefined : self.clients.get(event.clientId),
    conditionsLoaded,
  ]);
  // A navigation's clientId is the frame's document before it, if any: it is checked against the shells alone.
  if (!tabs.size || client?.frameType === 'top-level') return fetch(request);
  const tab = await tabOf(event, tabs);
  const found = tab === undefined || !tabs.has(tab) ? undefined : current?.get(tab);
  const conditions = active(found) ? found : undefined;
  if (conditions) {
    const failure = failureOf(conditions, request, client);
    if (failure) {
      const details = {
        type: RESPONSE_DETAILS,
        url: request.url,
        requestHeaders: headersToObject(request.headers),
        status: 0,
        statusText: '',
        responseHeaders: {},
        ...failure,
      } satisfies ResponseDetails;
      // Resource Timing has an entry for a failed subresource of a window (status 0), not for a worker's script:
      // the page's record of it is failed in turn (probe/network.ts), which holds such entries for the message.
      if (client?.type === 'window' && !navigation && !WORKER_SCRIPTS.has(request.destination))
        client.postMessage(details);
      // A failed iframe navigation has an entry in its parent's document, which made the request (its referrer)
      // when the parent navigates it: the tab's documents at that URL are told.
      if (navigation) {
        const own = event.clientId ? await self.clients.get(event.clientId) : undefined;
        // The frame's document before it (its client: measured on Chrome 159), when it navigated itself: there is
        // no entry for the request in its parent then, and that document records it as its frame's (probe/network.ts).
        if (own && own.url === request.referrer) own.postMessage({ ...details, navigation: true });
        else
          for (const c of await self.clients.matchAll({ type: 'window' }))
            if (c.url === request.referrer && c.frameType !== 'top-level' && clientTabs.get(c.id) === tab)
              c.postMessage(details);
      }
      return Response.error();
    }
  }
  const changed = conditions ? withConditions(request, conditions) : request;
  if (navigation) return inject(changed, probeUrl, event.resultingClientId);
  if (reported(request)) return report(event, changed, client?.type === 'window');
  return fetch(changed);
}

const WORKER_SCRIPTS = new Set(['worker', 'sharedworker']);

/**
 * How Chrome fails a request DevTools blocks (Network.setBlockedURLs) or has offline, if the worker is the one to
 * fail it. Requests without a destination (fetch(), XHR, beacons, EventSource) are the page's hooks' and the
 * worker agent's to fail and report, before they go out (probe/network.ts, cdp-agent/worker/): what reaches the
 * worker is what they let through. Blocking holds for a page's subresources, not for navigations, workers'
 * scripts or what workers load; offline for all of them.
 */
function failureOf(
  conditions: NetworkConditions,
  request: Request,
  client: Client | undefined
): Pick<ResponseDetails, 'errorText' | 'blockedReason'> | undefined {
  if (request.destination === '') return undefined;
  const url = request.url;
  const own = url.split('#')[0];
  if (own === probeHref || conditions.own?.some(u => u.split('#')[0] === own)) return undefined;
  const blockable =
    request.mode !== 'navigate' && !WORKER_SCRIPTS.has(request.destination) && client?.type === 'window';
  if (
    blockable &&
    conditions.sessions.some(s =>
      blocks(
        s.patterns,
        s.wildcards.map(source => new RegExp(source)),
        url
      )
    )
  )
    return { errorText: '', blockedReason: 'inspector' };
  if (conditions.sessions.some(s => offlineFor(s.offline, url))) return { errorText: 'net::ERR_INTERNET_DISCONNECTED' };
  return undefined;
}

/**
 * The request with DevTools' extra headers and the HTTP cache bypassed, as far as a worker can: headers only on
 * same-origin requests whose mode lets them through (not no-cors ones: style sheets, scripts and images of
 * markup), and only GET and HEAD requests, which have no body to carry over. A navigation's request rebuilt is a
 * same-origin one, so a cross-origin navigation is left as it is.
 */
function withConditions(request: Request, conditions: NetworkConditions): Request {
  const sameOrigin = new URL(request.url).origin === self.location.origin;
  if ((request.method !== 'GET' && request.method !== 'HEAD') || (request.mode === 'navigate' && !sameOrigin))
    return request;
  const init: RequestInit = {};
  const entries = Object.entries(conditions.headers);
  if (entries.length && sameOrigin && request.mode !== 'no-cors') {
    const headers = new Headers(request.headers);
    for (const [name, value] of entries) headers.set(name, value);
    init.headers = headers;
  }
  if (conditions.cacheDisabled && request.cache !== 'only-if-cached') init.cache = 'reload';
  return Object.keys(init).length ? new Request(request, init) : request;
}

const headersToObject = (headers: Headers) => Object.fromEntries(headers.entries());

/**
 * Passes a subresource through, then tells the requesting page what the response looks like
 * (kept alive by `waitUntil`): the message still arrives before the request's Resource Timing
 * entry, which only exists once the page has read the response.
 */
async function report(event: FetchEvent, request: Request, fromWindow: boolean): Promise<Response> {
  const original = await fetch(request);
  const integrityUrls = probed.get(event.clientId);
  const response =
    fromWindow &&
    integrityUrls &&
    request.destination === 'script' &&
    !request.integrity &&
    !integrityUrls.has(request.url)
      ? await rewriteDebugger(original, {
          cache: rewrites,
          url: request.url,
          waitUntil: promise => event.waitUntil(promise),
        })
      : original;
  event.waitUntil(
    self.clients.get(event.clientId).then(client =>
      client?.postMessage({
        type: RESPONSE_DETAILS,
        url: request.url,
        requestHeaders: headersToObject(request.headers),
        status: original.status,
        statusText: original.statusText,
        responseHeaders: headersToObject(original.headers),
      } satisfies ResponseDetails)
    )
  );
  return response;
}

async function inject(request: Request, probeUrl: string, clientId: string): Promise<Response> {
  const response = await fetch(request);
  const type = response.headers.get('content-type') || '';
  if (response.type === 'opaqueredirect' || !response.body || !type.includes('text/html')) return response;
  for (const id of probed.keys()) if (!(await self.clients.get(id))) probed.delete(id);
  const integrityUrls = new Set<string>();

  // Scripts with an integrity hash, as the page's markup has them: Chrome leaves `integrity` out
  // of the requests the parser makes for them.
  let markupTail = '';
  const noteIntegrity = (chunk: Uint8Array) => {
    const markup = markupTail + latin1.decode(chunk);
    for (const [tag] of markup.matchAll(/<script\b[^>]*>/gi)) {
      if (!/\sintegrity\s*=/i.test(tag)) continue;
      const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      const url = src?.[1] ?? src?.[2] ?? src?.[3];
      if (url === undefined) continue;
      try {
        integrityUrls.add(new URL(url.replace(/&amp;/g, '&'), request.url).href);
      } catch {
        // Not a URL.
      }
    }
    markupTail = markup.slice(-SNIFF_OVERLAP);
  };
  // The policies of the page's response, which the page cannot read: the probe decides with them
  // where its dedicated workers may start with the worker agent (cdp-agent/probe/workers.ts).
  const policy = JSON.stringify({
    csp: ['content-security-policy', 'content-security-policy-report-only'].flatMap(
      name => response.headers.get(name) ?? []
    ),
    coep: response.headers.get('cross-origin-embedder-policy'),
  } satisfies WorkerPolicy);
  const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const policyName: keyof ProbeScriptAttributes = 'data-worker-policy';
  const tag = new TextEncoder().encode(
    `<script src="${attribute(probeUrl)}" ${policyName}="${attribute(policy)}"></script>`
  );
  // Searched as single-byte text, so string offsets are byte offsets: the page's bytes pass
  // through as they are, whatever its encoding (any ASCII-compatible charset finds <head>).
  const latin1 = new TextDecoder('latin1');
  let pending = new Uint8Array(0);
  /** `pending` as text, decoded a chunk at a time (one byte per character). */
  let text = '';
  /** Where the probe goes: right after <head>, once found. */
  let head = -1;
  let done = false;
  const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of parts) out.set(part, (at += part.length) - part.length);
    return out;
  };
  const injectAt = (at: number) => {
    if (clientId) probed.set(clientId, integrityUrls);
    return concat(pending.subarray(0, at), tag, pending.subarray(at));
  };

  // Streams the page through, deciding as soon as <head> and the tag after it arrive: the
  // DevTools frontend (its marker already received) passes through untouched, other pages get
  // the probe right after <head>. A page without <head> early (anywhere_app.html has none) is held back until its
  // marker, </head> or <body>, at most SNIFF_LIMIT bytes, then gets the probe at the start.
  // Only the new chunk (plus a little of the text before it, for a tag split across chunks)
  // is searched; the whole response is never buffered.
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      noteIntegrity(chunk);
      if (done) return controller.enqueue(chunk);
      const from = Math.max(0, text.length - SNIFF_OVERLAP);
      pending = concat(pending, chunk);
      text += latin1.decode(chunk);
      const recent = text.slice(from);
      let out: Uint8Array | undefined;
      if (FRONTEND.test(recent)) out = pending;
      else {
        const match = head < 0 ? /<head\b[^>]*>/i.exec(recent) : null;
        if (match) head = from + match.index + match[0].length;
        // The frontend's marker is the tag right after <head>: until that tag is complete
        // (it may come in the next chunk), the page is held back.
        if (head >= 0) {
          if (/^\s*(?:[^\s<]|<[^>]*>)/.test(text.slice(head)) || pending.length >= SNIFF_LIMIT) out = injectAt(head);
        } else if (/<\/head\b|<body\b/i.test(recent) || pending.length >= SNIFF_LIMIT) out = injectAt(0);
      }
      if (!out) return;
      controller.enqueue(out);
      done = true;
      pending = new Uint8Array(0);
      text = '';
    },
    flush(controller) {
      if (!done) controller.enqueue(injectAt(head >= 0 ? head : 0));
    },
  });

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
