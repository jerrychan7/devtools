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

/** Opens the fixture with `query`, with the probe or not (`chrome`), once the probe knows its policies. */
async function open(query: string, probe: boolean): Promise<Page> {
  assert.ok(env);
  const page = await env.browser.newPage();
  const params = new URLSearchParams(query);
  if (!probe) params.set('chrome', '');
  // Cached: the probe reads the page's policies from the HTTP cache.
  params.set('cacheable', '');
  await page.goto(`${env.baseUrl}/packages/devtools-anywhere/test-support/worker-policy.html?${params}`);
  await page.evaluate(() => (window as unknown as { policiesKnown(): Promise<void> }).policiesKnown());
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
  return { native, ours };
}

const RUN_URL = (url: string, options = '{}') => `run(() => new Worker(${JSON.stringify(url)}, ${options}))`;
const RUN_BLOB = (source: string, options = '{}') =>
  `run(() => new Worker(URL.createObjectURL(new Blob([${JSON.stringify(source)}], { type: 'text/javascript' })), ${options}))`;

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
    const { native, ours } = await both('', RUN_URL('assets/worker-throws.js', options));
    assert.deepEqual(ours.seen, native.seen, options);
  }
});

test("a module that awaits: the page's messages reach its listeners as without the agent", async () => {
  const source = `new Promise(resolve => {
    const worker = new Worker('assets/worker-await.js', { type: 'module' });
    worker.onmessage = e => resolve(e.data);
    worker.postMessage('a');
    worker.postMessage('b');
    setTimeout(() => worker.postMessage('c'), 100);
    setTimeout(() => { worker.postMessage('d'); worker.postMessage('end'); }, 400);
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
