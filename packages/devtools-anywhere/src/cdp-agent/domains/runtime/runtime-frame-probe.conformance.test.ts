// A same-origin iframe whose document loads the probe itself: the agent of the top page must not
// hook that window a second time, must still hook the frames after it, and must report the
// iframe's console messages and requests once, as Chrome does.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, TestPage } from '../../../../test-support/conformance.ts';

const PROBE = '/packages/devtools-anywhere/dist/probe.iife.js';
const OTHER = '/packages/devtools-anywhere/test-support/frame-other.html';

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

/** The console messages of each side whose first argument is `text`. */
async function logged(text: string) {
  const count = async (side: TestPage['ours']) =>
    (await side.events('Runtime.consoleAPICalled')).filter(e => e.args[0]?.value === text).length;
  return { ours: await count(t.ours), chrome: await count(t.chrome) };
}

/** The requests of each side whose URL ends with `suffix`. */
async function requested(suffix: string) {
  const count = async (side: TestPage['ours']) =>
    (await side.events('Network.requestWillBeSent')).filter(e => e.request.url.endsWith(suffix)).length;
  return { ours: await count(t.ours), chrome: await count(t.chrome) };
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 50 && !(await check()); i++) await new Promise(r => setTimeout(r, 100));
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
    await until(async () => (await logged('early-own')).ours > 0);
    assert.deepEqual(await logged('early-own'), { ours: 1, chrome: 1 });
  });

  test('a request it made before the agent is reported once, from the iframe', async () => {
    // Chrome reports no request from before Network.enable; the agent reports what the probe kept.
    const early = (await t.ours.events('Network.requestWillBeSent')).filter(e => e.request.url.endsWith('?early-own'));
    const { frameTree } = await t.ours.send('Page.getFrameTree');
    assert.equal(early.length, 1);
    assert.notEqual(early[0]?.frameId, frameTree.frame.id);
  });

  test('console messages of that iframe are reported once', async () => {
    // A later message from the same frame: once both sides have it, any duplicate of the first,
    // reported in order before it, has arrived too.
    await t.page.evaluate(`${frameWin('own')}.console.log('late-own'); ${frameWin('own')}.console.log('late-own-end')`);
    await until(async () => {
      const n = await logged('late-own-end');
      return n.ours > 0 && n.chrome > 0;
    });
    assert.deepEqual(await logged('late-own'), { ours: 1, chrome: 1 });
    assert.deepEqual(await logged('late-own-end'), { ours: 1, chrome: 1 });
  });

  test('requests of that iframe are reported once', async () => {
    // A later request from the same frame, made once the first has finished, as the end marker.
    await t.page.evaluate(
      `${frameWin('own')}.fetch(${JSON.stringify(OTHER + '?late-own')}).then(r => r.text())` +
        `.then(() => ${frameWin('own')}.fetch(${JSON.stringify(OTHER + '?late-own-end')}))`
    );
    await until(async () => {
      const n = await requested('?late-own-end');
      return n.ours > 0 && n.chrome > 0;
    });
    assert.deepEqual(await requested('?late-own'), { ours: 1, chrome: 1 });
    assert.deepEqual(await requested('?late-own-end'), { ours: 1, chrome: 1 });
    // Attributed to the iframe, not the top page, and finished once.
    const sent = (await t.ours.events('Network.requestWillBeSent')).find(e => e.request.url.endsWith('?late-own'));
    const { frameTree } = await t.ours.send('Page.getFrameTree');
    assert.ok(sent?.frameId && sent.frameId !== frameTree.frame.id);
    await until(async () => (await t.ours.events('Network.loadingFinished')).some(e => e.requestId === sent.requestId));
    const finished = (await t.ours.events('Network.loadingFinished')).filter(e => e.requestId === sent.requestId);
    assert.equal(finished.length, 1);
  });

  test('the frame after it is hooked too', async () => {
    await t.page.evaluate(`${frameWin('plain')}.console.log('late-plain')`);
    await t.page.evaluate(`${frameWin('plain')}.fetch(${JSON.stringify(OTHER + '?late-plain')})`);
    await until(async () => {
      const [l, r] = [await logged('late-plain'), await requested('?late-plain')];
      return l.ours > 0 && l.chrome > 0 && r.ours > 0 && r.chrome > 0;
    });
    assert.deepEqual(await logged('late-plain'), { ours: 1, chrome: 1 });
    assert.deepEqual(await requested('?late-plain'), { ours: 1, chrome: 1 });
  });
});
