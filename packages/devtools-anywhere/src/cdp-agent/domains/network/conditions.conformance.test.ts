import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { PAGE_WAIT_LIMIT, WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, ['Network.requestWillBeSent', 'Network.loadingFailed', 'Network.loadingFinished']);
    await t.chrome.send('Network.enable');
    await t.ours.send('Network.enable');
  },
  () => env?.close()
);

/** What the page sees of a fetch() and of an XHR, async and synchronous, to `/api/echo?<marker>`. */
const PAGE_REQUESTS = `(async marker => {
  const fetched = await fetch('/api/echo?' + marker + '-fetch').then(r => 'status ' + r.status, e => String(e));
  const xhr = await new Promise(resolve => {
    const x = new XMLHttpRequest();
    x.open('GET', '/api/echo?' + marker + '-xhr');
    x.onerror = () => resolve('error ' + x.readyState + ' ' + x.status);
    x.onload = () => resolve('load ' + x.status);
    x.send();
  });
  const x = new XMLHttpRequest();
  x.open('GET', '/api/echo?' + marker + '-sync', false);
  let sync;
  try {
    x.send();
    sync = 'status ' + x.status;
  } catch (e) {
    sync = e.name;
  }
  return { fetched, xhr, sync };
})`;

/**
 * Has one side alone set something up (the other side's would change the same requests), runs the
 * page's requests to `marker`, then undoes it; returns what the page saw and the side's events.
 */
async function on(
  side: Side,
  setUp: (side: Side) => Promise<unknown>,
  tearDown: (side: Side) => Promise<unknown>,
  marker: string
) {
  await side.clear();
  await setUp(side);
  const seen: unknown = await t.page.evaluate(`${PAGE_REQUESTS}(${JSON.stringify(marker)})`);
  await tearDown(side);
  // Our events are emitted as the requests settle: until the three have ended.
  const ended = async () => {
    const ids = [...(await side.events('Network.loadingFailed')), ...(await side.events('Network.loadingFinished'))];
    return ids.map(e => e.requestId);
  };
  let sent = (await side.events('Network.requestWillBeSent')).filter(e => e.request.url.includes(marker));
  for (const start = Date.now(); ;) {
    sent = (await side.events('Network.requestWillBeSent')).filter(e => e.request.url.includes(marker));
    const done = await ended();
    if (sent.length === 3 && sent.every(s => done.includes(s.requestId))) break;
    assert.ok(Date.now() - start < WAIT_LIMIT, `requests to ${marker} did not end`);
    await new Promise(r => setTimeout(r, 20));
  }
  const failed = await side.events('Network.loadingFailed');
  const failures = sent.map(s => {
    const f = failed.find(e => e.requestId === s.requestId);
    return (
      f && {
        type: f.type,
        errorText: f.errorText,
        canceled: f.canceled,
        blockedReason: f.blockedReason,
      }
    );
  });
  return { seen, failures, sent };
}

async function compare(
  setUp: (side: Side) => Promise<unknown>,
  tearDown: (side: Side) => Promise<unknown>,
  marker: string
) {
  const chrome = await on(t.chrome, setUp, tearDown, `${marker}-c`);
  const ours = await on(t.ours, setUp, tearDown, `${marker}-o`);
  assert.deepEqual(ours.seen, chrome.seen);
  assert.deepEqual(ours.failures, chrome.failures);
  return { chrome, ours };
}

/** A request header by name, whatever its case: fetch() gives them lowercased, Chrome as sent. */
const header = (headers: Record<string, unknown> | undefined, name: string) =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

/** The requestWillBeSent of the side's request to `marker`, once it came. */
async function sentTo(side: Side, marker: string) {
  const start = Date.now();
  for (;;) {
    const sent = (await side.events('Network.requestWillBeSent')).find(e => e.request.url.includes(marker));
    if (sent || Date.now() - start > WAIT_LIMIT) return sent;
    await new Promise(r => setTimeout(r, 20));
  }
}

const ONLINE = {
  offline: false,
  latency: 0,
  downloadThroughput: -1,
  uploadThroughput: -1,
};

describe('Network conditions', () => {
  test('setBlockedURLs with wildcards fails fetch() and XHR as blocked', async () => {
    const { chrome } = await compare(
      side => side.send('Network.setBlockedURLs', { urls: ['*blocked-w*'] }),
      side => side.send('Network.setBlockedURLs', { urls: [] }),
      'blocked-w'
    );
    assert.equal(chrome.failures[0]?.blockedReason, 'inspector');
  });

  test('setBlockedURLs with URL patterns: the first match decides', async () => {
    const urlPatterns: Protocol.Network.BlockPattern[] = [
      { urlPattern: '*://*:*/api/echo?blocked-p*-sync', block: false },
      { urlPattern: '*://*:*/api/echo?blocked-p*', block: true },
    ];
    const { chrome } = await compare(
      side => side.send('Network.setBlockedURLs', { urlPatterns }),
      side => side.send('Network.setBlockedURLs', { urlPatterns: [] }),
      'blocked-p'
    );
    assert.equal(chrome.failures[2], undefined);
  });

  test('offline fails requests and the page sees it', async () => {
    const offline = { ...ONLINE, offline: true };
    const state = (side: Side) => async () => {
      await t.page.evaluate(() => {
        const root = document.documentElement;
        // Listened to once, for both sides.
        if (root.dataset['events'] === undefined)
          for (const type of ['online', 'offline'])
            addEventListener(type, () => (root.dataset['events'] += type + ' '));
        root.dataset['events'] = '';
      });
      await side.send('Network.emulateNetworkConditions', offline);
      const during = await t.page.evaluate(() => navigator.onLine);
      await side.send('Network.emulateNetworkConditions', ONLINE);
      await t.page.waitForFunction(() => document.documentElement.dataset['events']?.endsWith('online '));
      return {
        during,
        after: await t.page.evaluate(() => navigator.onLine),
        events: await t.page.evaluate(() => document.documentElement.dataset['events']),
      };
    };
    assert.deepEqual(await state(t.ours)(), await state(t.chrome)());
    await compare(
      side => side.send('Network.emulateNetworkConditions', offline),
      side => side.send('Network.emulateNetworkConditions', ONLINE),
      'offline'
    );
    await compare(
      side =>
        side.send('Network.emulateNetworkConditionsByRule', {
          matchedNetworkConditions: [{ urlPattern: '', ...offline }],
        }),
      side =>
        side.send('Network.emulateNetworkConditionsByRule', {
          matchedNetworkConditions: [],
        }),
      'by-rule'
    );
  });

  test('overrideNetworkState offline only changes what the page is told', async () => {
    const state = async (side: Side) => {
      await side.send('Network.overrideNetworkState', { ...ONLINE, offline: true });
      const during = await t.page.evaluate(() => navigator.onLine);
      await side.send('Network.overrideNetworkState', ONLINE);
      return { during, after: await t.page.evaluate(() => navigator.onLine) };
    };
    assert.deepEqual(await state(t.ours), await state(t.chrome));
    const { chrome } = await compare(
      side => side.send('Network.overrideNetworkState', { ...ONLINE, offline: true }),
      side => side.send('Network.overrideNetworkState', ONLINE),
      'override-state'
    );
    assert.deepEqual(chrome.failures, [undefined, undefined, undefined]);
  });

  test('requests and navigator.onLine are set apart, by the commands that set each', async () => {
    const rule = (urlPattern: string, offline: boolean) => ({ ...ONLINE, urlPattern, offline });
    const run = async (side: Side) => {
      const byRule = (params: Protocol.Network.EmulateNetworkConditionsByRuleRequest) =>
        side.send('Network.emulateNetworkConditionsByRule', params);
      const emulate = (offline: boolean) => side.send('Network.emulateNetworkConditions', { ...ONLINE, offline });
      const override = (offline: boolean) => side.send('Network.overrideNetworkState', { ...ONLINE, offline });
      const cases: Record<string, () => Promise<unknown>> = {
        ruleWithoutPattern: () => byRule({ matchedNetworkConditions: [rule('', true)] }),
        ruleMatching: () => byRule({ matchedNetworkConditions: [rule('*://*:*/api/*', true)] }),
        topLevelNoMatch: () => byRule({ offline: true, matchedNetworkConditions: [rule('*://*:*/nomatch*', false)] }),
        topLevelMatch: () => byRule({ offline: true, matchedNetworkConditions: [rule('*://*:*/api/*', false)] }),
        topLevelNoRules: () => byRule({ offline: true, matchedNetworkConditions: [] }),
        // A top-level offline, given, replaces every rule's own, false as well as true.
        topLevelOnlineRuleOffline: () =>
          byRule({ offline: false, matchedNetworkConditions: [rule('*://*:*/api/*', true)] }),
        topLevelOfflineEmptyPattern: () => byRule({ offline: true, matchedNetworkConditions: [rule('', false)] }),
        topLevelOnlineRuleOnline: () =>
          byRule({ offline: false, matchedNetworkConditions: [rule('*://*:*/api/*', false)] }),
        rulesAfterOffline: async () => {
          await emulate(true);
          await byRule({ matchedNetworkConditions: [] });
        },
        onlineStateAfterOffline: async () => {
          await emulate(true);
          await override(false);
        },
        onlineAfterOfflineState: async () => {
          await override(true);
          await emulate(false);
        },
        onlineAfterRules: async () => {
          await byRule({ offline: true, matchedNetworkConditions: [rule('', false)] });
          await emulate(false);
        },
      };
      const seen: Record<string, unknown> = {};
      for (const [name, setUp] of Object.entries(cases)) {
        await setUp();
        seen[name] = await t.page.evaluate(async () => ({
          fetch: await fetch('/api/echo?slots').then(
            r => r.status,
            () => 'failed'
          ),
          onLine: navigator.onLine,
        }));
        await byRule({ matchedNetworkConditions: [] });
        await emulate(false);
        await override(false);
      }
      return seen;
    };
    assert.deepEqual(await run(t.ours), await run(t.chrome));
  });

  test('setExtraHTTPHeaders replaces the request headers of the page', async () => {
    const run = async (side: Side) => {
      await side.clear();
      await side.send('Network.setExtraHTTPHeaders', {
        headers: { 'X-Extra': 'devtools' },
      });
      await t.page.evaluate(() =>
        fetch('/api/echo?extra-headers', {
          headers: { 'X-Extra': 'page', 'X-Own': '1' },
        })
      );
      await side.send('Network.setExtraHTTPHeaders', { headers: {} });
      const headers = (await sentTo(side, 'extra-headers'))?.request.headers;
      return {
        extra: header(headers, 'x-extra'),
        own: header(headers, 'x-own'),
      };
    };
    assert.deepEqual(await run(t.ours), await run(t.chrome));
  });

  test('setCacheDisabled lets requests through', async () => {
    await compare(
      side => side.send('Network.setCacheDisabled', { cacheDisabled: true }),
      side => side.send('Network.setCacheDisabled', { cacheDisabled: false }),
      'no-cache'
    );
  });

  test('throttling is refused', async () => {
    await assert.rejects(
      t.ours.send('Network.emulateNetworkConditions', {
        ...ONLINE,
        latency: 100,
      }),
      /Not supported in the page: /
    );
  });
});

describe('User agent override', () => {
  const read = () =>
    t.page.evaluate(() => ({
      userAgent: navigator.userAgent,
      appVersion: navigator.appVersion,
      platform: navigator.platform,
      language: navigator.language,
      userAgentData: JSON.stringify(Reflect.get(navigator, 'userAgentData')),
    }));
  for (const domain of ['Network', 'Emulation'] as const)
    test(`${domain}.setUserAgentOverride changes what the page sees, and clearing it puts it back`, async () => {
      const original = await read();
      const run = async (side: Side) => {
        await side.send(`${domain}.setUserAgentOverride`, {
          userAgent: 'Test/2.5 (X)',
          platform: 'Plat',
          acceptLanguage: 'fr-CA,fr;q=0.9',
        });
        // Only right after an override: Chrome keeps navigator.languages until the next languagechange.
        const during = {
          ...(await read()),
          languages: await t.page.evaluate(() => [...navigator.languages]),
        };
        const brands = {
          brands: [{ brand: 'B', version: '1' }],
          fullVersionList: [],
          platform: 'P',
          platformVersion: '1',
          architecture: 'arm',
          model: '',
          mobile: true,
        };
        await side.send(`${domain}.setUserAgentOverride`, {
          userAgent: 'Test/3',
          userAgentMetadata: brands,
        });
        const meta = await read();
        await side.send(`${domain}.setUserAgentOverride`, { userAgent: '' });
        return { during, meta, after: await read() };
      };
      const ours = await run(t.ours);
      const chrome = await run(t.chrome);
      assert.deepEqual(ours, chrome);
      assert.deepEqual(chrome.after, original);
    });

  test('iframes created or navigated after the override get it too', async () => {
    // What a window's navigator shows, the high-entropy values included.
    const PAGE = `(async () => {
      const seen = async w => {
        const n = w.navigator;
        return {
          userAgent: n.userAgent,
          appVersion: n.appVersion,
          platform: n.platform,
          language: n.language,
          languages: [...n.languages],
          userAgentData: JSON.stringify(n.userAgentData),
          high: JSON.stringify(await n.userAgentData.getHighEntropyValues(['architecture', 'model'])),
        };
      };
      const loaded = f => new Promise(r => f.addEventListener('load', r, { once: true }));
      // Until the window has the override (both sides should give it), for as long as a wait may take.
      const overridden = async w => {
        for (const start = performance.now(); performance.now() - start < ${PAGE_WAIT_LIMIT}; )
          if (w.navigator.userAgent === 'Frame/1.0 (Y)') return;
          else await new Promise(r => setTimeout(r, 10));
      };
      const blank = document.createElement('iframe');
      document.body.append(blank);
      const sync = blank.contentWindow.navigator.userAgent;
      await overridden(blank.contentWindow);
      const created = await seen(blank.contentWindow);
      const page = document.createElement('iframe');
      page.src = '/packages/devtools-anywhere/test-support/fixture.html?ua-frame';
      document.body.append(page);
      await loaded(page);
      const loadedPage = await seen(page.contentWindow);
      page.contentWindow.location.href = '/api/echo?ua-frame-next';
      await loaded(page);
      await overridden(page.contentWindow);
      const navigated = await seen(page.contentWindow);
      blank.remove();
      page.remove();
      return { sync, created, loadedPage, navigated };
    })()`;
    const run = async (side: Side) => {
      await side.send('Network.setUserAgentOverride', {
        userAgent: 'Frame/1.0 (Y)',
        platform: 'FramePlat',
        acceptLanguage: 'es-MX,es;q=0.8',
        userAgentMetadata: {
          brands: [{ brand: 'F', version: '2' }],
          fullVersionList: [],
          platform: 'FP',
          platformVersion: '3',
          architecture: 'x86',
          model: 'M',
          mobile: false,
        },
      });
      const seen = await t.page.evaluate(PAGE);
      await side.send('Network.setUserAgentOverride', { userAgent: '' });
      return seen as { sync: string };
    };
    const chrome = await run(t.chrome);
    const ours = await run(t.ours);
    assert.equal(chrome.sync, 'Frame/1.0 (Y)');
    assert.deepEqual(ours, chrome);
  });

  test('the user agent goes in the request headers', async () => {
    const run = async (side: Side) => {
      await side.clear();
      await side.send('Network.setUserAgentOverride', {
        userAgent: 'Test/4',
        acceptLanguage: 'de',
      });
      await t.page.evaluate(() => fetch('/api/echo?ua-header'));
      await side.send('Network.setUserAgentOverride', { userAgent: '' });
      const headers = (await sentTo(side, 'ua-header'))?.request.headers;
      return {
        ua: header(headers, 'user-agent'),
        lang: header(headers, 'accept-language'),
      };
    };
    assert.deepEqual(await run(t.ours), await run(t.chrome));
  });
});
