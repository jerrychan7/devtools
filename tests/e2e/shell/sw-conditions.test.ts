// Shell mode's Service Worker applies DevTools' network conditions (blocked URLs, offline, extra headers, the
// cache disabled) to the requests it sees, which the probe's fetch() and XHR hooks do not. Each case runs the
// same requests in a plain page under real Chrome's conditions and in the shell's page under ours, and compares
// what the page sees and the Network events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CDPSession, Frame, Page } from 'puppeteer-core';
import type { Protocol } from 'devtools-protocol';
import { launch, setUpAndTearDown } from '../../support/browser.ts';
import type { Env } from '../../support/browser.ts';
import { PAGE_WAIT_LIMIT, WAIT_LIMIT } from '../../../packages/devtools-anywhere/test-support/until.ts';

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

async function waitFor<T>(predicate: () => Promise<T> | T, timeout = WAIT_LIMIT): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value as NonNullable<T>;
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

const frontendFrame = (on: Page = page) => {
  const frame = on.frames().find(f => /fake-frontend/.test(f.url()));
  if (!frame) throw new Error('no frontend frame');
  return frame;
};

let nextId = 1000;
/** Sends a command from the fake frontend to our agent and waits for its answer. */
async function ours(method: Command[0], params: object = {}, on: Page = page) {
  const id = ++nextId;
  await frontendFrame(on).evaluate(m => parent.postMessage(JSON.stringify(m), '*'), { id, method, params });
  const answer = await waitFor(() => frontendFrame(on).evaluate(id => window.received?.find(m => m.id === id), id));
  if (answer && 'error' in answer) throw new Error(JSON.stringify(answer.error));
  return answer;
}

/** Reloads the shell's page and waits for its new document's agent to answer. */
async function reloadPage() {
  await (
    await pageFrame()
  ).evaluate(() => {
    Reflect.set(window, '__beforeReload', true);
    location.reload();
  });
  await waitFor(async () =>
    (await pageFrame()).evaluate(
      () =>
        !Reflect.get(window, '__beforeReload') &&
        typeof window.DevtoolsAnywhere === 'object' &&
        document.readyState === 'complete'
    )
  );
  // Answered once the new document's agent has the session.
  await waitFor(() => ours('Runtime.evaluate', { expression: '1' }).then(() => true));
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
      setTimeout(() => resolve('timeout'), ${PAGE_WAIT_LIMIT});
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
  frame.src = '/tests/e2e/pages/probe/no-probe.html?' + marker + '-frame';
  const worker = new Worker('/tests/e2e/pages/assets/sw-conditions-worker.js?m=' + marker + '&' + marker + '-worker');
  const fromWorker = new Promise(resolve => {
    worker.onmessage = e => resolve(e.data);
    worker.onerror = () => resolve('error');
    setTimeout(() => resolve('timeout'), ${PAGE_WAIT_LIMIT});
  });
  const beacon = navigator.sendBeacon('/api/echo?' + marker + '-beacon', 'x');
  const events = new EventSource('/api/echo?' + marker + '-es');
  // Its first attempt has failed (closed, or waiting to reconnect) once it reports an error.
  const esFailed = new Promise(resolve => (events.onerror = resolve));
  const [imgSeen, scriptSeen, linkSeen, frameSeen, workerSeen] = await Promise.all([
    load(img),
    load(script),
    load(link),
    load(frame, () => (frame.contentDocument ? 'document' : 'error page')),
    fromWorker,
    esFailed,
  ]);
  const es = events.readyState;
  events.close();
  worker.terminate();
  return { img: imgSeen, script: scriptSeen, css: linkSeen, frame: frameSeen, worker: workerSeen, beacon, es };
})`;

/** The requests of REQUESTS whose end the cases compare (the worker's script is left out: see below). */
const COMPARED = ['-img', '-script', '-css', '-frame', '-beacon', '-es'];

/** Waits until each compared request to `marker` has ended, then tells how they all did. */
const ended = (events: () => Promise<NetworkEvent[]> | NetworkEvent[], marker: string) =>
  waitFor(async () => {
    const out = outcomes(await events(), marker);
    return COMPARED.every(key => key in out) ? out : undefined;
  }).catch(async e => {
    throw new Error(`${e}: ${JSON.stringify(outcomes(await events(), marker))}`);
  });

/** Runs the requests in Chrome's plain page under `set` (then `unset`): what it saw, and how they ended. */
async function inChrome(set: Command, unset: Command, marker: string) {
  chromeEvents.length = 0;
  await chrome.send(set[0], set[1] as never);
  const seen = await chromePage.evaluate(`${REQUESTS}(${JSON.stringify(marker)})`);
  await chrome.send(unset[0], unset[1] as never);
  return { seen, ended: await ended(() => chromeEvents, marker) };
}

/** The same in the shell's page under ours. */
async function inShell(set: Command, unset: Command, marker: string) {
  await frontendFrame().evaluate(() => (window.received = []));
  await ours(...set);
  const seen = await (await pageFrame()).evaluate(`${REQUESTS}(${JSON.stringify(marker)})`);
  await ours(...unset);
  return { seen, ended: await ended(oursEvents, marker) };
}

setUpAndTearDown(
  async () => {
    env = await launch();
    chromePage = await env.browser.newPage();
    // Another origin than the shell's (localhost), out of its Service Worker's reach.
    await chromePage.goto(env.baseUrl.replace('localhost', '127.0.0.1') + '/tests/e2e/pages/probe/no-probe.html');
    chrome = await chromePage.createCDPSession();
    for (const method of ['Network.requestWillBeSent', 'Network.loadingFailed', 'Network.loadingFinished'])
      chrome.on(method, (params: unknown) => chromeEvents.push({ method, params }));
    await chrome.send('Network.enable');
    page = await env.browser.newPage();
    await page.goto(env.baseUrl + '/tests/e2e/pages/shell/sw-conditions.html');
    await waitFor(() => page.evaluate(() => !!document.querySelector('devtools-anywhere[data-shell]')));
    await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller));
    // The page iframe loaded before the worker took over: once more, under it.
    await waitFor(() => frontendFrame().evaluate(() => window.received?.some(m => m.id === 3)));
    await reloadPage();
    assert.ok(await (await pageFrame()).evaluate(() => !!navigator.serviceWorker.controller));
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
  assert.deepEqual(chrome.ended['-frame'], { errorText: 'net::ERR_INTERNET_DISCONNECTED' });
  assert.deepEqual(without(shell.ended, '&'), without(chrome.ended, '&'));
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
    const url = '/tests/e2e/pages/probe/no-probe.html?cacheable&no-cache-o';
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
  await reloadPage();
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

test("blocking leaves devtools-anywhere's own scripts alone", async () => {
  // A pattern matching every script, the probe's and the bundle's included: in Chrome, DevTools is not in the page.
  await ours('Network.setBlockedURLs', { urls: ['*.js*'] });
  try {
    await reloadPage();
    // The page's own scripts are still blocked.
    const seen = await (
      await pageFrame()
    ).evaluate(
      () =>
        new Promise(resolve => {
          const script = document.createElement('script');
          script.onload = () => resolve('load');
          script.onerror = () => resolve('error');
          script.src = '/tests/e2e/pages/assets/real-frontend.js?own';
          document.body.append(script);
        })
    );
    assert.equal(seen, 'error');
  } finally {
    await waitFor(() => frontendFrame());
    await ours('Network.setBlockedURLs', { urls: [] });
  }
});

test('the blocks of several DevTools sessions add up', async () => {
  const second = async (method: string, params: object) =>
    (await pageFrame()).evaluate(
      async (method, params) => {
        window.__sessions ??= [window.DevtoolsAnywhere.createCdpSession()];
        const session = window.__sessions[0];
        if (!session) throw new Error('no session');
        await session.call(method, params);
      },
      method,
      params
    );
  await second('Network.setBlockedURLs', { urls: ['*sessions-*'] });
  await ours('Network.setBlockedURLs', { urls: [] });
  assert.equal(await loadImage('/playground/icon.svg?sessions-1'), 'error');
  await second('Network.setBlockedURLs', { urls: [] });
  assert.equal(await loadImage('/playground/icon.svg?sessions-2'), 'load');
});

test("a nested iframe's blocked subresource is reported failed", async () => {
  // The page was reloaded by the cases before: its new agent has Network enabled again.
  await ours('Network.enable');
  const frame = await pageFrame();
  await frame.evaluate(
    () =>
      new Promise(resolve => {
        const iframe = document.createElement('iframe');
        iframe.id = 'nested';
        iframe.onload = resolve;
        iframe.src = '/tests/e2e/pages/probe/no-probe.html?nested';
        document.body.append(iframe);
      })
  );
  await frontendFrame().evaluate(() => (window.received = []));
  await ours('Network.setBlockedURLs', { urls: ['*nested-img*'] });
  const seen = await frame.evaluate(
    () =>
      new Promise(resolve => {
        const w = document.querySelector<HTMLIFrameElement>('#nested')?.contentWindow as typeof window;
        const img = w.document.createElement('img');
        img.onload = () => resolve('load');
        img.onerror = () => resolve('error');
        img.src = '/playground/icon.svg?nested-img';
      })
  );
  await ours('Network.setBlockedURLs', { urls: [] });
  assert.equal(seen, 'error');
  const ended = await waitFor(async () => {
    const out = outcomes(await oursEvents(), 'nested-');
    return Object.keys(out).length ? out : undefined;
  });
  assert.deepEqual(ended, { img: { errorText: '', blockedReason: 'inspector' } });
});

/** An iframe that, loaded, navigates itself (from its own script) to `marker`-self: whether it got a document. */
const SELF_NAVIGATION = `(async marker => {
  const frame = document.createElement('iframe');
  frame.src = '/tests/e2e/pages/probe/no-probe.html?' + marker + '-first';
  await new Promise(resolve => {
    frame.onload = resolve;
    document.body.append(frame);
  });
  await window.__goOffline();
  await new Promise(resolve => {
    frame.onload = resolve;
    frame.contentWindow.eval('location.href = "/tests/e2e/pages/probe/no-probe.html?' + marker + '-self"');
  });
  const seen = frame.contentDocument ? 'document' : 'error page';
  // Removed, so that the cases after find the page as before.
  frame.remove();
  return seen;
})`;

test('offline fails an iframe navigating itself, and Network says so', async () => {
  // The page calls back to go offline once the iframe has loaded.
  const run = async (target: Page | Frame, set: () => Promise<unknown>, marker: string) => {
    await target.evaluate(() => {
      Reflect.set(window, '__goOffline', () => new Promise(resolve => Reflect.set(window, '__offlineDone', resolve)));
    });
    const seen = target.evaluate(`${SELF_NAVIGATION}(${JSON.stringify(marker)})`);
    await waitFor(() => target.evaluate(() => !!Reflect.get(window, '__offlineDone')));
    await set();
    await target.evaluate(() => (Reflect.get(window, '__offlineDone') as () => void)());
    return seen;
  };
  chromeEvents.length = 0;
  const chromeSeen = await run(chromePage, () => chrome.send('Network.emulateNetworkConditions', OFFLINE), 'selfnav-c');
  await chrome.send('Network.emulateNetworkConditions', ONLINE);
  const chromeEnded = await waitFor(() => {
    const out = outcomes(chromeEvents, 'selfnav-c');
    return '-self' in out ? out : undefined;
  });
  await frontendFrame().evaluate(() => (window.received = []));
  const shellSeen = await run(await pageFrame(), () => ours('Network.emulateNetworkConditions', OFFLINE), 'selfnav-o');
  await ours('Network.emulateNetworkConditions', ONLINE);
  assert.equal(shellSeen, chromeSeen);
  assert.deepEqual(chromeEnded['-self'], { errorText: 'net::ERR_INTERNET_DISCONNECTED' });
  const shellEnded = await waitFor(async () => {
    const out = outcomes(await oursEvents(), 'selfnav-o');
    return '-self' in out ? out : undefined;
  });
  assert.deepEqual(shellEnded['-self'], chromeEnded['-self']);
});

test('two blocked loads of one URL both end failed', async () => {
  await ours('Network.enable');
  await frontendFrame().evaluate(() => (window.received = []));
  await ours('Network.setBlockedURLs', { urls: ['*twice-*'] });
  const seen = await (
    await pageFrame()
  ).evaluate(() =>
    Promise.all(
      [0, 1].map(
        () =>
          new Promise(resolve => {
            const img = new Image();
            img.onload = () => resolve('load');
            img.onerror = () => resolve('error');
            img.src = '/playground/icon.svg?twice-1';
          })
      )
    )
  );
  await ours('Network.setBlockedURLs', { urls: [] });
  assert.deepEqual(seen, ['error', 'error']);
  const failed = await waitFor(async () => {
    const events = await oursEvents();
    const ids = events
      .filter(
        e => e.method === 'Network.requestWillBeSent' && (e.params as NetworkParams).request?.url.includes('twice-1')
      )
      .map(e => (e.params as NetworkParams).requestId);
    const ends = events.filter(
      e =>
        (e.method === 'Network.loadingFailed' || e.method === 'Network.loadingFinished') &&
        ids.includes((e.params as NetworkParams).requestId)
    );
    return ids.length && ends.length === ids.length ? ends.map(e => e.method) : undefined;
  });
  assert.ok(
    failed.every(m => m === 'Network.loadingFailed'),
    failed.join(', ')
  );
});

test('the page sees no sessionStorage key of ours for the tab', async () => {
  const keys = await (
    await pageFrame()
  ).evaluate(() => Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)));
  // The shell's own keys stay (shell mode keeps its config there); the tab's id is inside the config.
  assert.ok(!keys.includes('devtools-anywhere:tab'), keys.join(', '));
});

test('blocked URLs hold when the shell comes back from the back/forward cache', async t => {
  await ours('Network.setBlockedURLs', { urls: ['*bfcache-*'] });
  // A mark on the shell's window survives only if the window itself comes back.
  await page.evaluate(() => Reflect.set(window, '__beforeBfcache', true));
  // Chrome says why when it does not use the cache.
  const session = await page.createCDPSession();
  await session.send('Page.enable');
  const notUsed: unknown[] = [];
  session.on('Page.backForwardCacheNotUsed', event => notUsed.push(event));
  await page.goto(env?.baseUrl + '/tests/e2e/pages/probe/no-probe.html');
  await page.goBack();
  await session.detach();
  // Chrome may drop a page from the cache for reasons of its own, such as memory pressure on a busy machine
  // (measured: CacheLimitPrunedOnCriticalMemoryPressure): then there is nothing to check.
  const reasons = (notUsed as Protocol.Page.BackForwardCacheNotUsedEvent[]).flatMap(e => e.notRestoredExplanations);
  if (reasons.length && reasons.every(r => r.type === 'Circumstantial')) {
    t.skip(`not cached by Chrome: ${reasons.map(r => r.reason).join(', ')}`);
    return;
  }
  assert.equal(
    await page.evaluate(() => Reflect.get(window, '__beforeBfcache')),
    true,
    `restored from the cache: ${JSON.stringify(notUsed)}`
  );
  // Puppeteer loses the restored page's child frames: they are reached from the shell's window.
  // The last case: the block is left on.
  const seen = await page.evaluate(src => {
    const pageWindow = document.querySelector<HTMLIFrameElement>('#devtools-anywhere-page')?.contentWindow;
    if (!pageWindow) throw new Error('no page frame');
    return new Promise(resolve => {
      const img = new (pageWindow as typeof window).Image();
      img.onload = () => resolve('load');
      img.onerror = () => resolve('error');
      img.src = src;
    });
  }, '/playground/icon.svg?bfcache-1');
  assert.equal(seen, 'error');
});

test('a tab the page opens, with its sessionStorage copied, keeps its own conditions', async () => {
  if (!env) throw new Error('no browser');
  // Another shell tab opens the copy, so that this case leaves the main page out of an opener relationship.
  const opener = await env.browser.newPage();
  const shellFrame = async (on: Page) => {
    const frame = await (await on.$('#devtools-anywhere-page'))?.contentFrame();
    if (!frame) throw new Error('no page frame');
    return frame;
  };
  const image = async (on: Page, src: string) =>
    (await shellFrame(on)).evaluate(
      src =>
        new Promise(resolve => {
          const img = new Image();
          img.onload = () => resolve('load');
          img.onerror = () => resolve('error');
          img.src = src;
        }),
      src
    );
  try {
    await opener.goto(env.baseUrl + '/tests/e2e/pages/shell/sw-conditions.html?opener');
    await waitFor(async () => (await shellFrame(opener)).evaluate(() => !!navigator.serviceWorker.controller));
    await waitFor(() => frontendFrame(opener).evaluate(() => window.received?.some(m => m.id === 3)));
    // window.open() without noopener copies the tab's sessionStorage, the tab's id included (Chrome 159).
    const target = env.browser.waitForTarget(t => t.url().includes('sw-conditions.html?opened'));
    await opener.evaluate(() => {
      window.open('/tests/e2e/pages/shell/sw-conditions.html?opened', '_blank');
    });
    const opened = await (await target).page();
    if (!opened) throw new Error('no opened page');
    await waitFor(async () => (await shellFrame(opened)).evaluate(() => !!navigator.serviceWorker.controller));
    const ids = await Promise.all(
      [opener, opened].map(p =>
        p.evaluate(() => JSON.parse(sessionStorage.getItem('devtools-anywhere:shell') ?? '{}').tab)
      )
    );
    assert.notEqual(ids[0], ids[1]);
    await ours('Network.setBlockedURLs', { urls: ['*opened-*'] }, opener);
    assert.equal(await image(opened, '/playground/icon.svg?opened-1'), 'load');
    assert.equal(await image(opener, '/playground/icon.svg?opened-2'), 'error');
    await opened.close();
  } finally {
    await opener.close();
  }
});

test('with two shells open, a new iframe and a restarted worker keep to their tab', async () => {
  if (!env) throw new Error('no browser');
  const tabs = [await env.browser.newPage(), await env.browser.newPage()] as const;
  const shellFrame = async (on: Page) => {
    const frame = await (await on.$('#devtools-anywhere-page'))?.contentFrame();
    if (!frame) throw new Error('no page frame');
    return frame;
  };
  const image = async (on: Page, src: string) =>
    (await shellFrame(on)).evaluate(
      src =>
        new Promise(resolve => {
          const img = new Image();
          img.onload = () => resolve('load');
          img.onerror = () => resolve('error');
          img.src = src;
        }),
      src
    );
  const iframe = async (on: Page, src: string) =>
    (await shellFrame(on)).evaluate(
      src =>
        new Promise(resolve => {
          const frame = document.createElement('iframe');
          frame.onload = () => {
            resolve(frame.contentDocument ? 'document' : 'error page');
            frame.remove();
          };
          frame.src = src;
          document.body.append(frame);
        }),
      src
    );
  try {
    // At different URLs: the parent of a new iframe is found by its URL, the iframe's referrer.
    for (const [i, tab] of tabs.entries()) {
      await tab.goto(env.baseUrl + '/tests/e2e/pages/shell/sw-conditions.html?two-' + i);

      await waitFor(async () => (await shellFrame(tab)).evaluate(() => !!navigator.serviceWorker.controller));
      await waitFor(() => frontendFrame(tab).evaluate(() => window.received?.some(m => m.id === 3)));
    }
    const [first, second] = tabs;
    await ours('Network.setBlockedURLs', { urls: ['*two-img*'] }, first);
    await ours(
      'Network.emulateNetworkConditionsByRule',
      {
        matchedNetworkConditions: [
          { urlPattern: '*://*:*/tests/e2e/pages/probe/no-probe.html?*two-frame*', ...OFFLINE },
        ],
      },
      first
    );
    // A new iframe's first navigation has no client: its tab is its parent's, the document at its referrer.
    assert.deepEqual(
      [
        await iframe(first, '/tests/e2e/pages/probe/no-probe.html?two-frame-1'),
        await iframe(second, '/tests/e2e/pages/probe/no-probe.html?two-frame-2'),
      ],
      ['error page', 'document']
    );
    // The worker stopped, it starts again for the next request: it still knows each document's tab.
    const session = await first.createCDPSession();
    await session.send('ServiceWorker.enable');
    await session.send('ServiceWorker.stopAllWorkers');
    await session.detach();
    assert.deepEqual(
      [await image(first, '/playground/icon.svg?two-img-1'), await image(second, '/playground/icon.svg?two-img-2')],
      ['error', 'load']
    );
  } finally {
    for (const tab of tabs) await tab.close();
  }
});

test('offline fails the page reloading itself, and Network says so', async () => {
  if (!env) throw new Error('no browser');
  const pageUrl = chromePage.url();
  // The latest request to the URL: the reload's, not the first load's.
  const sentTo = (events: NetworkEvent[], url: string) =>
    (
      events.findLast(e => e.method === 'Network.requestWillBeSent' && (e.params as NetworkParams).request?.url === url)
        ?.params as NetworkParams | undefined
    )?.requestId;
  const failedOf = (events: NetworkEvent[], url: string) => {
    const id = sentTo(events, url);
    return events.find(e => e.method === 'Network.loadingFailed' && (e.params as NetworkParams).requestId === id)
      ?.params as NetworkParams | undefined;
  };
  chromeEvents.length = 0;
  await chrome.send('Network.emulateNetworkConditions', OFFLINE);
  await chromePage.reload().catch(() => {});
  const chromeFailed = await waitFor(() => failedOf(chromeEvents, pageUrl));
  await chrome.send('Network.emulateNetworkConditions', ONLINE);
  await chromePage.goto(pageUrl);
  // A shell of its own: its page is left on its error page, with no agent to bring it back.
  const tab = await env.browser.newPage();
  try {
    await tab.goto(env.baseUrl + '/tests/e2e/pages/shell/sw-conditions.html?reload');
    const shellFrame = async () => {
      const frame = await (await tab.$('#devtools-anywhere-page'))?.contentFrame();
      if (!frame) throw new Error('no page frame');
      return frame;
    };
    await waitFor(async () => (await shellFrame()).evaluate(() => !!navigator.serviceWorker.controller));
    await waitFor(() => frontendFrame(tab).evaluate(() => window.received?.some(m => m.id === 3)));
    await ours('Network.enable', {}, tab);
    await ours('Network.emulateNetworkConditions', OFFLINE, tab);
    const shellUrl = await (await shellFrame()).evaluate(() => location.href);
    await (await shellFrame()).evaluate(() => location.reload());
    const events = () => frontendFrame(tab).evaluate(() => (window.received ?? []).filter(m => m.method));
    const failed = await waitFor(async () => failedOf(await events(), shellUrl)).catch(() => undefined);
    assert.equal(chromeFailed.errorText, 'net::ERR_INTERNET_DISCONNECTED');
    assert.equal(failed?.errorText, chromeFailed.errorText);
  } finally {
    await tab.close();
  }
});

test("the worker tells the probe it adds the policies of the page's response", async () => {
  assert.ok(env);
  // A tab of its own: the page loaded under the worker, whatever the tests before did to theirs.
  const tab = await env.browser.newPage();
  try {
    await tab.goto(env.baseUrl + '/tests/e2e/pages/shell/sw-conditions.html');
    await waitFor(() => tab.evaluate(() => !!navigator.serviceWorker.controller));
    const frame = async () => {
      const handle = await tab.$('#devtools-anywhere-page');
      const found = await handle?.contentFrame();
      if (!found) throw new Error('no page frame');
      return found;
    };
    // The page iframe may have loaded before the worker took over: once more, under it.
    await (await frame()).evaluate(() => location.reload());
    const policy = await waitFor(async () =>
      (await frame()).evaluate(() =>
        document.querySelector('script[data-worker-policy]')?.getAttribute('data-worker-policy')
      )
    );
    // The playground's pages have neither a CSP nor an embedder policy.
    assert.deepEqual(JSON.parse(policy), { csp: [], coep: null });
  } finally {
    await tab.close();
  }
});
