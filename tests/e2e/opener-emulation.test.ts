// The copy of the emulation Chrome keeps across reloads, out of the page's sight (probe/early-copy.ts),
// and the time zone and locale a tab shares with its opener of the same site but another origin
// (domains/emulation/page-api/opener-link.ts), each compared with Chrome 159. Our side goes through the
// remote server, as a remote DevTools would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Frame, Page } from 'puppeteer-core';
import { startRemoteServer, type RemoteServer } from '@devtools-anywhere/remote-server';
import { startServer } from '../../playground/server.ts';
import { launch, setUpAndTearDown } from '../support/browser.ts';
import type { Env } from '../support/browser.ts';
import { waitFor } from '../support/real-frontend.ts';
import { WAIT_LIMIT } from '../../packages/devtools-anywhere/test-support/until.ts';

let env: Env | undefined;
let remote: RemoteServer | undefined;
/** The same files from another port: another origin of the same site. */
let other: { url: string; close(): void } | undefined;

setUpAndTearDown(
  async () => {
    env = await launch();
    remote = await startRemoteServer({ port: 0, host: '127.0.0.1', token: false });
    other = await startServer(0);
  },
  async () => {
    await env?.close();
    await remote?.close();
    other?.close();
  }
);

const KEY = 'devtools-anywhere:emulation';

/** A stand-in remote DevTools client. */
class Client {
  private seq = 0;
  private readonly answers = new Map<number, (message: unknown) => void>();
  readonly socket: WebSocket;
  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = event => {
      const message: unknown = JSON.parse(String(event.data));
      const id: unknown = typeof message === 'object' && message !== null ? Reflect.get(message, 'id') : undefined;
      if (typeof id === 'number') this.answers.get(id)?.(message);
    };
  }
  static async connect(url: string) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    return new Client(socket);
  }
  call(method: string, params: object = {}) {
    const id = ++this.seq;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise(resolve => this.answers.set(id, resolve));
  }
}

/** A page to drive and its side: Chrome's (a CDP session) or ours (the remote server). */
interface Driven {
  page: Page;
  send(method: string, params: object): Promise<unknown>;
  /** Reloads the page, and waits until it takes commands again. */
  reload(): Promise<void>;
  /** Waits until the page, after a navigation, takes commands again. */
  ready(): Promise<void>;
  close(): Promise<void>;
}

/** Opens `path` (with a tag of its own) on `base` for `side`. */
async function drive(ours: boolean, base: string, tag: string): Promise<Driven> {
  assert.ok(env && remote);
  const at = new URL(remote.url).origin;
  const page = await env.browser.newPage();
  await page.goto(
    ours
      ? `${base}/tests/e2e/pages/inspect/remote-page.html?local&reload-settings&${tag}&remote=${encodeURIComponent(at + '/')}`
      : `${base}/tests/e2e/pages/probe/first-script.html?reload-settings&${tag}`
  );
  if (!ours) {
    const session = await page.createCDPSession();
    return {
      page,
      send: (method, params) => session.send(method as 'Network.enable', params),
      reload: async () => void (await page.reload()),
      ready: async () => {},
      close: async () => {
        await session.detach();
        await page.close();
      },
    };
  }
  const listed = await waitFor(async () => {
    const list: { url: string; webSocketDebuggerUrl: string }[] = await (await fetch(`${at}/json/list`)).json();
    return list.find(t => t.url.includes(tag));
  });
  const client = await Client.connect(listed.webSocketDebuggerUrl);
  const ready = () =>
    waitFor(
      async () => !JSON.stringify(await client.call('Runtime.evaluate', { expression: '1' })).includes('"error"')
    );
  return {
    page,
    send: async (method, params) => {
      const answer = JSON.stringify(await client.call(method, params));
      assert.doesNotMatch(answer, /"error"/, `${method}: ${answer}`);
    },
    reload: async () => {
      const before = await page.evaluate(() => performance.timeOrigin);
      await page.reload();
      // Polled: a wait in the page that was there is lost with it.
      await waitFor(() =>
        page.evaluate(
          t => performance.timeOrigin !== t && document.readyState === 'complete' && !!window.DevtoolsAnywhere,
          before
        )
      );
      await ready();
    },
    ready: async () => void (await ready()),
    close: async () => {
      client.socket.close();
      await page.close();
    },
  };
}

const zone = (page: Page | Frame) => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
const seesKey = (page: Page) =>
  page.evaluate(k => Object.keys(sessionStorage).includes(k) || sessionStorage.getItem(k) !== null, KEY);

/** The key the page sees, and what its first script saw, across a reload and a back/forward cache restore. */
async function hidden(ours: boolean) {
  assert.ok(env);
  const d = await drive(ours, env.baseUrl, ours ? 'hidden-ours' : 'hidden-chrome');
  const out: unknown[] = [];
  await d.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
  out.push(await seesKey(d.page));
  await d.reload();
  out.push(
    await seesKey(d.page),
    await d.page.evaluate(() => (window as unknown as { __first: { timeZone: string } }).__first.timeZone)
  );
  // Away and back: from the back/forward cache when the browser keeps the page there.
  await d.page.evaluate(() => {
    addEventListener('pageshow', e => Reflect.set(window, '__restored', [e.persisted, Object.keys(sessionStorage)]));
  });
  await d.page.goto(env.baseUrl + '/packages/devtools-anywhere/test-support/fixture.html?away');
  await d.page.goBack();
  // A page our side does not get back from the cache says hello to the relay only once loaded: until then, the
  // relay fails commands as Chrome does between two documents.
  await d.ready();
  out.push(await seesKey(d.page), await zone(d.page));
  const restored = (await d.page.evaluate(() => Reflect.get(window, '__restored'))) as [boolean, string[]] | undefined;
  out.push(restored ? restored[1].includes(KEY) : false);
  await d.send('Emulation.setTimezoneOverride', { timezoneId: '' });
  await d.close();
  return out;
}

test('the page never sees the copy, and its next document still applies it first', async () => {
  const chrome = await hidden(false);
  assert.deepEqual(chrome, [false, false, 'Asia/Tokyo', false, 'Asia/Tokyo', false]);
  assert.deepEqual(await hidden(true), chrome);
});

test('restored from the back/forward cache, the page does not see the copy either', async () => {
  assert.ok(env);
  const page = await env.browser.newPage();
  try {
    const url = env.baseUrl + '/tests/e2e/pages/probe/early-probe.html?reload-settings';
    await page.goto(url);
    // The copy as the agent leaves it, then a load that takes it.
    await page.evaluate(k => sessionStorage.setItem(k, JSON.stringify({ timeZone: 'Asia/Tokyo' })), KEY);
    await page.reload();
    const first = await page.evaluate(() => (window as unknown as { __first: { timeZone: string } }).__first.timeZone);
    // Chrome says why when it does not use the cache.
    const session = await page.createCDPSession();
    await session.send('Page.enable');
    const notUsed: string[] = [];
    session.on('Page.backForwardCacheNotUsed', e =>
      notUsed.push(...e.notRestoredExplanations.map(r => `${r.type}: ${r.reason}`))
    );
    // Only the window that comes back from the cache still has it.
    await page.evaluate(k => {
      const shown = new Promise(resolve =>
        addEventListener('pageshow', e => resolve([e.persisted, sessionStorage.getItem(k)]))
      );
      Reflect.set(window, '__restored', shown);
    }, KEY);
    await page.goto(env.baseUrl + '/packages/devtools-anywhere/test-support/fixture.html?away');
    await page.goBack();
    assert.ok(
      await page.evaluate(() => '__restored' in window),
      `not restored from the back/forward cache: ${notUsed.join(', ') || 'Chrome gave no reason'}`
    );
    const restored = await page.evaluate(() => Reflect.get(window, '__restored') as Promise<unknown>);
    await session.detach();
    const seen = await seesKey(page);
    // A new document again (not from the cache): its first script still gets it.
    await page.goto(url + '&again');
    const again = await page.evaluate(() => (window as unknown as { __first: { timeZone: string } }).__first.timeZone);
    assert.deepEqual(
      [first, restored, seen, again, await seesKey(page)],
      ['Asia/Tokyo', [true, null], false, 'Asia/Tokyo', false]
    );
  } finally {
    await page.close();
  }
});

/**
 * What a tab opened on `target` sees of its opener's time zone and locale: at once, live, after the opener reloads.
 * `shares`: whether it is to have the opener's, waited for; if not, it is given some time to take them wrongly.
 */
async function openedOn(ours: boolean, target: string, tag: string, shares: boolean) {
  assert.ok(env);
  const d = await drive(ours, env.baseUrl, tag);
  await d.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
  await d.send('Emulation.setLocaleOverride', { locale: 'de-DE' });
  const created = new Promise<Page | null>(resolve => env?.browser.once('targetcreated', t => resolve(t.page())));
  const path = ours
    ? `/tests/e2e/pages/inspect/remote-page.html?local&reload-settings&${tag}-opened&remote=${encodeURIComponent(new URL(remote?.url ?? '').origin + '/')}`
    : `/tests/e2e/pages/probe/first-script.html?reload-settings&${tag}-opened`;
  await d.page.evaluate(url => void window.open(url), target + path);
  const tab = await created;
  assert.ok(tab);
  await tab.waitForFunction(() => document.readyState === 'complete');
  const settled = async (expected: string) => {
    // Ours hears it by message: given a few hellos to arrive. Chrome's are there at once.
    await waitFor(async () => (await zone(tab)) === expected || null, shares ? WAIT_LIMIT : 5000).catch(() => {});
    return [await zone(tab), await tab.evaluate(() => Intl.DateTimeFormat().resolvedOptions().locale)];
  };
  const out: unknown[] = [await settled('Asia/Tokyo')];
  await d.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Berlin' });
  out.push(await settled('Europe/Berlin'));
  await d.reload();
  await d.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Paris' });
  out.push(await settled('Europe/Paris'));
  await d.send('Emulation.setTimezoneOverride', { timezoneId: '' });
  await d.send('Emulation.setLocaleOverride', {});
  out.push(await settled(Intl.DateTimeFormat().resolvedOptions().timeZone));
  await tab.close();
  await d.close();
  return out;
}

test('a tab of the same site, another origin, shares its opener’s time zone and locale, as in Chrome', async () => {
  assert.ok(other);
  // The same host, another port.
  const target = other.url.replace('127.0.0.1', new URL(env?.baseUrl ?? '').hostname);
  const chrome = await openedOn(false, target, 'site-chrome', true);
  assert.deepEqual(chrome[1], ['Europe/Berlin', 'de-DE']);
  assert.deepEqual(await openedOn(true, target, 'site-ours', true), chrome);
});

test('a tab of another site does not', async () => {
  assert.ok(other && env);
  const host = new URL(env.baseUrl).hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  const target = other.url.replace(new URL(other.url).hostname, host);
  const chrome = await openedOn(false, target, 'cross-chrome', false);
  assert.notEqual((chrome[0] as string[])[0], 'Asia/Tokyo');
  assert.deepEqual(await openedOn(true, target, 'cross-ours', false), chrome);
});

/** The page's frame: in shell mode, the shell's page iframe (the frontend's is elsewhere); else the main frame. */
const pageFrame = (page: Page): Frame =>
  page.frames().find(f => f !== page.mainFrame() && f.url().includes('/tests/e2e/pages/')) ?? page.mainFrame();

/** A target the remote server lists. */
interface Listed {
  id: string;
  url: string;
  webSocketDebuggerUrl: string;
}

/**
 * What a tab of the same origin the page opens sees of its time zone: at once (its first script), then live, with
 * the opener's own; then both again once the tab has reloaded.
 */
async function openedInShell(ours: boolean, tag: string) {
  assert.ok(env && remote);
  const at = new URL(remote.url).origin;
  const base = env.baseUrl;
  const url = (t: string) =>
    ours
      ? `${base}/tests/e2e/pages/inspect/remote-page.html?local&panel&reload-settings&${t}&remote=${encodeURIComponent(at + '/')}`
      : `${base}/tests/e2e/pages/probe/first-script.html?reload-settings&${t}`;
  /** The remote server's targets of this test, once `ready`. */
  const targets = (ready: (all: Listed[]) => boolean) =>
    waitFor(async () => {
      const list: Listed[] = await (await fetch(`${at}/json/list`)).json();
      const own = list.filter(t => t.url.includes(tag));
      return ready(own) ? own : null;
    });
  const page = await env.browser.newPage();
  await page.goto(url(tag));
  let send: (method: string, params: object) => Promise<unknown>;
  let close: () => unknown;
  if (ours) {
    await page.waitForFunction(() => !!document.querySelector('#devtools-anywhere-page'));
    const [listed] = await targets(own => own.length > 0);
    assert.ok(listed);
    const client = await Client.connect(listed.webSocketDebuggerUrl);
    await waitFor(
      async () => !JSON.stringify(await client.call('Runtime.evaluate', { expression: '1' })).includes('"error"')
    );
    send = (method, params) => client.call(method, params);
    close = () => client.socket.close();
  } else {
    const session = await page.createCDPSession();
    send = (method, params) => session.send(method as 'Network.enable', params);
    close = () => session.detach();
  }
  await send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
  const created = new Promise<Page | null>(resolve => env?.browser.once('targetcreated', t => resolve(t.page())));
  // Opened by the page: in shell mode, from the shell's page iframe.
  await waitFor(() => pageFrame(page).evaluate(() => document.readyState === 'complete'));
  await pageFrame(page).evaluate(u => void window.open(u), url(tag + '-opened'));
  const tab = await created;
  assert.ok(tab);
  const frame = () =>
    waitFor(async () => {
      const f = pageFrame(tab);
      const ready = await f.evaluate(() => !!Reflect.get(window, '__first') && document.readyState === 'complete');
      return ready && (!ours || f !== tab.mainFrame()) ? f : null;
    });
  const first = await (
    await frame()
  ).evaluate(() => (window as unknown as { __first: { timeZone: string } }).__first.timeZone);
  /** The tab's target, one of its own as in Chrome: the opener's stays the opener's. */
  const ownTarget = async () => {
    const opened = (t: { url: string }) => t.url.includes(`${tag}-opened`);
    const own = await targets(all => all.some(opened) && all.some(t => !opened(t)));
    return own.find(opened)?.id;
  };
  const target = ours && (await ownTarget());
  // Shared, not told by message: there once the command is answered, as in Chrome.
  const both = async (timezoneId: string) => {
    await send('Emulation.setTimezoneOverride', { timezoneId });
    return [await zone(await frame()), await zone(pageFrame(page))];
  };
  const live = await both('Europe/Berlin');
  await tab.reload();
  await frame();
  if (ours) assert.equal(await ownTarget(), target, 'the reloaded tab keeps its target');
  const reloaded = await both('Europe/Paris');
  await send('Emulation.setTimezoneOverride', { timezoneId: '' });
  await tab.close();
  await close();
  await page.close();
  return [first, live, reloaded];
}

test('in shell mode, a tab the page opens of its origin has its time zone at once and live, as in Chrome', async () => {
  const chrome = await openedInShell(false, 'shell-chrome');
  assert.deepEqual(chrome, ['Asia/Tokyo', ['Europe/Berlin', 'Europe/Berlin'], ['Europe/Paris', 'Europe/Paris']]);
  assert.deepEqual(await openedInShell(true, 'shell-ours'), chrome);
});

/**
 * The times (ms after the open) of our messages the opener at `openerUrl` hears from a tab with the agent it
 * opens, until 6 s after that tab's first may have come: its agent says hello as it starts. The seconds are the
 * opener's own, as the agent paces its hellos (opener-link.ts) with nothing else to tell by.
 */
async function hellosTo(openerUrl: string, tag: string) {
  assert.ok(env && remote);
  const page = await env.browser.newPage();
  // Before any listener of the page or of the agent.
  await page.evaluateOnNewDocument(() => {
    const seen: number[] = [];
    Reflect.set(window, '__seen', seen);
    addEventListener(
      'message',
      e => JSON.stringify(e.data).includes('__devtoolsAnywhereTimeLocale__') && seen.push(performance.now()),
      true
    );
  });
  await page.goto(openerUrl);
  const created = new Promise<Page | null>(resolve => env?.browser.once('targetcreated', t => resolve(t.page())));
  const opened = await page.evaluate(
    url => [performance.now(), void window.open(url)][0] as number,
    `${env.baseUrl}/tests/e2e/pages/inspect/remote-page.html?local&${tag}&remote=${encodeURIComponent(new URL(remote.url).origin + '/')}`
  );
  const tab = await created;
  assert.ok(tab);
  await tab.waitForFunction(() => 'DevtoolsAnywhere' in window && document.readyState === 'complete', { polling: 50 });
  // What the tab said while it loaded has come before this.
  const heard = page.evaluate(
    () => new Promise<void>(r => addEventListener('message', e => e.data === 'fence' && r()))
  );
  await page.evaluate(() => 0);
  await tab.evaluate(() => (opener as Window).postMessage('fence', '*'));
  await heard;
  const seen = await page.evaluate(async () => {
    const all = Reflect.get(window, '__seen') as number[];
    const until = (all[0] ?? performance.now()) + 6000;
    while (performance.now() < until) await new Promise(r => setTimeout(r, until - performance.now()));
    return all.filter(t => t <= until);
  });
  await tab.close();
  await page.close();
  return seen.map(t => t - opened);
}

test('the opened tab says hello only to an opener of its site, and less often once it answered', async () => {
  assert.ok(env && other && remote);
  const host = new URL(env.baseUrl).hostname;
  // Another site, without the agent: Chrome posts nothing there, and nor do we.
  const crossSite = `${env.baseUrl.replace(host, host === 'localhost' ? '127.0.0.1' : 'localhost')}/packages/devtools-anywhere/test-support/fixture.html`;
  assert.deepEqual(await hellosTo(crossSite, 'hello-cross'), []);
  // The same site with the agent, which answers: a hello every three seconds after that.
  const sameSite = `${other.url.replace('127.0.0.1', host)}/tests/e2e/pages/inspect/remote-page.html?local&hello-opener&remote=${encodeURIComponent(new URL(remote.url).origin + '/')}`;
  const seen = await hellosTo(sameSite, 'hello-same');
  assert.ok(seen.length >= 1 && seen.length <= 4, `hellos at ${seen.join(', ')}`);
});

test('hosts of several labels: shared within a registrable domain, not across a public suffix, logging nothing', async () => {
  assert.ok(remote);
  // Two servers (two origins per host), with names of several labels on this machine, secure contexts.
  const [a, b] = [await startServer(0), await startServer(0)];
  const port = (s: { url: string }) => new URL(s.url).port;
  const origins = ['a.example.com', 'b.example.com', 'a.github.io', 'b.github.io'].flatMap(h => [
    `http://${h}:${port(a)}`,
    `http://${h}:${port(b)}`,
  ]);
  const dotted = await launch([
    '--host-resolver-rules=MAP *.example.com 127.0.0.1, MAP *.github.io 127.0.0.1',
    `--unsafely-treat-insecure-origin-as-secure=${origins.join(',')}`,
  ]);
  try {
    const at = new URL(remote.url).origin;
    /**
     * The opened tab's time zone, the cookies the opener wrote through the page's cookie setter other
     * than our probe's, and the warnings Chrome logged in the opener.
     */
    const openedFrom = async (ours: boolean, opener: string, target: string, tag: string, shares: boolean) => {
      const page = await dotted.browser.newPage();
      await page.evaluateOnNewDocument(() => {
        const writes: string[] = [];
        Reflect.set(window, '__cookieWrites', writes);
        const own = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
        Object.defineProperty(Document.prototype, 'cookie', {
          ...own,
          set(value: string) {
            writes.push(value);
            own?.set?.call(this, value);
          },
        });
      });
      const path = (t: string) =>
        ours
          ? `/tests/e2e/pages/inspect/remote-page.html?local&${t}&remote=${encodeURIComponent(at + '/')}`
          : `/tests/e2e/pages/probe/first-script.html?${t}`;
      const logged: string[] = [];
      const watch = await page.createCDPSession();
      watch.on(
        'Log.entryAdded',
        e => e.entry.level !== 'verbose' && !e.entry.url?.includes('favicon') && logged.push(e.entry.text)
      );
      await watch.send('Log.enable');
      await page.goto(opener + path(tag));
      let send: (method: string, params: object) => Promise<unknown>;
      if (ours) {
        const listed = await waitFor(async () => {
          const list: { url: string; webSocketDebuggerUrl: string }[] = await (await fetch(`${at}/json/list`)).json();
          return list.find(t => t.url.includes(tag));
        });
        const client = await Client.connect(listed.webSocketDebuggerUrl);
        await waitFor(
          async () => !JSON.stringify(await client.call('Runtime.evaluate', { expression: '1' })).includes('"error"')
        );
        send = (method, params) => client.call(method, params);
      } else {
        const session = await page.createCDPSession();
        send = (method, params) => session.send(method as 'Network.enable', params);
      }
      await send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
      const created = new Promise<Page | null>(resolve => dotted.browser.once('targetcreated', t => resolve(t.page())));
      await page.evaluate(url => void window.open(url), target + path(tag + '-opened'));
      const tab = await created;
      assert.ok(tab);
      await tab.waitForFunction(() => document.readyState === 'complete');
      await waitFor(async () => (await zone(tab)) === 'Asia/Tokyo' || null, shares ? WAIT_LIMIT : 4000).catch(() => {});
      // The opener's, which tells the site of each message heard (the tab's first document cannot be hooked from here).
      const writes = await page.evaluate(() => Reflect.get(window, '__cookieWrites') as string[]);
      // Ours tells the site with a cookie of its own, set and removed through the page's setter (docs/limitations.md).
      // and leaves none behind, in either page (Chrome has none).
      const left = async (p: Page) =>
        (await p.evaluate(() => document.cookie)).split('; ').filter(c => c.startsWith('__devtools_anywhere_site_'));
      const out = [
        await zone(tab),
        writes.filter(w => !w.startsWith('__devtools_anywhere_site_')),
        logged,
        await left(page),
        await left(tab),
      ];
      await watch.detach();
      await tab.close();
      await page.close();
      return out;
    };
    /** The opener, the tab opened, and whether that has the opener's time zone. */
    const cases: [string, string, boolean][] = [
      [`http://a.example.com:${port(a)}`, `http://b.example.com:${port(b)}`, true],
      [`http://a.github.io:${port(a)}`, `http://b.github.io:${port(b)}`, false],
    ];
    const chrome: unknown[] = [];
    for (const [i, [opener, target, shares]] of cases.entries()) {
      chrome.push(await openedFrom(false, opener, target, `dotted-chrome-${i}`, shares));
      assert.deepEqual(
        await openedFrom(true, opener, target, `dotted-ours-${i}`, shares),
        chrome[i],
        `${opener} → ${target}`
      );
    }
    // Chrome: example.com is a registrable domain, github.io a public suffix.
    assert.equal((chrome[0] as string[])[0], 'Asia/Tokyo');
    assert.notEqual((chrome[1] as string[])[0], 'Asia/Tokyo');
    for (const c of chrome) assert.deepEqual((c as unknown[]).slice(3), [[], []]);
  } finally {
    await dotted.close();
    a.close();
    b.close();
  }
});
