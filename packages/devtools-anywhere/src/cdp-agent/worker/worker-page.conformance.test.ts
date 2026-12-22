// What the page and its workers see with the probe, against the same page without it
// (test-support/worker-policy.html): the worker agent must change nothing the page can observe of
// its workers, their failures, its policies' violations, or the order of their messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';
import { launch, setUpAndTearDown } from '../../../test-support/conformance.ts';
import type { Env } from '../../../test-support/conformance.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

const AGENT = 'devtools-anywhere-worker.js';

/** Opens the fixture with `query`, with the probe or not (`chrome`). */
async function open(query: string, probe: boolean): Promise<Page> {
  assert.ok(env);
  const page = await env.browser.newPage();
  const params = new URLSearchParams(query);
  if (!probe) params.set('chrome', '');
  await page.goto(`${env.baseUrl}/packages/devtools-anywhere/test-support/worker-policy.html?${params}`);
  return page;
}

/** Runs `source` (a function of the fixture's `run`) on the page without the probe, then with it. */
async function both(query: string, source: string) {
  const results = [];
  for (const probe of [false, true]) {
    const page = await open(query, probe);
    const seen: unknown = await page.evaluate(source);
    const violations: unknown = await page.evaluate('violations');
    // Whether the agent was started: the worker's script, as the page's Resource Timing lists it.
    const agent: unknown = await page.evaluate(
      name => performance.getEntriesByType('resource').some(e => e.name.includes(name)),
      AGENT
    );
    await page.close();
    results.push({ seen, violations, agent });
  }
  const [native, ours] = results;
  assert.ok(native && ours);
  // What the browser's page saw is never nothing, nor cut short: the comparison would prove nothing.
  const text = JSON.stringify(native.seen);
  assert.ok(text !== '[]' && text !== '{}' && !text.includes('timed out'), `the page saw ${text}`);
  return { native, ours };
}

/** A worker of `url` run by the fixture's `run`, till `count` events of it came. */
const RUN_URL = (url: string, options = '{}', count = 1) =>
  `run(() => new Worker(${JSON.stringify(url)}, ${options}), ${count})`;
const RUN_BLOB = (source: string, options = '{}', count = 1) =>
  `run(() => new Worker(URL.createObjectURL(new Blob([${JSON.stringify(source)}], { type: 'text/javascript' })), ${options}), ${count})`;

test('a worker works and starts the agent', async () => {
  const { native, ours } = await both('', RUN_URL('assets/worker-pong.js'));
  assert.deepEqual(ours.seen, native.seen);
  assert.equal(ours.agent, true);
});

test('a missing script: a plain error event, classic and module', async () => {
  for (const options of ['{}', "{ type: 'module' }"]) {
    const { native, ours } = await both('', RUN_URL('assets/no-such-worker.js', options));
    assert.deepEqual(ours.seen, native.seen, options);
    assert.deepEqual(ours.seen, ['Event']);
  }
});

test('a classic script that does not parse: its SyntaxError, as the browser reports it', async () => {
  const source = "onmessage = () => postMessage('pong');\nlet x = ;\n";
  const { native, ours } = await both('', RUN_BLOB(source));
  // The blob's URL differs between the two pages.
  const strip = (seen: unknown) => JSON.stringify(seen).replace(/blob:[^ "]+/g, 'blob');
  assert.equal(strip(ours.seen), strip(native.seen));
});

test('a module that does not parse: a plain error event', async () => {
  const { native, ours } = await both('', RUN_BLOB('let x = ;', "{ type: 'module' }"));
  assert.deepEqual(ours.seen, native.seen);
});

test('a script that throws: its error, and the worker goes on, classic and module', async () => {
  for (const options of ['{}', "{ type: 'module' }"]) {
    // Its error, then its answer.
    const { native, ours } = await both('', RUN_URL('assets/worker-throws.js', options, 2));
    assert.deepEqual(ours.seen, native.seen, options);
  }
});

test("a module that awaits: the page's messages reach its listeners as without the agent", async () => {
  const source = `new Promise(resolve => {
    const worker = new Worker('assets/worker-await.js', { type: 'module' });
    worker.onmessage = e => resolve(e.data);
    // All at once: the module awaits 'go' before it sets onmessage.
    for (const message of ['a', 'b', 'go', 'c', 'end']) worker.postMessage(message);
  })`;
  const { native, ours } = await both('', source);
  assert.deepEqual(ours.seen, native.seen);
  assert.equal(ours.agent, true);
});

test("a policy that does not allow the agent: the browser's worker, and no violation of ours", async () => {
  const { native, ours } = await both(
    `csp=${encodeURIComponent('worker-src blob:')}`,
    `Promise.all([${RUN_URL('assets/worker-pong.js')}, ${RUN_BLOB("onmessage = () => postMessage('pong')")}])`
  );
  assert.deepEqual(ours.seen, native.seen);
  assert.deepEqual(ours.violations, native.violations);
  assert.equal(ours.agent, false);
});

test('a policy that allows the agent: the agent, and no violation', async () => {
  const { native, ours } = await both(
    `csp=${encodeURIComponent("worker-src 'self' blob:")}`,
    `Promise.all([${RUN_URL('assets/worker-pong.js')}, ${RUN_BLOB("onmessage = () => postMessage('pong')")}])`
  );
  assert.deepEqual(ours.seen, native.seen);
  assert.deepEqual(ours.violations, []);
  assert.equal(ours.agent, true);
});

test("Trusted Types: the browser's worker, its violations only", async () => {
  const source = `(async () => {
    const policy = trustedTypes.createPolicy('p', { createScriptURL: s => s });
    return [await ${RUN_URL('assets/worker-pong.js')}, await run(() => new Worker(policy.createScriptURL('assets/worker-pong.js')))];
  })()`;
  const { native, ours } = await both(`csp=${encodeURIComponent("require-trusted-types-for 'script'")}`, source);
  assert.deepEqual(ours.seen, native.seen);
  assert.deepEqual(ours.violations, native.violations);
  assert.equal(ours.agent, false);
});

test("the agent's worker failing to start: the browser's worker, with the page's messages", async () => {
  // Messages before and after the fall-back, one with a port transferred, and the port's answer.
  const source = `new Promise(resolve => {
    const seen = [];
    const worker = new Worker(URL.createObjectURL(new Blob([\`
      onmessage = e => {
        if (e.ports[0]) e.ports[0].postMessage('via port ' + e.data);
        else postMessage('got ' + e.data);
      };
    \`], { type: 'text/javascript' })));
    const done = () => resolve({ seen, constructor: worker.constructor === Worker, instance: worker instanceof Worker });
    worker.onmessage = e => {
      seen.push(e.data);
      // One posted after the fall-back, once the first answer came; done with its answer.
      if (e.data === 'got a') worker.postMessage('c');
      if (e.data === 'got c') done();
    };
    worker.onerror = e => seen.push('error ' + e.constructor.name);
    const channel = new MessageChannel();
    channel.port1.onmessage = e => seen.push(e.data);
    worker.postMessage('a');
    worker.postMessage('b', [channel.port2]);
    try {
      channel.port2.postMessage(1);
      seen.push('port still usable');
    } catch (e) {
      seen.push('port ' + e.name);
    }
  })`;
  const { native, ours } = await both('fallback', source);
  assert.deepEqual(ours.seen, native.seen);
  assert.equal(ours.agent, false);
});

test("the agent's worker failing to start: the page's script failing as without the agent", async () => {
  for (const options of ['{}', "{ type: 'module' }"]) {
    const { native, ours } = await both('fallback', RUN_URL('assets/worker-throws.js', options, 2));
    assert.deepEqual(ours.seen, native.seen, options);
    const missing = await both('fallback', RUN_URL('assets/no-such-worker.js', options));
    assert.deepEqual(missing.ours.seen, missing.native.seen, options);
  }
});

test("the agent's worker failing to start: terminate() ends the browser's worker", async () => {
  // After terminate(), nothing more: a round trip through another worker, started after it, ends
  // the wait (a message the terminated one sent would come before it).
  const source = `new Promise(resolve => {
    const seen = [];
    const worker = new Worker('assets/worker-pong.js');
    worker.onmessage = e => {
      seen.push(e.data);
      worker.terminate();
      worker.postMessage('ping');
      const marker = new Worker('assets/worker-pong.js');
      marker.onmessage = () => resolve(seen);
      marker.postMessage('ping');
    };
    worker.postMessage('ping');
  })`;
  const { native, ours } = await both('fallback', source);
  assert.deepEqual(ours.seen, native.seen);
});

test("Worker, postMessage and terminate read as the browser's", async () => {
  const source = `[Worker, Worker.prototype.postMessage, Worker.prototype.terminate, URL.revokeObjectURL].map(f => [String(f), f.name, f.length])`;
  const { native, ours } = await both('', source);
  assert.deepEqual(ours.seen, native.seen);
});

test("a worker's global, location and functions read as without the agent, classic and module", async () => {
  const describe = `onmessage = () => {
    const where = name => {
      let o = self;
      while (o && !Object.getOwnPropertyDescriptor(o, name)) o = Object.getPrototypeOf(o);
      const d = o && Object.getOwnPropertyDescriptor(o, name);
      return d && [o === self ? 'own' : o.constructor.name, d.enumerable, d.configurable, 'value' in d ? d.writable : !!d.set];
    };
    const names = ['location', 'importScripts', 'fetch', 'close', 'Request', 'Worker', 'XMLHttpRequest', 'onmessage', 'addEventListener'];
    postMessage(JSON.stringify({
      keys: Object.keys(self).sort(),
      own: Object.getOwnPropertyNames(self).sort(),
      where: names.map(where),
      location: [Object.getOwnPropertyNames(location), Object.keys(location), location instanceof WorkerLocation, String(location).slice(0, 5)],
      text: [fetch, importScripts, close, Request, XMLHttpRequest.prototype.open, console.log, Object.getOwnPropertyDescriptor(WorkerLocation.prototype, 'href').get, WorkerLocation.prototype.toString].map(String),
    }));
  };`;
  const source = (options: string) => `new Promise(resolve => {
    const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(describe)}], { type: 'text/javascript' })), ${options});
    worker.onmessage = e => resolve(JSON.parse(e.data));
    worker.postMessage(1);
  })`;
  for (const options of ['{}', "{ type: 'module' }"]) {
    const { native, ours } = await both('', source(options));
    assert.deepEqual(ours.seen, native.seen, options);
    assert.equal(ours.agent, true);
  }
});

test("a blob URL revoked at once: unusable once the worker loaded it, as the browser's at once", async () => {
  const source = `new Promise(resolve => {
    const url = URL.createObjectURL(new Blob(['onmessage = () => postMessage("pong")'], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = async e => resolve([e.data, await fetch(url).then(() => 'fetched', e => e.name)]);
    worker.postMessage(1);
  })`;
  const { native, ours } = await both('', source);
  assert.deepEqual(ours.seen, native.seen);
});

test('terminate() before the worker started: what the page posts next is dropped, as by the browser', async () => {
  const source = `new Promise(resolve => {
    const worker = new Worker('assets/worker-pong.js');
    const seen = [];
    worker.onmessage = e => seen.push(e.data);
    worker.terminate();
    const buffer = new ArrayBuffer(8);
    let posted;
    try {
      for (let i = 0; i < 100; i++) worker.postMessage('ping');
      worker.postMessage(buffer, [buffer]);
      posted = 'posted';
    } catch (e) {
      posted = e.name;
    }
    // Another worker's round trip ends the wait: what the terminated one got would come first.
    const marker = new Worker('assets/worker-pong.js');
    marker.onmessage = () => resolve({ seen, posted, detached: buffer.byteLength === 0 });
    marker.postMessage('ping');
  })`;
  const { native, ours } = await both('', source);
  assert.deepEqual(ours.seen, native.seen);
});
