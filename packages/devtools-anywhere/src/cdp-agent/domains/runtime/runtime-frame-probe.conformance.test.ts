// A same-origin iframe whose document loads the probe itself: the agent of the top page must not
// hook that window a second time, must still hook the frames after it, and must report the
// iframe's console messages and requests once, as Chrome does.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, TestPage } from '../../../../test-support/conformance.ts';

const PROBE = '/packages/devtools-anywhere/dist/probe.iife.js';
const OTHER = '/packages/devtools-anywhere/test-support/frames/frame-other.html';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(
      env,
      ['Runtime.consoleAPICalled', 'Network.requestWillBeSent', 'Network.loadingFinished'],
      // The iframes are there before the agent: the first with its own probe, logging and
      // fetching before the agent exists; the second without.
      page =>
        page.evaluateOnNewDocument((probe: string) => {
          if (window !== top) return;
          document.addEventListener('DOMContentLoaded', () => {
            const own = Object.assign(document.createElement('iframe'), { id: 'own' });
            own.srcdoc =
              `<script src="${probe}"></script>` + '<script>console.log("early-own"); fetch("?early-own");</script>';
            const plain = Object.assign(document.createElement('iframe'), { id: 'plain' });
            plain.srcdoc = '<p>plain</p>';
            document.body.append(own, plain);
          });
        }, PROBE)
    );
    for (const side of [t.ours, t.chrome]) {
      await side.send('Runtime.enable');
      await side.send('Network.enable');
    }
  },
  () => env?.close()
);

const frameWin = (id: string) => `document.getElementById(${JSON.stringify(id)}).contentWindow`;

type Side = TestPage['ours'];
type Kind = 'log' | 'request';

/** What a side reported, in the order it came: console messages' first argument, requests' query. */
async function reported(side: Side, kind: Kind): Promise<string[]> {
  if (kind === 'log') return (await side.events('Runtime.consoleAPICalled')).map(e => String(e.args[0]?.value));
  return (await side.events('Network.requestWillBeSent')).map(e => new URL(e.request.url).search.slice(1));
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 50 && !(await check()); i++) await new Promise(r => setTimeout(r, 100));
}

/**
 * Has the frame log, or request, two end markers after what it did, waits for the second on each
 * side, and returns what each side reported of `names` and the markers, in order. A report of
 * `names` duplicated late would come after a marker: the order checks that none did.
 */
async function settle(
  kind: Kind,
  frame: string,
  tag: string,
  names: string[],
  sides: { ours: Side; chrome?: Side } = { ours: t.ours, chrome: t.chrome }
) {
  const [end1, end2] = [`${tag}-end1`, `${tag}-end2`];
  const w = frameWin(frame);
  await t.page.evaluate(
    kind === 'log'
      ? `${w}.console.log('${end1}'); ${w}.console.log('${end2}')`
      : // Each after the one before has finished.
        `${w}.fetch('${OTHER}?${end1}').then(r => r.text()).then(() => ${w}.fetch('${OTHER}?${end2}')).then(r => r.text())`
  );
  const keep = new Set([...names, end1, end2]);
  const result: Record<string, string[]> = {};
  for (const [name, side] of Object.entries(sides)) {
    await until(async () => (await reported(side, kind)).includes(end2));
    result[name] = (await reported(side, kind)).filter(key => keep.has(key));
  }
  return { result, expected: [...names, end1, end2] };
}

describe('an iframe with its own probe', () => {
  test('the console of that iframe is wrapped once', async () => {
    // One call adds one record to the iframe's own probe: a second wrapper would add two.
    const added = await t.page.evaluate(`(() => {
      const w = ${frameWin('own')};
      const logs = w.__devtoolsAnywhereProbe__.logs;
      const before = logs.length;
      w.console.debug('once');
      return logs.length - before;
    })()`);
    assert.equal(added, 1);
  });

  test('messages logged before the agent are replayed once, as in Chrome', async () => {
    const { result, expected } = await settle('log', 'own', 'early-log', ['early-own']);
    assert.deepEqual(result, { ours: expected, chrome: expected });
  });

  test('a request it made before the agent is reported once, from the iframe', async () => {
    // Chrome reports no request from before Network.enable; the agent reports what the probe kept.
    const { result, expected } = await settle('request', 'own', 'early-request', ['early-own'], { ours: t.ours });
    assert.deepEqual(result, { ours: expected });
    const early = (await t.ours.events('Network.requestWillBeSent')).find(e => e.request.url.endsWith('?early-own'));
    const { frameTree } = await t.ours.send('Page.getFrameTree');
    assert.notEqual(early?.frameId, frameTree.frame.id);
  });

  test('console messages of that iframe are reported once', async () => {
    await t.page.evaluate(`${frameWin('own')}.console.log('late-own')`);
    const { result, expected } = await settle('log', 'own', 'late-log', ['late-own']);
    assert.deepEqual(result, { ours: expected, chrome: expected });
  });

  test('requests of that iframe are reported once', async () => {
    await t.page.evaluate(`${frameWin('own')}.fetch('${OTHER}?late-own').then(r => r.text())`);
    const { result, expected } = await settle('request', 'own', 'late-request', ['late-own']);
    assert.deepEqual(result, { ours: expected, chrome: expected });
    // Attributed to the iframe, not the top page, and finished once.
    const sent = (await t.ours.events('Network.requestWillBeSent')).find(e => e.request.url.endsWith('?late-own'));
    const { frameTree } = await t.ours.send('Page.getFrameTree');
    assert.ok(sent?.frameId && sent.frameId !== frameTree.frame.id);
    const finished = (await t.ours.events('Network.loadingFinished')).filter(e => e.requestId === sent.requestId);
    assert.equal(finished.length, 1);
  });

  test('the frame after it is hooked too', async () => {
    await t.page.evaluate(`${frameWin('plain')}.console.log('late-plain')`);
    await t.page.evaluate(`${frameWin('plain')}.fetch('${OTHER}?late-plain').then(r => r.text())`);
    const logs = await settle('log', 'plain', 'plain-log', ['late-plain']);
    assert.deepEqual(logs.result, { ours: logs.expected, chrome: logs.expected });
    const requests = await settle('request', 'plain', 'plain-request', ['late-plain']);
    assert.deepEqual(requests.result, { ours: requests.expected, chrome: requests.expected });
  });
});
