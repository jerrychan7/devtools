import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CDP_BUNDLE, launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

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

/** One side's violation messages, the time in them rounded to tens of ms. */
async function violations(side: Side, count: number) {
  for (const start = Date.now(); Date.now() - start < 5000; await new Promise(r => setTimeout(r, 20))) {
    const entries = (await side.events('Log.entryAdded')).map(e => e.entry).filter(e => e.source === 'violation');
    if (entries.length >= count) {
      return entries
        .map(e => ({
          level: e.level,
          url: e.url,
          lineNumber: e.lineNumber,
          stackTrace: e.stackTrace,
          text: e.text.replace(/\d+ms$/, ms => `${Math.round(parseInt(ms) / 10) * 10}ms`),
        }))
        .sort((a, b) => a.text.localeCompare(b.text));
    }
  }
  throw new Error(`timed out waiting for ${count} violations: ${JSON.stringify(await side.events('Log.entryAdded'))}`);
}

describe('Log.startViolationsReport', () => {
  let t: TestPage;
  before(async () => {
    assert.ok(env);
    t = await openPage(env, ['Log.entryAdded']);
    for (const side of [t.chrome, t.ours]) {
      await side.send('Log.enable');
      await side.send('Log.startViolationsReport', { config: [...CONFIG] });
    }
  });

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
    assert.deepEqual(ours, chrome);
    assert.ok(chrome.every(e => typeof e.lineNumber === 'number'));
  });

  test("a script file's handlers are placed on their function's line", async () => {
    // The previous test's last timer (400ms) has run and been reported before the slate is cleared.
    await new Promise(r => setTimeout(r, 600));
    for (const side of [t.chrome, t.ours]) await side.clear();
    await t.page.evaluate(`new Promise(r => {
      const script = document.createElement('script');
      script.src = '/packages/devtools-anywhere/test-support/assets/violation-busy.js?cacheable';
      script.onload = r;
      document.body.append(script);
    })`);
    await t.page.click('body');
    const chrome = await violations(t.chrome, 2);
    const ours = await violations(t.ours, 2);
    assert.deepEqual(ours, chrome);
    assert.deepEqual(
      chrome.map(e => e.lineNumber),
      [10, 5]
    );
  });

  test('a script the HTTP cache did not keep has its URL but no line', async () => {
    for (const side of [t.chrome, t.ours]) await side.clear();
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
    assert.deepEqual(
      ours,
      chrome.map(e => ({ ...e, lineNumber: undefined }))
    );
    assert.ok(chrome.every(e => e.url && typeof e.lineNumber === 'number'));
  });

  test('stopping ends the reports', async () => {
    for (const side of [t.chrome, t.ours]) {
      await side.send('Log.stopViolationsReport');
      await side.clear();
    }
    await t.page.evaluate(
      `new Promise(r => setTimeout(() => { const s = Date.now(); while (Date.now() - s < 250); r(); }, 10))`
    );
    await new Promise(r => setTimeout(r, 300));
    assert.deepEqual(await t.ours.events('Log.entryAdded'), await t.chrome.events('Log.entryAdded'));
  });
});

describe('Log.startViolationsReport in a parsed inline script', () => {
  test('is placed in the document, at its load URL, after a history change', async () => {
    assert.ok(env);
    const page = await env.browser.newPage();
    try {
      await page.goto(env.baseUrl + '/packages/devtools-anywhere/test-support/violation-inline.html?cacheable#start');
      const cdp = await page.createCDPSession();
      const chromeEntries: { url?: string; lineNumber?: number; text: string }[] = [];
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
      const ours = async () =>
        (
          (await page.evaluate(() => window.__ours.map(e => e.params))) as {
            entry: { source: string; url?: string; lineNumber?: number; text: string };
          }[]
        )
          .map(p => p.entry)
          .filter(e => e.source === 'violation')
          .map(e => ({ url: e.url, lineNumber: e.lineNumber, text: e.text }));
      for (const start = Date.now(); Date.now() - start < 5000; await new Promise(r => setTimeout(r, 20))) {
        if (chromeEntries.length && (await ours()).length) break;
      }
      const round = (e: { url?: string; lineNumber?: number; text: string }) => ({
        ...e,
        text: e.text.replace(/\d+ms$/, ''),
      });
      assert.deepEqual((await ours()).map(round), chromeEntries.map(round));
      assert.equal(chromeEntries[0]?.lineNumber, 12);
    } finally {
      await page.close();
    }
  });
});
