import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';
import { CDP_BUNDLE, launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { PAGE_WAIT_LIMIT, WAIT_LIMIT, until } from '../../../../test-support/until.ts';

let env: Env | undefined;
setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

/** What the frontend asks for (SDK's LogModel). */
const CONFIG = [
  { name: 'longTask', threshold: 200 },
  { name: 'longLayout', threshold: 30 },
  { name: 'blockedEvent', threshold: 100 },
  { name: 'blockedParser', threshold: -1 },
  { name: 'handler', threshold: 150 },
  { name: 'recurringHandler', threshold: 50 },
  { name: 'discouragedAPIUse', threshold: -1 },
] as const;

/** One side's violation messages, the time in them apart. */
async function violations(side: Side, count: number) {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT; await new Promise(r => setTimeout(r, 20))) {
    const entries = (await side.events('Log.entryAdded')).map(e => e.entry).filter(e => e.source === 'violation');
    if (entries.length >= count) {
      return entries
        .map(e => ({
          level: e.level,
          url: e.url,
          lineNumber: e.lineNumber,
          stackTrace: e.stackTrace,
          text: e.text.replace(/\d+ms$/, '<n>ms'),
          ms: Number(/(\d+)ms$/.exec(e.text)?.[1]),
        }))
        .sort((a, b) => a.text.localeCompare(b.text));
    }
  }
  throw new Error(`timed out waiting for ${count} violations: ${JSON.stringify(await side.events('Log.entryAdded'))}`);
}

type Violation = Awaited<ReturnType<typeof violations>>[number];

/** The `invoker` of the scripts the browser times, for each handler whose time is checked. */
const INVOKERS: Record<string, string> = {
  click: 'BODY.onclick',
  setTimeout: 'TimerHandler:setTimeout',
  requestAnimationFrame: 'FrameRequestCallback',
};

/**
 * The same messages, the time in ours the one the browser's long animation frames give the handler.
 * It holds Chrome's, but is no measure of the machine alone: Chrome makes up its own message within
 * it, which takes from some ms to tens on a slow machine.
 */
async function assertSame(page: Page, ours: Violation[], chrome: Violation[]) {
  const untimed = (all: Violation[]) => all.map(e => ({ ...e, ms: undefined }));
  assert.deepEqual(untimed(ours), untimed(chrome));
  const timed = await page.evaluate(
    () =>
      new Promise<{ invoker: string; ms: number }[]>(resolve =>
        new PerformanceObserver((list, observer) => {
          observer.disconnect();
          const scripts = list.getEntries().flatMap(e => Reflect.get(e, 'scripts'));
          resolve(scripts.map(({ invoker, duration }) => ({ invoker, ms: Math.round(duration) })));
        }).observe({ type: 'long-animation-frame', buffered: true })
      )
  );
  ours.forEach(({ text, ms }, i) => {
    const invoker = INVOKERS[/^'(\w+)'/.exec(text)?.[1] ?? ''];
    const what = `${text}: ours ${ms}, Chrome's ${chrome[i]?.ms}, the browser's ${JSON.stringify(timed)}`;
    assert.ok(
      timed.some(e => e.invoker === invoker && e.ms === ms),
      what
    );
    // Rounded by each side in its way.
    assert.ok((chrome[i]?.ms ?? NaN) <= ms + 1, what);
  });
}

describe('Log.startViolationsReport', () => {
  // Each case on a page of its own: a handler a case leaves running cannot report into the next.
  let t: TestPage;
  beforeEach(async () => {
    assert.ok(env);
    t = await openPage(env, ['Log.entryAdded']);
    for (const side of [t.chrome, t.ours]) {
      await side.send('Log.enable');
      await side.send('Log.startViolationsReport', { config: [...CONFIG] });
    }
  });
  afterEach(() => t.page.close());

  test('slow handlers are reported as in Chrome', async () => {
    // From a script of the page: long animation frames attribute no time to puppeteer's.
    await t.page.evaluate(`(() => {
      const script = document.createElement('script');
      script.textContent = \`
        const busy = ms => { const s = Date.now(); while (Date.now() - s < ms); };
        setTimeout(() => busy(250), 10);
        requestAnimationFrame(() => busy(120));
        setTimeout(() => busy(60), 400);
      \`;
      document.body.append(script);
    })()`);
    // An added inline script has no URL: the line is in its own text.
    const chrome = await violations(t.chrome, 2);
    const ours = await violations(t.ours, 2);
    await assertSame(t.page, ours, chrome);
    assert.ok(chrome.every(e => typeof e.lineNumber === 'number'));
  });

  test("a script file's handlers are placed on their function's line", async () => {
    await t.page.evaluate(`new Promise(r => {
      const script = document.createElement('script');
      script.src = '/packages/devtools-anywhere/test-support/assets/violation-busy.js?cacheable';
      script.onload = r;
      document.body.append(script);
    })`);
    await t.page.click('body');
    const chrome = await violations(t.chrome, 2);
    const ours = await violations(t.ours, 2);
    await assertSame(t.page, ours, chrome);
    assert.deepEqual(
      chrome.map(e => e.lineNumber),
      [10, 5]
    );
  });

  test('a script the HTTP cache did not keep has its URL but no line', async () => {
    // Served with no-store: the agent does not ask the server again.
    await t.page.evaluate(`new Promise(r => {
      const script = document.createElement('script');
      script.src = '/packages/devtools-anywhere/test-support/assets/violation-busy.js';
      script.onload = r;
      document.body.append(script);
    })`);
    await t.page.click('body');
    const chrome = await violations(t.chrome, 2);
    const ours = await violations(t.ours, 2);
    await assertSame(
      t.page,
      ours,
      chrome.map(e => ({ ...e, lineNumber: undefined }))
    );
    assert.ok(chrome.every(e => e.url && typeof e.lineNumber === 'number'));
  });

  test('a page a Service Worker controls is not read again: URL, no line', async () => {
    assert.ok(env);
    const scope = env.baseUrl + '/packages/devtools-anywhere/test-support/';
    // The worker notes every fetch event; a cache-only fetch from the page would still be one.
    await t.page.evaluate(
      async (s, limit) => {
        await navigator.serviceWorker.register(s + 'sw-fetch-log.js', { scope: s });
        for (const start = Date.now(); !navigator.serviceWorker.controller; await new Promise(r => setTimeout(r, 50)))
          if (Date.now() - start > limit) throw new Error('timed out waiting for the worker to control the page');
      },
      scope,
      PAGE_WAIT_LIMIT
    );
    try {
      await t.page.evaluate(`new Promise(r => {
        const script = document.createElement('script');
        script.src = '/packages/devtools-anywhere/test-support/assets/violation-busy.js?cacheable';
        script.onload = r;
        document.body.append(script);
      })`);
      await t.page.click('body');
      const chrome = await violations(t.chrome, 2);
      const ours = await violations(t.ours, 2);
      await assertSame(
        t.page,
        ours,
        chrome.map(e => ({ ...e, lineNumber: undefined }))
      );
      const fetches = await t.page.evaluate(
        () =>
          new Promise<string[]>(resolve => {
            navigator.serviceWorker.addEventListener('message', e => resolve(e.data.fetches), { once: true });
            navigator.serviceWorker.controller?.postMessage('FETCHES');
          })
      );
      assert.ok(fetches.some(f => f.includes('violation-busy.js')));
      assert.deepEqual(
        fetches.filter(f => f.endsWith(' only-if-cached')),
        []
      );
    } finally {
      await t.page.evaluate(async s => (await navigator.serviceWorker.getRegistration(s))?.unregister(), scope);
    }
  });

  test('stopping ends the reports', async () => {
    // A second session on each side goes on reporting: once it has the slow handler, the stopped one,
    // which started before it, would have it too.
    const cdp = await t.page.createCDPSession();
    const goingOn: { chrome: string[]; ours: string[] } = { chrome: [], ours: [] };
    cdp.on('Log.entryAdded', ({ entry }) => goingOn.chrome.push(entry.text));
    await cdp.send('Log.enable');
    await cdp.send('Log.startViolationsReport', { config: [...CONFIG] });
    await t.page.evaluate(
      async config => {
        const session = window.DevtoolsAnywhere.createCdpSession();
        const texts: string[] = [];
        Reflect.set(window, '__goingOn', texts);
        session.onMessage(m => {
          const { method, params } = JSON.parse(m);
          if (method === 'Log.entryAdded') texts.push(params.entry.text);
        });
        await session.call('Log.enable');
        await session.call('Log.startViolationsReport', { config });
      },
      [...CONFIG]
    );
    for (const side of [t.chrome, t.ours]) {
      await side.send('Log.stopViolationsReport');
      await side.clear();
    }
    // From a script of the page: long animation frames attribute no time to puppeteer's.
    await t.page.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = 'setTimeout(() => { const s = Date.now(); while (Date.now() - s < 250); }, 10);';
      document.body.append(script);
    });
    await until(
      async () => {
        goingOn.ours = await t.page.evaluate(() => Reflect.get(window, '__goingOn'));
        return goingOn;
      },
      ({ chrome, ours }) => [chrome, ours].every(texts => texts.some(text => text.startsWith("'setTimeout'"))),
      'the sessions that go on to report the handler'
    );
    // Chrome's own: a round trip on the stopped session, after the other's event.
    await t.chrome.send('Log.enable');
    assert.deepEqual(await t.chrome.events('Log.entryAdded'), []);
    assert.deepEqual(await t.ours.events('Log.entryAdded'), []);
  });
});

describe('Log.startViolationsReport in a parsed inline script', () => {
  test('is placed in the document, at its load URL, after a history change', async () => {
    assert.ok(env);
    const page = await env.browser.newPage();
    try {
      await page.goto(env.baseUrl + '/packages/devtools-anywhere/test-support/violation-inline.html?cacheable#start');
      const cdp = await page.createCDPSession();
      const chromeEntries: { url?: string | undefined; lineNumber?: number | undefined; text: string }[] = [];
      cdp.on('Log.entryAdded', ({ entry }) => {
        if (entry.source === 'violation')
          chromeEntries.push({ url: entry.url, lineNumber: entry.lineNumber, text: entry.text });
      });
      await cdp.send('Log.enable');
      await cdp.send('Log.startViolationsReport', { config: [...CONFIG] });
      await page.addScriptTag({ path: CDP_BUNDLE });
      await page.evaluate(
        async config => {
          const session = window.DevtoolsAnywhere.createCdpSession();
          window.__ours = [];
          session.onMessage(m => {
            const msg: { method?: string; params: unknown } = JSON.parse(m);
            if (msg.method) window.__ours.push({ method: msg.method, params: msg.params });
          });
          await session.call('Log.startViolationsReport', { config });
        },
        [...CONFIG]
      );
      // The inline script keeps the document's load URL: the page's own URL changing does not move it.
      await page.evaluate(`history.pushState(null, '', '/elsewhere')`);
      await page.click('p');
      // Then a handler of a script added after it: once both sides have reported it, the click's
      // entry and anything else before it have come in too.
      await page.evaluate(`(() => {
        const script = document.createElement('script');
        script.textContent = 'setTimeout(function marker() { spinInline(200); }, 0);';
        document.body.append(script);
      })()`);
      const ours = async () =>
        (
          (await page.evaluate(() => window.__ours.map(e => e.params))) as {
            entry: { source: string; url?: string; lineNumber?: number; text: string };
          }[]
        )
          .map(p => p.entry)
          .filter(e => e.source === 'violation')
          .map(e => ({ url: e.url, lineNumber: e.lineNumber, text: e.text }));
      for (const start = Date.now(); Date.now() - start < WAIT_LIMIT; await new Promise(r => setTimeout(r, 20))) {
        const marked = (entries: { text: string }[]) => entries.some(e => e.text.startsWith("'setTimeout'"));
        if (marked(chromeEntries) && marked(await ours())) break;
      }
      const round = (e: { url?: string | undefined; lineNumber?: number | undefined; text: string }) => ({
        ...e,
        text: e.text.replace(/\d+ms$/, ''),
      });
      assert.deepEqual((await ours()).map(round), chromeEntries.map(round));
      assert.deepEqual(
        chromeEntries.map(e => e.lineNumber),
        [12, 0]
      );
    } finally {
      await page.close();
    }
  });
});
