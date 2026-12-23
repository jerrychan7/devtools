import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, EventName, Side, TestPage } from '../../../../test-support/conformance.ts';
import { PAGE_WAIT_LIMIT, until } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;
let server: http.Server | undefined;
/** Another origin, answering beacons with 204 and `/sse…` with an event stream (ended for `/sse-end…`). */
let other = '';
/** The requests the other origin got. */
const hits: string[] = [];

const EVENTS: EventName[] = [
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Network.eventSourceMessageReceived',
  'Network.webSocketCreated',
  'Network.webSocketWillSendHandshakeRequest',
  'Network.webSocketHandshakeResponseReceived',
  'Network.webSocketFrameError',
  'Network.webSocketClosed',
];

setUpAndTearDown(
  async () => {
    server = http.createServer((req, res) => {
      const lastId = req.headers['last-event-id'];
      hits.push(`${req.method} ${req.url}${lastId === undefined ? '' : ` last-event-id=${lastId}`}`);
      const cors = { 'access-control-allow-origin': '*' };
      // Sources that fail before they open. Timing-Allow-Origin gives the page the status.
      const bad = /^\/bad-(\w+)/.exec(req.url ?? '')?.[1];
      const timed = { ...cors, 'timing-allow-origin': '*' };
      if (bad === 'status') return void res.writeHead(404, timed).end('missing');
      if (bad === 'type') return void res.writeHead(200, { ...timed, 'content-type': 'text/plain' }).end('data: x\n\n');
      if (bad === 'cors') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: x\n\n');
      if (bad === 'closed') return void req.socket.destroy();
      if (req.url?.startsWith('/sse')) {
        res.writeHead(200, { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('retry: 300\n\ndata: one\n\n');
        setTimeout(() => res.write('event: two\nid: 7\ndata: second\n\n'), 100);
        if (req.url.startsWith('/sse-end')) setTimeout(() => res.end(), 200);
        return;
      }
      // Without it, Resource Timing gives the page no status for a response from another origin.
      res.writeHead(204, { ...cors, 'timing-allow-origin': '*' }).end();
    });
    await new Promise<void>(r => server?.listen(0, '127.0.0.1', r));
    other = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    env = await launch();
    t = await openPage(env, EVENTS);
    await t.chrome.send('Network.enable');
    await t.ours.send('Network.enable');
  },
  async () => {
    await env?.close();
    server?.close();
  }
);

const NET = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };

/** How a side is set up, and undone, for each case. */
const SETUPS = {
  normal: [async () => {}, async () => {}],
  blocked: [
    (side: Side) => side.send('Network.setBlockedURLs', { urls: ['*mk-*', '*MK-*'] }),
    (side: Side) => side.send('Network.setBlockedURLs', { urls: [] }),
  ],
  offline: [
    (side: Side) => side.send('Network.emulateNetworkConditions', { ...NET, offline: true }),
    (side: Side) => side.send('Network.emulateNetworkConditions', { ...NET, offline: false }),
  ],
} satisfies Record<string, [(side: Side) => Promise<unknown>, (side: Side) => Promise<unknown>]>;

/** The side's events of the requests or sockets whose URL has `marker`, in order, without what varies. */
async function eventsOf(side: Side, marker: string) {
  const all: [string, Record<string, unknown>][] = [];
  for (const name of EVENTS)
    for (const params of await side.events(name)) all.push([name, params as unknown as Record<string, unknown>]);
  const ids = new Set(all.filter(([, p]) => JSON.stringify(p).includes(marker)).map(([, p]) => p['requestId']));
  return all
    .filter(([, p]) => ids.has(p['requestId']))
    .map(([name, p]) => {
      const { type, errorText, canceled, blockedReason, eventName, eventId, data, errorMessage, initiator } = p as {
        [key: string]: unknown;
        initiator?: { type: string; stack?: unknown };
      };
      const response = p['response'] as { status?: number } | undefined;
      return {
        name: name.slice('Network.'.length),
        type,
        errorText,
        canceled,
        blockedReason,
        eventName,
        eventId,
        data,
        errorMessage,
        ...(initiator && { initiator: initiator.type, stack: !!initiator.stack }),
        ...(name === 'Network.responseReceived' && { status: response?.status }),
      };
    });
}

/** Whether every request and socket of `list` has ended, and there is one. */
function allEnded(list: Awaited<ReturnType<typeof eventsOf>>) {
  const ends = list.filter(e => /^(loadingFinished|loadingFailed|webSocketClosed)$/.test(e.name)).length;
  const starts = list.filter(e => /^(requestWillBeSent|webSocketCreated)$/.test(e.name)).length;
  return starts > 0 && ends === starts;
}

/** What the page and the side's client see of `code` run with `marker` under `setup`. */
async function on(side: Side, setup: keyof typeof SETUPS, marker: string, code: string) {
  const [setUp, tearDown] = SETUPS[setup];
  const upper = marker.toUpperCase();
  await side.clear();
  await setUp(side);
  try {
    const seen: unknown = await t.page.evaluate(
      code
        .replaceAll('UPMARK', upper)
        .replaceAll('MARK', marker)
        .replaceAll('OTHER', other)
        .replaceAll('WSORIGIN', (env?.baseUrl ?? '').replace('http', 'ws'))
    );
    const sent = () => hits.filter(h => h.toLowerCase().includes(marker)).length;
    // Until every request and socket of the marker has ended, and the beacons sent have arrived.
    // The setup stays until then, for the beacon to the other origin too: sendBeacon() returns
    // before Chrome starts the request, which would go out if Chrome were online again by then.
    const events = await until(async () => {
      const list = await eventsOf(side, marker);
      if (!allEnded(list)) return false;
      if (!code.includes('UPMARK')) return list;
      return (setup === 'normal' ? sent() > 0 : allEnded(await eventsOf(side, upper))) && list;
    }, `the requests of ${marker} to end`);
    return { seen, events, hits: sent() };
  } finally {
    await tearDown(side);
  }
}

/** `known` turns Chrome's result into what the page can know of it, where it cannot know all. */
async function compare(
  setup: keyof typeof SETUPS,
  name: string,
  code: string,
  known?: (chrome: Awaited<ReturnType<typeof on>>, ours: Awaited<ReturnType<typeof on>>) => void
) {
  const chrome = await on(t.chrome, setup, `mk-${name}-${setup}-c`, code);
  const ours = await on(t.ours, setup, `mk-${name}-${setup}-o`, code);
  known?.(chrome, ours);
  assert.deepEqual(ours, chrome);
  return chrome;
}

/**
 * Two beacons: one to the page's origin, whose events are compared, and one to another, whose
 * status Resource Timing does not give (a no-cors request), only counted on arrival.
 */
const BEACON = `[
  navigator.sendBeacon('/api/echo?MARK', 'payload'),
  navigator.sendBeacon('OTHER/beacon?UPMARK', 'payload'),
]`;

/**
 * Closed once its second event has come, or a second after it failed: it must not try again at once
 * (sources retry after 3 s here), which no event tells.
 */
const EVENT_SOURCE = `new Promise((resolve, reject) => {
  const log = [];
  const es = new EventSource('OTHER/sse?MARK');
  es.onopen = () => log.push('open ' + es.readyState);
  es.onmessage = e => log.push('message ' + e.data);
  es.addEventListener('two', e => {
    log.push('two ' + e.data + ' ' + e.lastEventId);
    setTimeout(finish);
  });
  es.onerror = () => {
    log.push('error ' + es.readyState);
    setTimeout(finish, 1000);
  };
  const limit = setTimeout(() => reject(new Error('neither an event nor an error: ' + log)), ${PAGE_WAIT_LIMIT});
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(limit);
    log.push('before close ' + es.readyState + ' ' + es.url.includes('MARK'));
    es.close();
    log.push('closed ' + es.readyState);
    resolve(log);
  };
})`;

const WEB_SOCKET = `new Promise(resolve => {
  const log = [];
  const ws = new WebSocket('WSORIGIN/ws/echo?MARK');
  log.push(ws.url.includes('MARK'));
  ws.onopen = () => {
    log.push('open');
    ws.close();
  };
  ws.onerror = () => log.push('error ' + ws.readyState);
  ws.onclose = e => {
    log.push('close ' + e.code + ' ' + e.wasClean + ' [' + e.reason + '] ' + ws.readyState);
    resolve(log);
  };
})`;

describe('sendBeacon, EventSource and WebSocket', () => {
  for (const setup of ['normal', 'blocked', 'offline'] as const) {
    test(`sendBeacon: ${setup}`, async () => {
      const chrome = await compare(setup, 'beacon', BEACON);
      assert.equal(chrome.hits, setup === 'normal' ? 1 : 0);
    });
    test(`EventSource: ${setup}`, async () => {
      const chrome = await compare(setup, 'es', EVENT_SOURCE);
      assert.equal(chrome.hits, setup === 'normal' ? 1 : 0);
    });
    test(`WebSocket: ${setup}`, async () => {
      await compare(setup, 'ws', WEB_SOCKET);
    });
  }

  /**
   * What the page sees of a source made offline that goes online again after three failed
   * attempts, and the side's events and requests.
   */
  async function offlineThenOnline(side: Side, marker: string) {
    await side.clear();
    await t.page.evaluate(`window.__es = []`);
    const offline = (on: boolean) => side.send('Network.emulateNetworkConditions', { ...NET, offline: on });
    await offline(true);
    const log = () => t.page.evaluate(`window.__es`) as Promise<string[]>;
    const run = t.page.evaluate(
      `new Promise(resolve => {
        const log = window.__es;
        const es = new EventSource('${other}/sse?${marker}');
        // Not isTrusted: the hook passes on the events of the source that took over (dispatchEvent).
        es.onopen = () => log.push('open ' + es.readyState);
        es.onerror = () => log.push('error ' + es.readyState);
        es.onmessage = e => log.push('message ' + e.data + ' ' + e.lastEventId + ' ' + (e.origin === '${other}'));
        es.addEventListener('two', e => {
          log.push('two ' + e.data + ' ' + e.lastEventId + ' ' + (e instanceof MessageEvent));
          if (log.includes('online')) {
            es.close();
            log.push('closed ' + es.readyState);
            resolve(log);
          }
        });
        // In the same task as the source is made: a later one may come after its first error.
        log.push('offline');
      })`
    );
    await until(
      async () => (await log()).filter(l => l.startsWith('error')),
      errors => errors.length >= 3,
      'three errors'
    );
    await offline(false);
    await t.page.evaluate(`window.__es.push('online')`);
    const seen = await run;
    const events = await until(async () => {
      const list = await eventsOf(side, marker);
      return (
        list.filter(e => e.name === 'requestWillBeSent').length ===
          list.filter(e => /^loading(Finished|Failed)$/.test(e.name)).length && list
      );
    }, `the requests of ${marker} to end`);
    return { seen, events, hits: hits.filter(h => h.includes(marker)).map(h => h.replace(marker, '')) };
  }

  test('EventSource made offline connects once online again', async () => {
    const chrome = await offlineThenOnline(t.chrome, 'mk-esback-c');
    const ours = await offlineThenOnline(t.ours, 'mk-esback-o');
    assert.deepEqual(ours, chrome);
  });

  for (const bad of ['status', 'type', 'cors', 'closed'])
    test(`EventSource failing before it opens: ${bad}`, async () => {
      await compare(
        'normal',
        `es-${bad}`,
        `new Promise(resolve => {
          const log = [];
          const es = new EventSource('OTHER/bad-${bad}?MARK');
          es.onopen = () => log.push('open');
          es.onerror = () => {
            log.push('error ' + es.readyState);
            if (es.readyState === 2 || log.length > 2) resolve(log), es.close();
          };
        })`,
        (chrome, ours) => {
          for (const e of chrome.events) {
            // The page is not given the status of a response the source refused: ours is 0.
            if (e.name === 'responseReceived') e.status = 0;
            // Nor the net error of a connection closed without a response.
            if (e.errorText === 'net::ERR_EMPTY_RESPONSE') e.errorText = 'net::ERR_FAILED';
          }
          // A response the source refused: Chrome cancels its load, and reports it finished unless
          // the cancel won the race with the end of the response (a few times in a hundred, body or
          // not). The page cannot tell which: its Resource Timing entry can be the same either way.
          const last = chrome.events.at(-1);
          if (bad !== 'cors' && bad !== 'closed' && last?.errorText === 'net::ERR_ABORTED' && last.canceled)
            chrome.events[chrome.events.length - 1] = {
              ...last,
              name: 'loadingFinished',
              type: undefined,
              errorText: undefined,
              canceled: undefined,
            };
          // The source retries every 3 s: the server may get one more before it is closed.
          if (bad === 'closed') chrome.hits = ours.hits = Math.min(chrome.hits, ours.hits, 3);
        }
      );
    });

  test('the hooked classes and functions look like the browser’s', async () => {
    // What a page sees of them, in the test page and in one without devtools-anywhere.
    const look = () => {
      const text = (f: unknown) => Function.prototype.toString.call(f);
      const names = (o: object) => Object.getOwnPropertyNames(o).sort();
      const thrown = (f: () => unknown) => {
        try {
          f();
          return 'no error';
        } catch (e) {
          return String(e);
        }
      };
      const es = new EventSource('data:,');
      es.close();
      const ws = new WebSocket('ws://0.0.0.0:1/');
      ws.close();
      const getter = (o: object) => Object.getOwnPropertyDescriptor(o, 'url')?.get;
      return {
        instances: [
          es instanceof EventSource,
          es.constructor === EventSource,
          ws instanceof WebSocket,
          ws.constructor === WebSocket,
        ],
        texts: [
          EventSource,
          WebSocket,
          navigator.sendBeacon,
          es.close,
          ws.send,
          getter(EventSource.prototype),
          getter(WebSocket.prototype),
          Function.prototype.toString,
        ].map(text),
        names: [
          EventSource.name,
          WebSocket.name,
          navigator.sendBeacon.name,
          EventSource.length,
          WebSocket.length,
          navigator.sendBeacon.length,
        ],
        withoutNew: [
          thrown(() => Reflect.apply(EventSource, null, ['data:,'])),
          thrown(() => Reflect.apply(WebSocket, null, ['ws://0.0.0.0:1/'])),
        ],
        own: [names(EventSource), names(WebSocket), names(WebSocket.prototype), names(Navigator.prototype)],
        ownEventSourcePrototype: names(EventSource.prototype),
        url: es.url,
      };
    };
    const ours = await t.page.evaluate(look);
    assert.ok(env);
    const page = await env.browser.newPage();
    try {
      await page.goto(env.baseUrl + '/api/echo');
      const chrome = await page.evaluate(look);
      // The hook of addEventListener, to listen to the named events the page listens to.
      assert.deepEqual(ours, chrome);
    } finally {
      await page.close();
    }
  });
});
