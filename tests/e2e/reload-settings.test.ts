// The settings Chrome keeps across a page reload besides the device metrics override (those
// tests are remote-emulation and shell-emulation): blocked URLs, extra HTTP headers, the cache
// disabled, offline, the user agent override (Network's and Emulation's are one) and the emulated
// media, the vision deficiency, the safe area insets, the time zone, the locale, cookies disabled,
// touch emulation and the geolocation override. Chrome, measured: each still applies to
// the reloaded document (to its own request too, which the page cannot do: not checked here), the
// latest set holds, and once the session turns it off (an empty list or headers, false, an empty
// user agent, no vision deficiency, no insets, an empty time zone, no locale, cookies enabled, touch
// off, the geolocation cleared) the next document does not have it. Offline, Chrome's reload fails, and its error page is offline too. The first test checks
// this in Chrome; the next ones, the relay re-sending them to the new page instance through the
// remote server and in shell mode, before the client's next command is answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import type { Frame, Page } from 'puppeteer-core';
import { startRemoteServer, type RemoteServer } from '@devtools-anywhere/remote-server';
import { frontendRequest, launch, setUpAndTearDown } from '../support/browser.ts';
import type { Env } from '../support/browser.ts';

let env: Env | undefined;
let remote: RemoteServer | undefined;

setUpAndTearDown(
  async () => {
    env = await launch();
    await env.browser.defaultBrowserContext().overridePermissions(new URL(env.baseUrl).origin, ['geolocation']);
    remote = await startRemoteServer({ port: 0, host: '127.0.0.1', token: false });
  },
  async () => {
    await env?.close();
    await remote?.close();
  }
);

type Command = [string, object?];
/** The time zone of the machine, which Chrome's is without an override. */
const SYSTEM_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const conditions = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };

/** Rules failing /api/ requests as offline, or none. */
const rules = (offline: boolean): Command => [
  'Network.emulateNetworkConditionsByRule',
  { matchedNetworkConditions: offline ? [{ urlPattern: '*://*:*/api/*', offline: true, ...conditions }] : [] },
];

/** Each step: the commands sent, then what the reloaded document sees. */
const STEPS: { commands: Command[]; expected: Partial<Seen> }[] = [
  {
    commands: [
      ['Network.setBlockedURLs', { urls: ['*blockme*'] }],
      ['Network.setExtraHTTPHeaders', { headers: { 'x-reload-test': 'kept' } }],
      ['Network.setCacheDisabled', { cacheDisabled: true }],
      ['Network.setUserAgentOverride', { userAgent: 'NetworkUA/1' }],
      ['Emulation.setEmulatedMedia', { media: 'print' }],
      ['Emulation.setEmulatedVisionDeficiency', { type: 'achromatopsia' }],
      ['Emulation.setSafeAreaInsetsOverride', { insets: { top: 33 } }],
      ['Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' }],
      ['Emulation.setLocaleOverride', { locale: 'de-DE' }],
      ['Emulation.setDocumentCookieDisabled', { disabled: true }],
      ['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 3 }],
      ['Emulation.setGeolocationOverride', { latitude: 12, longitude: 34, accuracy: 1 }],
    ],
    expected: {
      timeZone: 'Asia/Tokyo',
      locale: 'de-DE',
      sameDate: true,
      cookieEnabled: false,
      touchPoints: 3,
      latitude: 12,
      gray: true,
      safeTop: '33px',
      blocked: true,
      header: 'kept',
      pragma: 'no-cache',
      ua: 'NetworkUA/1',
      sentUA: 'NetworkUA/1',
      online: true,
      print: true,
    },
  },
  {
    // One override with Network's: the latest holds.
    commands: [
      ['Emulation.setUserAgentOverride', { userAgent: 'EmulationUA/2' }],
      ['Emulation.setTimezoneOverride', { timezoneId: 'Europe/Berlin' }],
      ['Emulation.setGeolocationOverride', { latitude: 13, longitude: 34, accuracy: 1 }],
    ],
    expected: {
      blocked: true,
      header: 'kept',
      ua: 'EmulationUA/2',
      sentUA: 'EmulationUA/2',
      timeZone: 'Europe/Berlin',
      locale: 'de-DE',
      cookieEnabled: false,
      touchPoints: 3,
      latitude: 13,
    },
  },
  {
    commands: [
      ['Network.setBlockedURLs', { urls: [] }],
      ['Network.setExtraHTTPHeaders', { headers: {} }],
      ['Network.setCacheDisabled', { cacheDisabled: false }],
      ['Emulation.setUserAgentOverride', { userAgent: '' }],
      ['Emulation.setEmulatedMedia', { media: '' }],
      ['Emulation.setEmulatedVisionDeficiency', { type: 'none' }],
      ['Emulation.setSafeAreaInsetsOverride', { insets: {} }],
      ['Emulation.setTimezoneOverride', { timezoneId: '' }],
      ['Emulation.setLocaleOverride', {}],
      ['Emulation.setDocumentCookieDisabled', { disabled: false }],
      ['Emulation.setTouchEmulationEnabled', { enabled: false }],
      ['Emulation.clearGeolocationOverride'],
    ],
    expected: {
      gray: false,
      safeTop: '0px',
      blocked: false,
      header: null,
      pragma: null,
      print: false,
      online: true,
      timeZone: SYSTEM_ZONE,
      cookieEnabled: true,
      touchPoints: 0,
      latitude: null,
    },
  },
  {
    commands: [['Network.emulateNetworkConditions', { offline: true, ...conditions }]],
    expected: { online: false, failed: true },
  },
  {
    commands: [['Network.emulateNetworkConditions', { offline: false, ...conditions }]],
    expected: { online: true, failed: false, blocked: false },
  },
  // Which requests fail and what navigator.onLine says are two settings: setting one keeps the other.
  {
    commands: [rules(true), ['Network.overrideNetworkState', { offline: false, ...conditions }]],
    expected: { failed: true, otherFailed: false, online: true },
  },
  {
    commands: [['Network.emulateNetworkConditions', { offline: true, ...conditions }], rules(true)],
    expected: { failed: true, otherFailed: false, online: false },
  },
  {
    commands: [['Network.overrideNetworkState', { offline: false, ...conditions }]],
    expected: { failed: true, otherFailed: false, online: true },
  },
  {
    commands: [['Network.emulateNetworkConditions', { offline: true, ...conditions }], rules(false)],
    expected: { failed: false, otherFailed: false, online: false },
  },
  {
    commands: [['Network.overrideNetworkState', { offline: false, ...conditions }]],
    expected: { failed: false, otherFailed: false, online: true },
  },
];

interface Seen {
  /** Whether a request to /api/ failed. */
  failed: boolean;
  /** Whether a request elsewhere failed. */
  otherFailed: boolean;
  blocked: boolean;
  header: string | null;
  pragma: string | null;
  sentUA: string | null;
  ua: string;
  online: boolean;
  print: boolean;
  /** Whether a red square the page shows is painted gray (a vision deficiency). */
  gray: boolean;
  /** env(safe-area-inset-top), as a padding of that square. */
  safeTop: string;
  /** Intl's default time zone and locale. */
  timeZone: string;
  locale: string;
  cookieEnabled: boolean;
  touchPoints: number;
  /**
   * Whether Date.prototype.getHours is the one the page's first script saw: in ours, the early bundle's
   * wrapping, which the agent takes over rather than wrapping again.
   */
  sameDate: boolean;
  /** The latitude navigator.geolocation gives, or null for an error. */
  latitude: number | null;
}

/** The color of the pixel at (x, y) of `frame`, from a screenshot of its page. */
async function pixel(frame: Page | Frame, x: number, y: number): Promise<number[]> {
  const page = 'mainFrame' in frame ? frame : frame.page();
  const box = 'mainFrame' in frame ? null : await (await frame.frameElement())?.boundingBox();
  const png = Buffer.from(
    await page.screenshot({ clip: { x: (box?.x ?? 0) + x, y: (box?.y ?? 0) + y, width: 1, height: 1 } })
  );
  // One row: its filter byte, then the pixel (8-bit RGB or RGBA).
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return [...inflateSync(Buffer.concat(chunks)).subarray(1, 4)];
}

/** What the document in `frame` sees. */
async function seen(frame: Page | Frame): Promise<Seen> {
  await frame.evaluate(() => {
    const square = document.createElement('div');
    square.style.cssText =
      'position: fixed; left: 0; top: 0; width: 40px; height: 40px; background: red; z-index: 2147483646; padding-top: env(safe-area-inset-top)';
    square.id = 'reload-square';
    (document.body ?? document.documentElement).append(square);
  });
  // Painted, a vision deficiency's filter included: the next frame after the one being made.
  await frame.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const [r = 0, g = 0, b = 0] = await pixel(frame, 20, 20);
  const gray = Math.abs(r - g) < 20 && Math.abs(g - b) < 20;
  // Ours rewrites the style attribute of an element added since once it has seen it (a mutation
  // observer's callback, before that frame).
  const safeTop = await frame.evaluate(() => {
    const square = document.getElementById('reload-square');
    return square ? getComputedStyle(square).paddingTop : '';
  });
  return { ...(await fetched(frame)), gray, safeTop };
}

/** What the document in `frame` sees of its requests and of the browser. */
const fetched = (frame: Page | Frame): Promise<Omit<Seen, 'gray' | 'safeTop'>> =>
  frame.evaluate(async () => {
    const echo: { headers: Record<string, string> } | null = await fetch('/api/echo?headers&' + Math.random()).then(
      r => r.json(),
      () => null
    );
    const otherFailed = await fetch('/packages/devtools-anywhere/test-support/fixture.html?' + Math.random()).then(
      () => false,
      () => true
    );
    const blocked = await fetch('/api/echo?blockme').then(
      () => false,
      () => true
    );
    return {
      failed: echo === null,
      otherFailed,
      blocked,
      header: echo?.headers['x-reload-test'] ?? null,
      pragma: echo?.headers['pragma'] ?? null,
      sentUA: echo?.headers['user-agent'] ?? null,
      ua: navigator.userAgent,
      online: navigator.onLine,
      print: matchMedia('print').matches,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      cookieEnabled: navigator.cookieEnabled,
      touchPoints: navigator.maxTouchPoints,
      sameDate: Date.prototype.getHours === Reflect.get(window, '__firstGetHours'),
      latitude: await new Promise<number | null>(resolve =>
        navigator.geolocation.getCurrentPosition(
          p => resolve(p.coords.latitude),
          () => resolve(null),
          { timeout: 1000 }
        )
      ),
    };
  });

/** What the first script of the page sees too. */
const FIRST = ['timeZone', 'locale', 'cookieEnabled', 'touchPoints', 'latitude'] as const;

/** The fields of `actual` that `expected` names. */
const picked = (actual: Seen, expected: Partial<Seen>) =>
  Object.fromEntries(Object.keys(expected).map(key => [key, actual[key as keyof Seen]]));

/**
 * Runs the steps: `send` sends a command and waits for its answer, `reload` gives the reloaded
 * document's frame. Ours checks all but the User-Agent header its requests carry: a page's fetch()
 * cannot set it, with or without a reload (conditions.ts).
 */
async function runSteps(
  send: (command: Command) => Promise<unknown>,
  reload: () => Promise<Page | Frame>,
  ours = true
) {
  for (const [i, { commands, expected: all }] of STEPS.entries()) {
    for (const command of commands) await send(command);
    const frame = await reload();
    const expected = ours ? Object.fromEntries(Object.entries(all).filter(([key]) => key !== 'sentUA')) : all;
    assert.deepEqual(picked(await seen(frame), expected), expected, `step ${i + 1}`);
    // The page's first script saw them too (first-script.js), touch with its event handlers.
    const early: Record<string, unknown> = Object.fromEntries(
      FIRST.filter(key => key in all).map(key => [key, all[key]])
    );
    if ('touchPoints' in all) early['touchHandlers'] = (all.touchPoints ?? 0) > 0;
    if (!Object.keys(early).length) continue;
    const first = await waitFor(() =>
      frame.evaluate(() => {
        const f = (window as unknown as { __first?: Record<string, unknown> }).__first;
        return f && f['latitude'] !== undefined ? f : null;
      })
    );
    assert.deepEqual(
      Object.fromEntries(Object.keys(early).map(key => [key, first[key]])),
      early,
      `step ${i + 1}, first script`
    );
  }
}

test('Chrome: the settings survive a reload, the latest of each; turned off, they do not', async () => {
  assert.ok(env);
  const chrome = await env.browser.newPage();
  await chrome.goto(env.baseUrl + '/tests/e2e/pages/probe/first-script.html?reload-settings');
  const session = await chrome.createCDPSession();
  await session.send('Network.enable');
  await runSteps(
    ([method, params]) => session.send(method as 'Network.enable', params),
    async () => {
      // Offline, the reload fails: its error page is the document then.
      await chrome.reload().catch(() => {});
      return chrome;
    },
    false
  );
  await session.detach();
  await chrome.close();
});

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

async function waitFor<T>(get: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const value = await Promise.resolve()
      .then(get)
      .catch(() => null);
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 100));
  }
}

/** Waits for a new instance of the document in `frame` (its time origin not `before`) to be ready. */
const reloaded = (frame: Frame, before: number) =>
  frame.waitForFunction(
    before => performance.timeOrigin !== before && document.readyState === 'complete' && !!window.DevtoolsAnywhere,
    // Not animation frames: the opener of a tab it opened is in the background, where none come.
    { polling: 100 },
    before
  );

test("through the remote server, a new page instance gets the client's settings before its next command", async () => {
  assert.ok(env && remote);
  const at = new URL(remote.url).origin;
  const page = await env.browser.newPage();
  await page.goto(
    `${env.baseUrl}/tests/e2e/pages/inspect/remote-page.html?local&reload-settings&remote=${encodeURIComponent(at + '/')}`
  );
  const listed = await waitFor(async () => {
    const list: { url: string; webSocketDebuggerUrl: string }[] = await (await fetch(`${at}/json/list`)).json();
    return list.find(t => t.url.includes('reload-settings'));
  });
  const client = await Client.connect(listed.webSocketDebuggerUrl);
  await client.call('Network.enable');
  await runSteps(
    async ([method, params]) => {
      const answer = JSON.stringify(await client.call(method, params));
      assert.doesNotMatch(answer, /"error"/, `${method}: ${answer}`);
    },
    async () => {
      const before = await page.evaluate(() => performance.timeOrigin);
      await page.reload();
      await reloaded(page.mainFrame(), before);
      // Answered by the new instance once it has taken what was re-sent before it (until it says
      // hello, the relay fails commands as Chrome does between documents).
      await waitFor(
        async () => !JSON.stringify(await client.call('Runtime.evaluate', { expression: '1' })).includes('"error"')
      );
      return page;
    }
  );
  client.socket.close();
  await page.close();
});

/** What a tab the page opens with window.open() sees first: Chrome's (a CDP session) or ours (the remote server). */
async function openedTab(ours: boolean) {
  assert.ok(env && remote);
  const at = new URL(remote.url).origin;
  const page = await env.browser.newPage();
  const tag = ours ? 'opened-ours' : 'opened-chrome';
  await page.goto(
    ours
      ? `${env.baseUrl}/tests/e2e/pages/inspect/remote-page.html?local&reload-settings&${tag}&remote=${encodeURIComponent(at + '/')}`
      : `${env.baseUrl}/tests/e2e/pages/probe/first-script.html?reload-settings&${tag}`
  );
  let send: (method: string, params: object) => Promise<unknown>;
  let close = async () => {};
  let reloadOpener = async () => {
    await page.reload();
  };
  if (ours) {
    const listed = await waitFor(async () => {
      const list: { url: string; webSocketDebuggerUrl: string }[] = await (await fetch(`${at}/json/list`)).json();
      return list.find(t => t.url.includes(tag));
    });
    const client = await Client.connect(listed.webSocketDebuggerUrl);
    send = (method, params) => client.call(method, params);
    close = async () => client.socket.close();
    reloadOpener = async () => {
      const before = await page.evaluate(() => performance.timeOrigin);
      await page.reload();
      await reloaded(page.mainFrame(), before);
      await waitFor(
        async () => !JSON.stringify(await client.call('Runtime.evaluate', { expression: '1' })).includes('"error"')
      );
    };
  } else {
    const session = await page.createCDPSession();
    send = (method, params) => session.send(method as 'Network.enable', params);
    close = () => session.detach();
  }
  for (const [method, params] of [
    ['Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' }],
    ['Emulation.setLocaleOverride', { locale: 'de-DE' }],
    ['Emulation.setDocumentCookieDisabled', { disabled: true }],
    ['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 3 }],
    ['Emulation.setGeolocationOverride', { latitude: 12, longitude: 34, accuracy: 1 }],
  ] as const)
    await send(method, params);
  const created = new Promise<Page | null>(resolve => env?.browser.once('targetcreated', t => resolve(t.page())));
  await page.evaluate(() => void window.open(location.href));
  const popup = await created;
  assert.ok(popup);
  const first = await waitFor(() =>
    popup.evaluate(() => {
      const f = (window as unknown as { __first?: Record<string, unknown> }).__first;
      return f && f['latitude'] !== undefined ? f : null;
    })
  );
  // Then the opener's later changes, which Chrome gives the tab at once.
  const pageZone = () =>
    popup.evaluate(() => [
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      Intl.DateTimeFormat().resolvedOptions().locale,
    ]);
  /** The same in a dedicated worker of the tab, started once per document and kept running. */
  const workerZone = () =>
    popup.evaluate(
      () =>
        new Promise(resolve => {
          const w = window as unknown as { zoneWorker?: Worker };
          const source =
            'onmessage = () => postMessage([Intl.DateTimeFormat().resolvedOptions().timeZone, Intl.DateTimeFormat().resolvedOptions().locale])';
          w.zoneWorker ??= new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
          w.zoneWorker.onmessage = e => resolve(e.data);
          w.zoneWorker.postMessage(0);
        })
    );
  // Chrome gives the tab's workers the zone and locale it shares with the opener, live (measured on 159).
  const zone = async () => ({ page: await pageZone(), worker: await workerZone() });
  const startedWorker = await workerZone();
  const live: unknown[] = [];
  await send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Berlin' });
  await send('Emulation.setLocaleOverride', { locale: 'fr' });
  live.push(await zone());
  await send('Emulation.setTimezoneOverride', { timezoneId: '' });
  await send('Emulation.setLocaleOverride', {});
  live.push(await zone());
  await send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
  await popup.reload();
  live.push(await zone());
  await send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Berlin' });
  live.push(await zone());
  // The opener reloads: the tab follows the reloaded opener's settings.
  await reloadOpener();
  live.push(await zone());
  await send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Paris' });
  live.push(await zone());
  await send('Emulation.setTimezoneOverride', { timezoneId: '' });
  await popup.close();
  await close();
  await page.close();
  return { ...first, startedWorker, live } as Record<string, unknown>;
}

test("a tab the page opens gets the time zone and locale only, and follows the opener's changes, as in Chrome", async () => {
  const chrome = await openedTab(false);
  assert.equal(chrome['timeZone'], 'Asia/Tokyo');
  assert.deepEqual((chrome['live'] as unknown[])[0], {
    page: ['Europe/Berlin', 'fr'],
    worker: ['Europe/Berlin', 'fr'],
  });
  assert.deepEqual(chrome['startedWorker'], ['Asia/Tokyo', 'de-DE']);
  assert.equal(chrome['cookieEnabled'], true);
  assert.deepEqual(await openedTab(true), chrome);
});

test("in shell mode, a new page instance gets the frontend's settings before its next command", async () => {
  assert.ok(env);
  const shell = await env.browser.newPage();
  await shell.goto(env.baseUrl + '/tests/e2e/pages/shell/shell-page.html?reload-settings');
  await frontendRequest(shell, { type: 'keep-open', keep: true });
  const pageFrame = () =>
    waitFor(() =>
      shell.frames().find(f => f.parentFrame() === shell.mainFrame() && f.url().includes('reload-settings'))
    );
  const frontend = () =>
    waitFor(() => shell.frames().find(f => f.parentFrame() === shell.mainFrame() && f.url().includes('fake-frontend')));
  await (await pageFrame()).waitForFunction(() => !!window.DevtoolsAnywhere);
  let id = 100;
  /** Sends a command from the fake frontend, and gives its answer. */
  const ask = async ([method, params]: Command) => {
    const sent = ++id;
    const devtools = await frontend();
    await devtools.evaluate(json => parent.postMessage(json, '*'), JSON.stringify({ id: sent, method, params }));
    const answer = await waitFor(() =>
      devtools.evaluate(
        sent =>
          (window as unknown as { received: { id?: number }[] }).received.find(m => m.id === sent) &&
          JSON.stringify((window as unknown as { received: { id?: number }[] }).received.find(m => m.id === sent)),
        sent
      )
    );
    return answer;
  };
  const send = async (command: Command) => {
    const answer = await ask(command);
    assert.doesNotMatch(answer, /"error"/, `${command[0]}: ${answer}`);
  };
  await runSteps(send, async () => {
    const frame = await pageFrame();
    const before = await frame.evaluate(() => {
      const time = performance.timeOrigin;
      location.reload();
      return time;
    });
    const next = await waitFor(async () => {
      const f = await pageFrame();
      const time = await f.evaluate(() => performance.timeOrigin).catch(() => before);
      return time !== before ? f : undefined;
    });
    await reloaded(next, before);
    // As through the remote server.
    await waitFor(async () => !(await ask(['Runtime.evaluate', { expression: '1' }])).includes('"error"'));
    return next;
  });
  await shell.close();
});
