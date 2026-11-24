// Shell mode's Service Worker applies DevTools' network conditions (blocked URLs, offline, extra headers, the
// cache disabled) to the requests it sees, which the probe's fetch() and XHR hooks do not. Each case runs the
// same requests in a plain page under real Chrome's conditions and in the shell's page under ours, and compares
// what the page sees and the Network events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CDPSession, Frame, Page } from 'puppeteer-core';
import { launch, setUpAndTearDown } from '../../support/browser.ts';
import type { Env } from '../../support/browser.ts';

let env: Env | undefined;
let page: Page;
let chromePage: Page;
let chrome: CDPSession;
/** What the cases read of a Network event. */
interface NetworkEvent {
  method?: string;
  params?: unknown;
}
interface NetworkParams {
  requestId?: string;
  request?: { url: string };
  errorText?: string;
  blockedReason?: string;
}
/** A command, the same for Chrome and ours. */
type Command = [method: Parameters<CDPSession['send']>[0], params: object];
const chromeEvents: NetworkEvent[] = [];

async function waitFor<T>(predicate: () => Promise<T> | T, timeout = 10000): Promise<T> {
  const start = Date.now();
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch {
      // Navigation in progress.
    }
    if (Date.now() - start > timeout) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
}

/** The shell's page iframe. */
async function pageFrame(): Promise<Frame> {
  const handle = await page.$('#devtools-anywhere-page');
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error('no page frame');
  return frame;
}

const frontendFrame = () => {
  const frame = page.frames().find(f => /fake-frontend/.test(f.url()));
  if (!frame) throw new Error('no frontend frame');
  return frame;
};

let nextId = 1000;
/** Sends a command from the fake frontend to our agent and waits for its answer. */
async function ours(method: Command[0], params: object = {}) {
  const id = ++nextId;
  await frontendFrame().evaluate(m => parent.postMessage(JSON.stringify(m), '*'), { id, method, params });
  const answer = await waitFor(() => frontendFrame().evaluate(id => window.received?.find(m => m.id === id), id));
  if (answer && 'error' in answer) throw new Error(JSON.stringify(answer.error));
  return answer;
}

const oursEvents = () => frontendFrame().evaluate(() => (window.received ?? []).filter(m => m.method));

/** How each request to `marker` ended, by what follows the marker in its URL. */
function outcomes(events: NetworkEvent[], marker: string) {
  const urls = new Map<string | undefined, string | undefined>();
  for (const e of events) {
    const url = (e.params as NetworkParams | undefined)?.request?.url;
    if (e.method === 'Network.requestWillBeSent' && url?.includes(marker))
      urls.set((e.params as NetworkParams).requestId, url.split(marker)[1]);
  }
  const out: Record<string, unknown> = {};
  for (const e of events) {
    const params = (e.params ?? {}) as NetworkParams;
    const key = urls.get(params.requestId);
    if (!key) continue;
    if (e.method === 'Network.loadingFailed')
      out[key] = { errorText: params.errorText, ...(params.blockedReason && { blockedReason: params.blockedReason }) };
    else if (e.method === 'Network.loadingFinished') out[key] ??= 'finished';
  }
  return out;
}

/** The requests a page makes, to URLs carrying `marker`, and what it sees of them. */
const REQUESTS = `(async marker => {
  const load = (el, done = () => 'load') =>
    new Promise(resolve => {
      el.onload = () => resolve(done());
      el.onerror = () => resolve('error');
      setTimeout(() => resolve('timeout'), 4000);
      document.body.append(el);
    });
  const img = new Image();
  img.src = '/playground/icon.svg?' + marker + '-img';
  const script = document.createElement('script');
  script.src = '/tests/e2e/pages/assets/real-frontend.js?' + marker + '-script';
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/tests/e2e/pages/assets/real-frontend.css?' + marker + '-css';
  const frame = document.createElement('iframe');
  frame.src = '/tests/e2e/pages/no-probe.html?' + marker + '-frame';
  const worker = new Worker('/tests/e2e/pages/assets/sw-conditions-worker.js?m=' + marker + '&' + marker + '-worker');
  const fromWorker = new Promise(resolve => {
    worker.onmessage = e => resolve(e.data);
    worker.onerror = () => resolve('error');
    setTimeout(() => resolve('timeout'), 4000);
  });
  const beacon = navigator.sendBeacon('/api/echo?' + marker + '-beacon', 'x');
  const events = new EventSource('/api/echo?' + marker + '-es');
  const [imgSeen, scriptSeen, linkSeen, frameSeen, workerSeen] = await Promise.all([
    load(img),
    load(script),
    load(link),
    load(frame, () => (frame.contentDocument ? 'document' : 'error page')),
    fromWorker,
  ]);
  await new Promise(r => setTimeout(r, 300));
  const es = events.readyState;
  events.close();
  worker.terminate();
  frame.remove();
  return { img: imgSeen, script: scriptSeen, css: linkSeen, frame: frameSeen, worker: workerSeen, beacon, es };
})`;

/** Runs the requests in Chrome's plain page under `set` (then `unset`): what it saw, and how they ended. */
async function inChrome(set: Command, unset: Command, marker: string) {
  chromeEvents.length = 0;
  await chrome.send(set[0], set[1] as never);
  const seen = await chromePage.evaluate(`${REQUESTS}(${JSON.stringify(marker)})`);
  await chrome.send(unset[0], unset[1] as never);
  await new Promise(r => setTimeout(r, 200));
  return { seen, ended: outcomes(chromeEvents, marker) };
}

/** The same in the shell's page under ours. */
async function inShell(set: Command, unset: Command, marker: string) {
  await frontendFrame().evaluate(() => (window.received = []));
  await ours(...set);
  const seen = await (await pageFrame()).evaluate(`${REQUESTS}(${JSON.stringify(marker)})`);
  await ours(...unset);
  await new Promise(r => setTimeout(r, 200));
  return { seen, ended: outcomes(await oursEvents(), marker) };
}

setUpAndTearDown(
  async () => {
    env = await launch();
    chromePage = await env.browser.newPage();
    // Another origin than the shell's (localhost), out of its Service Worker's reach.
    await chromePage.goto(env.baseUrl.replace('localhost', '127.0.0.1') + '/tests/e2e/pages/no-probe.html');
    chrome = await chromePage.createCDPSession();
    for (const method of ['Network.requestWillBeSent', 'Network.loadingFailed', 'Network.loadingFinished'])
      chrome.on(method, (params: unknown) => chromeEvents.push({ method, params }));
    await chrome.send('Network.enable');
    page = await env.browser.newPage();
    await page.goto(env.baseUrl + '/tests/e2e/pages/sw-conditions.html');
    await waitFor(() => page.evaluate(() => !!document.querySelector('devtools-anywhere[data-shell]')));
    await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller));
    // The page iframe loaded before the worker took over: once more, under it.
    await (await pageFrame()).evaluate(() => location.reload());
    await waitFor(async () => (await pageFrame()).evaluate(() => !!navigator.serviceWorker.controller));
    await waitFor(() => frontendFrame().evaluate(() => window.received?.some(m => m.id === 3)));
    await ours('Network.enable');
  },
  () => env?.close()
);

const OFFLINE = { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const ONLINE = { ...OFFLINE, offline: false };

/** Drops the keys a case does not compare. */
const without = (o: object, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([key]) => !keys.includes(key)));

test('blocked URLs fail what the page loads, but not navigations or workers', async () => {
  const set: Command = ['Network.setBlockedURLs', { urls: ['*blocked-*'] }];
  const unset: Command = ['Network.setBlockedURLs', { urls: [] }];
  const chrome = await inChrome(set, unset, 'blocked-c');
  const shell = await inShell(set, unset, 'blocked-o');
  // sendBeacon answers synchronously, before the worker sees the request: true, where Chrome says false.
  assert.equal((chrome.seen as { beacon: boolean }).beacon, false);
  assert.deepEqual(without(shell.seen as object, 'beacon'), without(chrome.seen as object, 'beacon'));
  // The worker's script ('&'): how it is reported does not depend on the worker.
  assert.deepEqual(without(shell.ended, '&'), without(chrome.ended, '&'));
  assert.deepEqual(chrome.ended['-img'], { errorText: '', blockedReason: 'inspector' });
});

test('offline fails every request the worker sees', async () => {
  const set: Command = ['Network.emulateNetworkConditions', OFFLINE];
  const unset: Command = ['Network.emulateNetworkConditions', ONLINE];
  const chrome = await inChrome(set, unset, 'offline-c');
  const shell = await inShell(set, unset, 'offline-o');
  assert.deepEqual(shell.seen, chrome.seen);
  // Chrome reports the iframe's failed navigation; the page's record of it, from Resource Timing, has finished.
  assert.deepEqual(chrome.ended['-frame'], { errorText: 'net::ERR_INTERNET_DISCONNECTED' });
  assert.deepEqual(without(shell.ended, '&', '-frame'), without(chrome.ended, '&', '-frame'));
});

test('offline by rule fails the requests its pattern matches', async () => {
  const rules = { matchedNetworkConditions: [{ urlPattern: '*://*:*/playground/icon.svg?*by-rule-*', ...OFFLINE }] };
  const set: Command = ['Network.emulateNetworkConditionsByRule', rules];
  const unset: Command = ['Network.emulateNetworkConditionsByRule', { matchedNetworkConditions: [] }];
  const chrome = await inChrome(set, unset, 'by-rule-c');
  const shell = await inShell(set, unset, 'by-rule-o');
  assert.equal((chrome.seen as { img: string }).img, 'error');
  assert.deepEqual(shell.seen, chrome.seen);
  assert.deepEqual(shell.ended['-img'], chrome.ended['-img']);
});

/** The worker's own requests, as its target sees them: what it sends on. */
async function workerRequests() {
  const target = env?.browser.targets().find(t => t.type() === 'service_worker');
  if (!target) throw new Error('no service worker target');
  const session = await target.createCDPSession();
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const fromCache = new Map<string, boolean>();
  session.on('Network.requestWillBeSent', e => sent.push({ url: e.request.url, headers: e.request.headers }));
  session.on('Network.responseReceived', e => fromCache.set(e.response.url, !!e.response.fromDiskCache));
  await session.send('Network.enable');
  return { sent, fromCache, detach: () => session.detach() };
}

const header = (headers: Record<string, string> | undefined, name: string) =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

test('extra headers go on navigations and the requests whose mode lets them', async () => {
  const worker = await workerRequests();
  try {
    const set: Command = ['Network.setExtraHTTPHeaders', { headers: { 'X-Extra': 'devtools' } }];
    const unset: Command = ['Network.setExtraHTTPHeaders', { headers: {} }];
    await inShell(set, unset, 'headers-o');
    const extra = (suffix: string) =>
      header(worker.sent.find(r => r.url.includes('headers-o' + suffix))?.headers, 'x-extra');
    // Chrome adds them to every request; a worker cannot to no-cors ones (images, classic scripts, style sheets).
    assert.equal(extra('-frame'), 'devtools');
    assert.equal(extra('-wfetch'), 'devtools');
    assert.equal(extra('-img'), undefined);
    assert.equal(extra('-css'), undefined);
  } finally {
    await worker.detach();
  }
});

test('the cache disabled bypasses the HTTP cache', async () => {
  const worker = await workerRequests();
  try {
    const url = '/tests/e2e/pages/no-probe.html?cacheable&no-cache-o';
    const load = async () =>
      (await pageFrame()).evaluate(
        src =>
          new Promise(resolve => {
            const iframe = document.createElement('iframe');
            iframe.src = src;
            iframe.onload = () => resolve(iframe.remove());
            document.body.append(iframe);
          }),
        url
      );
    const href = env?.baseUrl + url;
    await load();
    await load();
    assert.equal(worker.fromCache.get(href), true, 'cached without the cache disabled');
    worker.fromCache.clear();
    await ours('Network.setCacheDisabled', { cacheDisabled: true });
    await load();
    await ours('Network.setCacheDisabled', { cacheDisabled: false });
    assert.equal(worker.fromCache.get(href), false);
  } finally {
    await worker.detach();
  }
});

/** Loads an image in the shell's page: what the page saw. */
const loadImage = async (src: string) =>
  (await pageFrame()).evaluate(
    src =>
      new Promise(resolve => {
        const img = new Image();
        img.onload = () => resolve('load');
        img.onerror = () => resolve('error');
        img.src = src;
      }),
    src
  );

test('blocked URLs hold while the page reloads', async () => {
  await ours('Network.setBlockedURLs', { urls: ['*kept-*'] });
  await (await pageFrame()).evaluate(() => location.reload());
  await waitFor(async () =>
    (await pageFrame()).evaluate(() => !!window.__devtoolsAnywhereProbe__ && document.readyState === 'complete')
  );
  assert.equal(await loadImage('/playground/icon.svg?kept-1'), 'error');
  await ours('Network.setBlockedURLs', { urls: [] });
  assert.equal(await loadImage('/playground/icon.svg?kept-2'), 'load');
});

test('a request failed by the worker does not take the report of the next one to its URL', async () => {
  const src = '/playground/icon.svg?again';
  await ours('Network.setBlockedURLs', { urls: ['*again*'] });
  assert.equal(await loadImage(src), 'error');
  await ours('Network.setBlockedURLs', { urls: [] });
  assert.equal(await loadImage(src), 'load');
  const records = await waitFor(async () => {
    const found = await (
      await pageFrame()
    ).evaluate(() =>
      window.__devtoolsAnywhereProbe__?.requests
        .filter(r => r.url.endsWith('?again'))
        .map(r => ({ state: r.state, status: r.status, type: r.responseHeaders?.['content-type'] }))
    );
    return found?.length === 2 && found[1]?.type ? found : undefined;
  });
  assert.deepEqual(
    records?.map(r => [r.state, r.status]),
    [
      ['failed', 0],
      ['done', 200],
    ]
  );
});
