// The page's dedicated workers as targets of their own, ours against Chrome's: the same page
// (test-support/worker.html, whose worker is assets/worker-test.js), with the probe on our side only,
// driven as the frontend drives a worker target (auto-attached, then its own Runtime and Network).
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { CDPSession, Page } from 'puppeteer-core';
import { CDP_BUNDLE, launch, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env } from '../../../../test-support/conformance.ts';

type Json = Record<string, unknown>;
interface Event {
  method: string;
  params: Json;
  /** On the worker's session, not the page's. */
  worker: boolean;
}

/** One implementation, on its own page. */
interface WSide {
  page: Page;
  send(method: string, params?: object, onWorker?: boolean): Promise<Json>;
  events(method: string, onWorker?: boolean): Promise<Json[]>;
  clear(): Promise<void>;
  /** Runs a task of the worker's (assets/worker-test.js), from the page. */
  ask(name: string, arg?: unknown): Promise<unknown>;
}

/** The events of a worker's session both sides record. */
const WORKER_EVENTS = [
  'Debugger.scriptParsed',
  'Runtime.executionContextCreated',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
];

/** The name of the fixture's worker (test-support/worker.html). */
const WORKER_NAME = 'test';

let env: Env | undefined;
let chrome: WSide;
let ours: WSide;

const pageUrl = (env: Env, query = '') => `${env.baseUrl}/packages/devtools-anywhere/test-support/worker.html${query}`;
const ask = (page: Page) => (name: string, arg?: unknown) =>
  page.evaluate(
    (name, arg) => (window as unknown as { ask(t: unknown): Promise<unknown> }).ask([name, arg]),
    name,
    arg
  );

async function chromeSide(env: Env): Promise<WSide> {
  const page = await env.browser.newPage();
  await page.goto(pageUrl(env, '?chrome'));
  const root = await page.createCDPSession();
  const events: Event[] = [];
  let worker: CDPSession | undefined;
  for (const method of [
    'Target.attachedToTarget',
    'Target.detachedFromTarget',
    'Target.targetCreated',
    'Target.targetInfoChanged',
    'Target.targetDestroyed',
  ])
    root.on(method, (params: unknown) => events.push({ method, params: params as Json, worker: false }));
  root.on('Target.attachedToTarget', params => {
    const child = root.connection()?.session(String(params['sessionId']));
    if (!child) return;
    // The fixture's worker (its name is the target's title); others the tests start are run only.
    const main = params.targetInfo.title === WORKER_NAME;
    if (main) worker = child;
    // As the frontend does: a worker started while auto-attach waits for the debugger is paused till then.
    void child.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    if (main)
      for (const method of WORKER_EVENTS)
        child.on(method, (p: unknown) => events.push({ method, params: p as Json, worker: true }));
  });
  return {
    page,
    async send(method, params = {}, onWorker = false) {
      const session = onWorker ? worker : root;
      assert.ok(session, 'no worker session');
      return (await session.send(method as never, params as never)) as Json;
    },
    events: async (method, onWorker = false) =>
      events.filter(e => e.method === method && e.worker === onWorker).map(e => e.params),
    clear: async () => {
      events.length = 0;
    },
    ask: ask(page),
  };
}

async function oursSide(env: Env): Promise<WSide> {
  const page = await env.browser.newPage();
  await page.goto(pageUrl(env));
  await page.addScriptTag({ path: CDP_BUNDLE });
  await page.evaluate(() => {
    const w = window as unknown as Json & { __msgs: Json[] };
    const session = window.DevtoolsAnywhere.createCdpSession();
    w.__msgs = [];
    session.onMessage(m => {
      const message: Json = JSON.parse(m);
      w.__msgs.push(message);
      // As the frontend does: a worker started while auto-attach waits for the debugger is held till then.
      if (message['method'] === 'Target.attachedToTarget' && !message['sessionId'])
        void session.dispatch(
          JSON.stringify({
            id: `run-${String((message['params'] as Json)['sessionId'])}`,
            method: 'Runtime.runIfWaitingForDebugger',
            sessionId: (message['params'] as Json)['sessionId'],
          })
        );
    });
    w['__session'] = session;
  });
  let seq = 0;
  /** The fixture's worker's session id (its name is the target's title). */
  const workerSession = () =>
    page.evaluate(name => {
      const msgs = (window as unknown as { __msgs: Json[] }).__msgs;
      const attached = msgs.find(
        m =>
          m['method'] === 'Target.attachedToTarget' &&
          !m['sessionId'] &&
          ((m['params'] as Json)['targetInfo'] as Json)['title'] === name
      );
      return attached ? String((attached['params'] as Json)['sessionId']) : undefined;
    }, WORKER_NAME);
  const all = () => page.evaluate(() => (window as unknown as { __msgs: Json[] }).__msgs);
  return {
    page,
    async send(method, params = {}, onWorker = false) {
      const id = ++seq;
      const sessionId = onWorker ? await workerSession() : undefined;
      if (onWorker) assert.ok(sessionId, 'no worker session');
      const reply = await page.evaluate(
        async (message: Json) => {
          const w = window as unknown as { __msgs: Json[]; __session: { dispatch(m: string): Promise<void> } };
          await w.__session.dispatch(JSON.stringify(message));
          for (let i = 0; i < 200; i++) {
            const found = w.__msgs.find(m => m['id'] === message['id'] && m['sessionId'] === message['sessionId']);
            if (found) return found;
            await new Promise(r => setTimeout(r, 25));
          }
          return { error: { message: 'no reply' } };
        },
        { id, method, params, ...(sessionId && { sessionId }) }
      );
      const error = reply['error'] as Json | undefined;
      if (error) throw new Error(`Protocol error (${method}): ${String(error['message'])}`);
      return (reply['result'] ?? {}) as Json;
    },
    async events(method, onWorker = false) {
      const sessionId = await workerSession();
      return (await all())
        .filter(m => m['method'] === method && (onWorker ? m['sessionId'] === sessionId : !m['sessionId']))
        .map(m => m['params'] as Json);
    },
    clear: () =>
      page.evaluate(() => {
        (window as unknown as { __msgs: Json[] }).__msgs.length = 0;
      }),
    ask: ask(page),
  };
}

setUpAndTearDown(
  async () => {
    env = await launch();
    chrome = await chromeSide(env);
    ours = await oursSide(env);
  },
  () => env?.close()
);

const sides = () => [chrome, ours];

/** Polls until `get` gives something truthy, or fails after `timeout` ms. */
async function until<T>(get: () => Promise<T>, what: string, timeout = 5000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const value = await get();
    if (value) return value as NonNullable<T>;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

/** The same `run` on both sides; returns [chrome, ours]. */
async function both<T>(run: (side: WSide) => Promise<T>): Promise<[T, T]> {
  return [await run(chrome), await run(ours)];
}

/** How many loadingFailed events the worker's session has had: where {@link failuresOf} starts. */
const failureCount = async (side: WSide) => (await side.events('Network.loadingFailed', true)).length;

/**
 * The loadingFailed events of the worker's three requests (assets/worker-test.js, `requests`) made
 * after `from` failures, once all three came: each fails, as in Chrome, when offline or blocked.
 */
const failuresOf = (side: WSide, from: number) =>
  until(async () => {
    const failed = (await side.events('Network.loadingFailed', true)).slice(from);
    return failed.length >= 3 ? failed : undefined;
  }, 'the failures');

const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));

const header = (headers: unknown, name: string) =>
  Object.entries((headers ?? {}) as Json).find(([key]) => key.toLowerCase() === name)?.[1];

describe('dedicated workers', () => {
  before(async () => {
    for (const side of sides()) {
      await side.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await until(async () => (await side.events('Target.attachedToTarget')).length, 'the worker target');
    }
  });

  test('the worker is auto-attached as a target of type worker', async () => {
    const [a, b] = await both(async side => {
      const [event] = await side.events('Target.attachedToTarget');
      const info = event?.['targetInfo'] as Json;
      return {
        type: info['type'],
        url: info['url'],
        title: info['title'],
        attached: info['attached'],
        canAccessOpener: info['canAccessOpener'],
        parentIsFrame: info['parentId'] === info['parentFrameId'],
        waitingForDebugger: event?.['waitingForDebugger'],
      };
    });
    assert.deepEqual(b, a);
  });

  test('Runtime: its execution context, its console from the start, evaluate', async () => {
    const [a, b] = await both(async side => {
      await side.send('Runtime.enable', {}, true);
      const [created] = await until(async () => {
        const all = await side.events('Runtime.executionContextCreated', true);
        return all.length ? all : undefined;
      }, 'the context');
      const context = (created as Json)['context'] as Json;
      const calls = await until(async () => {
        const all = await side.events('Runtime.consoleAPICalled', true);
        return all.length ? all : undefined;
      }, 'the console');
      const first = calls[0] as Json;
      const args = (first['args'] as Json[]).map(({ type, value, description, preview }) => ({
        type,
        value,
        description,
        preview,
      }));
      const evaluate = async (expression: string) =>
        ((await side.send('Runtime.evaluate', { expression, returnByValue: true }, true))['result'] as Json)['value'];
      return {
        context: { id: context['id'], origin: context['origin'], name: context['name'] },
        console: { type: first['type'], args, executionContextId: first['executionContextId'] },
        sum: await evaluate('1 + 1'),
        href: await evaluate('location.href'),
        name: await evaluate('self.name'),
        awaited: (
          (
            await side.send(
              'Runtime.evaluate',
              { expression: 'await Promise.resolve(3)', replMode: true, awaitPromise: true },
              true
            )
          )['result'] as Json
        )['value'],
      };
    });
    assert.deepEqual(b, a);
  });

  test("Network: the worker's fetch() and XHR on its own session", async () => {
    const [a, b] = await both(async side => {
      await side.send('Network.enable', {}, true);
      const seen = await side.ask('requests', 'plain');
      const sent = await until(async () => {
        const all = (await side.events('Network.requestWillBeSent', true)).filter(e =>
          String((e['request'] as Json)['url']).includes('plain')
        );
        return all.length === 3 ? all : undefined;
      }, 'the requests');
      return {
        seen,
        sent: sent.map(e => ({
          url: (e['request'] as Json)['url'],
          method: (e['request'] as Json)['method'],
          type: e['type'],
          loaderId: e['loaderId'],
          documentURL: e['documentURL'],
          frameId: e['frameId'],
        })),
      };
    });
    assert.deepEqual(b, a);
  });

  test("setBlockedURLs on the worker's session blocks its requests", async () => {
    const [a, b] = await both(async side => {
      await side.send(
        'Network.setBlockedURLs',
        { urlPatterns: [{ urlPattern: '*://*:*/api/echo?blocked*', block: true }] },
        true
      );
      await side.send('Network.enable', {}, true);
      const from = await failureCount(side);
      const seen = await side.ask('requests', 'blocked');
      await side.send('Network.setBlockedURLs', { urlPatterns: [] }, true);
      const failed = (await failuresOf(side, from)).map(e => ({
        errorText: e['errorText'],
        blockedReason: e['blockedReason'],
      }));
      return { seen, failed };
    });
    assert.deepEqual(b, a);
  });

  test("offline, set as the frontend does, fails the worker's requests", async () => {
    const [a, b] = await both(async side => {
      // As the frontend does: on the page's session and on the worker's.
      const offline = (on: boolean) => ({
        offline: on,
        matchedNetworkConditions: on
          ? [{ urlPattern: '', offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }]
          : [],
      });
      await side.send('Network.enable', {}, true);
      const from = await failureCount(side);
      await side.send('Network.emulateNetworkConditionsByRule', offline(true));
      await side.send('Network.emulateNetworkConditionsByRule', offline(true), true);
      const seen = await side.ask('requests', 'offline');
      await side.send('Network.emulateNetworkConditionsByRule', offline(false));
      await side.send('Network.emulateNetworkConditionsByRule', offline(false), true);
      const failed = (await failuresOf(side, from)).map(e => e['errorText']);
      return { seen, failed };
    });
    assert.deepEqual(b, a);
  });

  test("setExtraHTTPHeaders on the worker's session", async () => {
    const [a, b] = await both(async side => {
      await side.send('Network.setExtraHTTPHeaders', { headers: { 'X-Extra': 'devtools' } }, true);
      await side.ask('requests', 'extra');
      await side.send('Network.setExtraHTTPHeaders', { headers: {} }, true);
      const sent = await until(async () => {
        const all = (await side.events('Network.requestWillBeSent', true)).filter(e =>
          String((e['request'] as Json)['url']).includes('extra')
        );
        return all.length === 3 ? all : undefined;
      }, 'the requests');
      return sent.map(e => header((e['request'] as Json)['headers'], 'x-extra'));
    });
    assert.deepEqual(b, a);
  });

  test("setCacheDisabled on the worker's session lets requests through", async () => {
    const [a, b] = await both(async side => {
      await side.send('Network.setCacheDisabled', { cacheDisabled: true }, true);
      const seen = await side.ask('requests', 'nocache');
      await side.send('Network.setCacheDisabled', { cacheDisabled: false }, true);
      return seen;
    });
    assert.deepEqual(b, a);
  });

  test("the user agent override: the worker's navigator and request headers", async () => {
    const [a, b] = await both(async side => {
      const before = await side.ask('navigator');
      await side.send(
        'Network.setUserAgentOverride',
        {
          userAgent: 'Test/1.0 (Worker)',
          acceptLanguage: 'fr-FR',
          platform: 'TestOS',
          userAgentMetadata: {
            brands: [{ brand: 'Test', version: '1' }],
            platform: 'TestOS',
            platformVersion: '1',
            architecture: 'x',
            model: '',
            mobile: true,
          },
        },
        true
      );
      const during = await side.ask('navigator');
      await side.ask('requests', 'ua');
      await side.send('Network.setUserAgentOverride', { userAgent: '' }, true);
      const after = await side.ask('navigator');
      const sent = (await side.events('Network.requestWillBeSent', true)).find(e =>
        String((e['request'] as Json)['url']).includes('ua-fetch')
      );
      return {
        changed: Object.fromEntries(
          Object.entries(during as Json).map(([key, value]) => [
            key,
            JSON.stringify(value) !== JSON.stringify((before as Json)[key]),
          ])
        ),
        during: {
          userAgent: (during as Json)['userAgent'],
          uaPlatform: (during as Json)['uaPlatform'],
          language: (during as Json)['language'],
          languages: (during as Json)['languages'],
        },
        after: { language: (after as Json)['language'], uaPlatform: (after as Json)['uaPlatform'] },
        restored: JSON.stringify(after) === JSON.stringify(before),
        header: header((sent?.['request'] as Json | undefined)?.['headers'], 'user-agent'),
      };
    });
    assert.deepEqual(b, a);
  });

  test("the worker's console counters, timers and asserts, as Chrome reports them", async () => {
    const [a, b] = await both(async side => {
      await side.send('Runtime.enable', {}, true);
      const from = (await side.events('Runtime.consoleAPICalled', true)).length;
      await side.ask('consoles');
      const calls = await until(async () => {
        const all = (await side.events('Runtime.consoleAPICalled', true)).slice(from);
        const last = all.at(-1);
        return ((last?.['args'] as Json[] | undefined)?.[0]?.['value'] === 'end of consoles' && all) || undefined;
      }, 'the console calls');
      return calls.map(call => ({
        type: call['type'],
        args: (call['args'] as Json[]).map(arg => arg['value'] ?? arg['type']),
        // Where it was called: the worker's script, at the call's line.
        at: (() => {
          const [frame] = ((call['stackTrace'] as Json | undefined)?.['callFrames'] ?? []) as Json[];
          return frame && `${String(frame['url']).replace(/.*\//, '')}:${String(frame['lineNumber'])}`;
        })(),
      }));
    });
    // Timers' elapsed times differ.
    const clean = (calls: typeof a) =>
      calls.map(call => ({ ...call, args: call.args.map(arg => String(arg).replace(/[\d.]+ ms$/, 'N ms')) }));
    assert.deepEqual(clean(b), clean(a));
  });

  test("Debugger: the worker's scripts, and their sources", async () => {
    const [a, b] = await both(async side => {
      await side.ask('importLib');
      await side.send('Debugger.enable', {}, true);
      const scripts = await until(async () => {
        const all = (await side.events('Debugger.scriptParsed', true)).filter(e => e['url']);
        return all.length >= 2 ? all : undefined;
      }, 'the scripts');
      const sources = await Promise.all(
        scripts.map(async script => {
          const { scriptSource } = await side.send('Debugger.getScriptSource', { scriptId: script['scriptId'] }, true);
          return {
            url: String(script['url']).replace(/.*\//, ''),
            isModule: script['isModule'],
            executionContextId: script['executionContextId'],
            source: String(scriptSource).length,
          };
        })
      );
      return sources.sort((x, y) => x.url.localeCompare(y.url));
    });
    assert.deepEqual(b, a);
  });

  test("the page's own session: what of its conditions its workers get", async () => {
    const [a, b] = await both(async side => {
      const offline = { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
      await side.send('Network.enable');
      await side.send('Network.emulateNetworkConditions', offline);
      const whenOffline = await side.ask('requests', 'pageoffline');
      await side.send('Network.emulateNetworkConditions', { ...offline, offline: false });
      await side.send('Network.setBlockedURLs', { urlPatterns: [{ urlPattern: '*://*:*/api/echo?*', block: true }] });
      const whenBlocked = await side.ask('requests', 'pageblocked');
      await side.send('Network.setBlockedURLs', { urlPatterns: [] });
      await side.send('Network.setUserAgentOverride', {
        userAgent: 'PageUA/1.0 (X)',
        acceptLanguage: 'fr-FR',
        platform: 'P',
        userAgentMetadata: {
          brands: [{ brand: 'B', version: '1' }],
          platform: 'MP',
          platformVersion: '1',
          architecture: 'a',
          model: '',
          mobile: true,
        },
      });
      const existing = await side.ask('navigator');
      // A worker started under the override.
      const started = await side.page.evaluate(
        () =>
          new Promise(resolve => {
            const worker = new Worker('assets/worker-test.js');
            const channel = new MessageChannel();
            channel.port1.onmessage = e => resolve(e.data);
            worker.postMessage(['navigator'], [channel.port2]);
          })
      );
      await side.send('Network.setUserAgentOverride', { userAgent: '' });
      return { whenOffline, whenBlocked, existing, started };
    });
    assert.deepEqual(b, a);
  });

  test("a same-origin iframe's worker: a target of the page's, of the iframe's frame", async () => {
    const [a, b] = await both(async side => {
      await side.page.evaluate(
        () =>
          new Promise<void>(resolve => {
            const frame = document.createElement('iframe');
            frame.src = 'worker-policy.html?chrome';
            frame.onload = () => resolve();
            document.body.append(frame);
          })
      );
      const answer = await side.page.evaluate(() => {
        const win = (document.querySelector('iframe') as HTMLIFrameElement).contentWindow as Window & typeof globalThis;
        const worker = new win.Worker('assets/worker-pong.js', { name: 'in iframe' });
        return new Promise(resolve => {
          worker.onmessage = e => resolve(e.data);
          worker.postMessage('ping');
        });
      });
      const event = await until(async () => {
        const all = await side.events('Target.attachedToTarget');
        return all.find(e => (e['targetInfo'] as Json)['title'] === 'in iframe');
      }, "the iframe's worker");
      const info = event['targetInfo'] as Json;
      const tree = (await side.send('Page.getFrameTree'))['frameTree'] as Json;
      const child = ((tree['childFrames'] as Json[]).at(-1)?.['frame'] as Json | undefined)?.['id'];
      const top = (tree['frame'] as Json)['id'];
      await side.page.evaluate(() => document.querySelector('iframe')?.remove());
      return {
        answer,
        type: info['type'],
        ofFrame: info['parentFrameId'] === child,
        ofPage: info['parentId'] === top,
      };
    });
    assert.deepEqual(b, a);
  });

  test("the page's time zone and locale: its workers', running and new", async () => {
    const [a, b] = await both(async side => {
      const fresh = () =>
        side.page.evaluate(
          () =>
            new Promise(resolve => {
              const worker = new Worker('assets/worker-test.js');
              const channel = new MessageChannel();
              channel.port1.onmessage = e => resolve(e.data);
              worker.postMessage(['timeLocale'], [channel.port2]);
            })
        );
      await side.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
      await side.send('Emulation.setLocaleOverride', { locale: 'de-DE' });
      const running = await side.ask('timeLocale');
      const started = await fresh();
      await side.send('Emulation.setTimezoneOverride', { timezoneId: '' });
      await side.send('Emulation.setLocaleOverride', {});
      const cleared = await side.ask('timeLocale');
      return { running, started, cleared };
    });
    assert.deepEqual(b, a);
  });

  test("the worker's script sees itself as without the agent", async () => {
    const [a, b] = await both(async side => ({
      where: await side.ask('where'),
      relative: await side.ask('relative'),
      worker: await side.page.evaluate(() => {
        const w = (window as unknown as { worker: Worker }).worker;
        return {
          instance: w instanceof Worker,
          constructor: w.constructor === Worker,
          name: Worker.name,
          length: Worker.length,
          prototype: Object.getPrototypeOf(w) === Worker.prototype,
        };
      }),
    }));
    assert.deepEqual(b, a);
  });

  test('a module worker, and a blob worker whose URL is revoked at once', async () => {
    const [a, b] = await both(side =>
      side.page.evaluate(async () => {
        const { ask } = window as unknown as { ask(t: unknown, w: Worker): Promise<unknown> };
        const source = `self.onmessage = e => e.ports[0].postMessage([self.location.href.slice(0, 5), typeof importScripts, e.data[1]]);`;
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const blob = new Worker(url);
        URL.revokeObjectURL(url);
        const module = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })), {
          type: 'module',
        });
        // Posted before the module ran: it still gets it.
        const early = ask(['', 'early'], module);
        return { blob: await ask(['', 'x'], blob), module: await early };
      })
    );
    assert.deepEqual(b, a);
  });

  test('discovery and getTargets list the workers; one terminated is detached, then destroyed', async () => {
    const [a, b] = await both(async side => {
      await side.clear();
      await side.send('Target.setDiscoverTargets', { discover: true });
      // The page's own workers: Chrome lists every target of the browser, the other side's page's too.
      const [main] = await side.events('Target.attachedToTarget');
      const pageId = ((main?.['targetInfo'] ?? {}) as Json)['parentId'];
      const isWorker = (info: unknown) => (info as Json)['type'] === 'worker' && (info as Json)['parentId'] === pageId;
      const shape = (info: unknown) => {
        const { type, title, url, attached } = info as Json;
        // A blob's URL differs between the pages.
        const last = (text: unknown) =>
          String(text)
            .replace(/.*\//, '')
            .replace(/^[0-9a-f-]{36}$/, 'blob');
        return { type, title: last(title), url: last(url), attached };
      };
      const listed = ((await side.send('Target.getTargets'))['targetInfos'] as Json[])
        .filter(isWorker)
        .map(shape)
        .sort(byJson);
      const announced = (await side.events('Target.targetCreated'))
        .map(e => e['targetInfo'])
        .filter(isWorker)
        .map(shape)
        .sort(byJson);
      await side.clear();
      await side.page.evaluate(() => {
        (window as unknown as { other: Worker }).other = new Worker('assets/worker-test.js');
      });
      const created = await until(async () => {
        const [event] = await side.events('Target.attachedToTarget');
        return event;
      }, 'the new worker');
      const targetId = (created['targetInfo'] as Json)['targetId'];
      await side.page.evaluate(() => (window as unknown as { other: Worker }).other.terminate());
      await until(async () => (await side.events('Target.targetDestroyed')).length, 'the destroyed worker');
      // Its events on the page's session, in order.
      const lines: string[] = [];
      for (const method of [
        'Target.targetCreated',
        'Target.targetInfoChanged',
        'Target.attachedToTarget',
        'Target.detachedFromTarget',
        'Target.targetDestroyed',
      ])
        for (const e of await side.events(method)) {
          const info = e['targetInfo'] as Json | undefined;
          if ((info?.['targetId'] ?? e['targetId']) !== targetId) continue;
          lines.push(`${method} ${info ? JSON.stringify(shape(info)) : ''}`);
        }
      await side.send('Target.setDiscoverTargets', { discover: false });
      return { listed, announced, lines };
    });
    assert.deepEqual(b, a);
  });

  test('a worker that closes itself is detached', async () => {
    const [a, b] = await both(async side => {
      await side.clear();
      await side.ask('close');
      const detached = await until(async () => (await side.events('Target.detachedFromTarget')).length, 'the detach');
      return detached;
    });
    assert.deepEqual(b, a);
  });
});

test('a worker started while a client waits for it is held till told to run', async () => {
  assert.ok(env);
  const results: unknown[] = [];
  for (const ours of [false, true]) {
    const page = await env.browser.newPage();
    await page.goto(pageUrl(env, ours ? '' : '?chrome'));
    let send: (method: string, params?: object, sessionId?: string) => Promise<unknown>;
    let attached: () => Promise<Json | undefined>;
    if (ours) {
      await page.addScriptTag({ path: CDP_BUNDLE });
      await page.evaluate(() => {
        const w = window as unknown as Json & { __msgs: Json[] };
        const session = window.DevtoolsAnywhere.createCdpSession();
        w.__msgs = [];
        session.onMessage(m => w.__msgs.push(JSON.parse(m)));
        w['__session'] = session;
      });
      let seq = 0;
      send = (method, params = {}, sessionId) =>
        page.evaluate(
          message =>
            (window as unknown as { __session: { dispatch(m: string): Promise<void> } }).__session.dispatch(
              JSON.stringify(message)
            ),
          { id: ++seq, method, params, ...(sessionId && { sessionId }) }
        );
      attached = () =>
        page
          .evaluate(() =>
            (window as unknown as { __msgs: Json[] }).__msgs.find(
              m =>
                m['method'] === 'Target.attachedToTarget' &&
                ((m['params'] as Json)['targetInfo'] as Json)['title'] !== 'test'
            )
          )
          .then(m => m?.['params'] as Json | undefined);
    } else {
      const root = await page.createCDPSession();
      let event: Json | undefined;
      root.on('Target.attachedToTarget', params => {
        // The new worker, not the fixture's own (named).
        if (params.targetInfo.title !== WORKER_NAME) event = params as unknown as Json;
      });
      send = (method, params = {}, sessionId) =>
        (sessionId ? root.connection()?.session(sessionId) : root)?.send(method as never, params as never) ??
        Promise.resolve();
      attached = async () => event;
    }
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    // A worker that answers each message, started now; each answer says whether it came before the
    // worker was told to run.
    await page.evaluate(() => {
      const w = window as unknown as { got: string[]; told: boolean };
      const held = new Worker('assets/worker-pong.js');
      w.got = [];
      w.told = false;
      held.onmessage = e => w.got.push(`${String(e.data)}${w.told ? '' : ' before run'}`);
      held.postMessage('ping');
    });
    const event = await until(attached, 'the held worker');
    const before = await page.evaluate(() => {
      const w = window as unknown as { got: string[]; told: boolean };
      w.told = true;
      return [...w.got];
    });
    await send('Runtime.runIfWaitingForDebugger', {}, String(event['sessionId']));
    const after: string[] = await until(
      () =>
        page.evaluate(() =>
          (window as unknown as { got: string[] }).got.length
            ? [...(window as unknown as { got: string[] }).got]
            : undefined
        ),
      'the answer'
    );
    // The answer came after the worker was told to run, not before.
    assert.deepEqual(after, ['pong']);
    results.push({ waitingForDebugger: event['waitingForDebugger'], before, after });
    await page.close();
  }
  assert.deepEqual(results[1], results[0]);
});

/**
 * A client on `page` that auto-attaches its workers and enables Runtime on each as the frontend does;
 * returns what came on the workers' sessions.
 */
async function attachClient(page: Page, ours: boolean, waitForDebuggerOnStart: boolean): Promise<Json[]> {
  const received: Json[] = [];
  if (ours) {
    await page.addScriptTag({ path: CDP_BUNDLE });
    await page.exposeFunction('__received', (m: string) => received.push(JSON.parse(m) as Json));
    await page.evaluate(wait => {
      const session = window.DevtoolsAnywhere.createCdpSession();
      let id = 0;
      const send = (method: string, sessionId: string) =>
        void session.dispatch(JSON.stringify({ id: `c${++id}`, method, sessionId }));
      session.onMessage(m => {
        (window as unknown as { __received(m: string): void }).__received(m);
        const message = JSON.parse(m) as Json;
        if (message['method'] !== 'Target.attachedToTarget') return;
        const sessionId = String((message['params'] as Json)['sessionId']);
        for (const method of ['Runtime.enable', 'Debugger.enable', 'Runtime.runIfWaitingForDebugger'])
          send(method, sessionId);
      });
      void session.dispatch(
        JSON.stringify({
          id: 'auto',
          method: 'Target.setAutoAttach',
          params: { autoAttach: true, waitForDebuggerOnStart: wait, flatten: true },
        })
      );
    }, waitForDebuggerOnStart);
  } else {
    const root = await page.createCDPSession();
    root.on('Target.attachedToTarget', params => {
      received.push({ method: 'Target.attachedToTarget', params: params as unknown as Json });
      const child = root.connection()?.session(params.sessionId);
      if (!child) return;
      child.on('Runtime.exceptionThrown', (p: unknown) =>
        received.push({ method: 'Runtime.exceptionThrown', params: p as Json, sessionId: params.sessionId })
      );
      child.on('Debugger.scriptParsed', (p: unknown) =>
        received.push({ method: 'Debugger.scriptParsed', params: p as Json, sessionId: params.sessionId })
      );
      void child.send('Runtime.enable').catch(() => {});
      void child.send('Debugger.enable').catch(() => {});
      void child.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    });
    await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart, flatten: true });
  }
  return received;
}

test("a worker's uncaught errors on its session: a SyntaxError, a module that throws, before the client came or after", async () => {
  assert.ok(env);
  // Each with how many errors Chrome reports: a module that does not parse, none.
  const cases: [string, string, number][] = [
    [`URL.createObjectURL(new Blob(["onmessage = () => 0;\\nlet x = ;"], { type: 'text/javascript' }))`, '{}', 1],
    ["'assets/worker-throws.js'", '{}', 1],
    ["'assets/worker-throws.js'", "{ type: 'module' }", 1],
    [`URL.createObjectURL(new Blob(['let x = ;'], { type: 'text/javascript' }))`, "{ type: 'module' }", 0],
  ];
  // The page hears of the failure: its error event on the Worker.
  const start = (url: string, options: string) =>
    `window.failing = new Worker(${url}, ${options}); window.failing.addEventListener('error', () => (window.failed = true));`;
  const failed = (page: Page) =>
    until(() => page.evaluate(() => Reflect.get(window, 'failed') === true), 'the failure');
  for (const [url, options, count] of cases)
    for (const late of [false, true]) {
      const results = [];
      for (const ours of [false, true]) {
        const page = await env.browser.newPage();
        await page.goto(pageUrl(env, ours ? '' : '?chrome'));
        let received: Json[];
        if (late) {
          // The worker failed before the client came: Chrome reports its error all the same.
          await page.evaluate(start(url, options));
          await failed(page);
          received = await attachClient(page, ours, false);
        } else {
          received = await attachClient(page, ours, true);
          await page.evaluate(start(url, options));
        }
        const thrown = () => received.filter(m => m['method'] === 'Runtime.exceptionThrown');
        // As many as Chrome reports; none: once the page saw the failure.
        if (count) await until(async () => thrown().length >= count, 'the errors');
        else await failed(page);
        results.push(
          thrown().map(m => {
            const details = (m['params'] as Json)['exceptionDetails'] as Json;
            return {
              text: details['text'],
              line: details['lineNumber'],
              column: details['columnNumber'],
              url: String(details['url']).replace(/^blob:.*/, 'blob'),
              description: (details['exception'] as Json)['description'],
            };
          })
        );
        await page.close();
      }
      assert.equal(results[0]?.length, count, `Chrome, ${url} ${options} ${late ? 'late' : 'first'}`);
      assert.deepEqual(results[1], results[0], `${url} ${options} ${late ? 'late' : 'first'}`);
    }
});

test("Debugger: a module worker's imports, static and dynamic", async () => {
  assert.ok(env);
  const results = [];
  for (const ours of [false, true]) {
    const page = await env.browser.newPage();
    await page.goto(pageUrl(env, ours ? '' : '?chrome'));
    const received = await attachClient(page, ours, true);
    const answer = await page.evaluate(
      () =>
        new Promise(resolve => {
          const worker = new Worker('assets/worker-module.js', { type: 'module' });
          const channel = new MessageChannel();
          channel.port1.onmessage = e => resolve(e.data);
          worker.postMessage('import', [channel.port2]);
        })
    );
    const scripts = await until(async () => {
      const urls = received
        .filter(m => m['method'] === 'Debugger.scriptParsed')
        .map(m => (m['params'] as Json)['url'] as string)
        .filter(url => url.includes('worker-module'))
        .map(url => url.replace(/.*\//, ''))
        .sort();
      return urls.length >= 3 ? urls : undefined;
    }, 'the modules').catch(() => 'timed out');
    results.push({ answer, scripts });
    await page.close();
  }
  assert.deepEqual(results[1], results[0]);
});

test("an iframe with the probe of its own: its earliest worker, a target of the page's, of its frame", async () => {
  assert.ok(env);
  const results = [];
  for (const ours of [false, true]) {
    const page = await env.browser.newPage();
    await page.goto(pageUrl(env, ours ? '' : '?chrome'));
    const received = await attachClient(page, ours, false);
    // Chrome's side hung twice on CI, not reproduced here: a step that fails says which it was, and
    // what the client had been told by then.
    const at = <T>(step: string, run: Promise<T>) =>
      run.catch((e: unknown) => {
        const told = received.map(m => {
          const info = (m['params'] as Json | undefined)?.['targetInfo'] as Json | undefined;
          return info ? `${String(m['method'])} (${String(info['title'])})` : String(m['method']);
        });
        const side = ours ? 'ours' : "Chrome's";
        throw new Error(`${side} side, ${step}: ${String(e)}; told: ${told.join(', ') || 'nothing'}`, { cause: e });
      });
    await at(
      "the iframe's load",
      page.evaluate(
        query =>
          new Promise<void>(resolve => {
            const frame = document.createElement('iframe');
            frame.src = `worker-frame.html${query}`;
            frame.onload = () => resolve();
            document.body.append(frame);
          }),
        ours ? '' : '?chrome'
      )
    );
    const answer = await at(
      "its worker's answer",
      page.evaluate(
        () =>
          ((document.querySelector('iframe') as HTMLIFrameElement).contentWindow as unknown as { answer: unknown })
            .answer
      )
    );
    const event = await until(
      async () =>
        received.find(
          m =>
            m['method'] === 'Target.attachedToTarget' &&
            ((m['params'] as Json)['targetInfo'] as Json)['title'] === 'early in iframe'
        ),
      "the iframe's worker"
    ).catch(() => undefined);
    const info = (event?.['params'] as Json | undefined)?.['targetInfo'] as Json | undefined;
    const frameId = info?.['parentFrameId'];
    results.push({ answer, attached: !!info, ofIframe: !!frameId && frameId !== info?.['parentId'] });
    await page.close();
  }
  assert.deepEqual(results[1], results[0]);
});

test("the page's offline by rule: a new worker's very first request fails", async () => {
  assert.ok(env);
  const results = [];
  for (const ours of [false, true]) {
    const page = await env.browser.newPage();
    await page.goto(pageUrl(env, ours ? '' : '?chrome'));
    // Only the echo is offline, so that the worker's own script loads (Chrome fails a request by
    // rule only with the top-level offline set too).
    const rule = {
      urlPattern: '*://*:*/api/echo?*',
      offline: true,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    };
    const params = { offline: true, matchedNetworkConditions: [rule] };
    if (ours) {
      await page.addScriptTag({ path: CDP_BUNDLE });
      await page.evaluate(async params => {
        const session = window.DevtoolsAnywhere.createCdpSession();
        await session.dispatch(JSON.stringify({ id: 1, method: 'Network.enable' }));
        await session.dispatch(JSON.stringify({ id: 2, method: 'Network.emulateNetworkConditionsByRule', params }));
      }, params);
    } else {
      const root = await page.createCDPSession();
      await root.send('Network.enable');
      await root.send('Network.emulateNetworkConditionsByRule', params);
    }
    const seen = await page.evaluate(
      () =>
        new Promise(resolve => {
          const worker = new Worker('assets/worker-fetch-top.js');
          worker.onmessage = e => resolve(e.data);
          worker.postMessage('how');
        })
    );
    results.push(seen);
    await page.close();
  }
  assert.deepEqual(results[1], results[0]);
});
