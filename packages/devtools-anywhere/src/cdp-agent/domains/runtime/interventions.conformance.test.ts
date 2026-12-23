import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { WAIT_LIMIT, until } from '../../../../test-support/until.ts';

let env: Env | undefined;
setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

/** One side's intervention messages, without the time and Chrome's stack trace. */
async function interventions(side: Side, count: number) {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT; await new Promise(r => setTimeout(r, 20))) {
    const entries = (await side.events('Log.entryAdded')).map(e => e.entry).filter(e => e.source === 'intervention');
    if (entries.length >= count) {
      return entries.map(({ source, level, text, url, lineNumber }) => ({ source, level, text, url, lineNumber }));
    }
  }
  throw new Error(
    `timed out waiting for ${count} interventions: ${JSON.stringify(await side.events('Log.entryAdded'))}`
  );
}

/** A wheel listener of the page's own script, which preventDefault cannot stop scrolling. */
const PASSIVE_WHEEL = `
  document.body.style.height = '3000px';
  document.addEventListener('wheel', event => event.preventDefault());
`;

describe('Log interventions', () => {
  let t: TestPage;
  before(async () => {
    assert.ok(env);
    t = await openPage(env, ['Log.entryAdded']);
  });

  test('one before Log.enable is sent on enable, as in Chrome', async () => {
    await t.page.evaluate(`(() => {
      const script = document.createElement('script');
      script.textContent = ${JSON.stringify(PASSIVE_WHEEL)};
      document.body.append(script);
    })()`);
    await t.page.evaluate(() =>
      new ReportingObserver(
        reports =>
          Reflect.set(
            window,
            '__interventions',
            reports.map(r => r.type)
          ),
        {
          types: ['intervention'],
        }
      ).observe()
    );
    await t.page.mouse.move(50, 50);
    await t.page.mouse.wheel({ deltaY: 100 });
    // Enabled once the page itself has been told of it: it came before.
    await until(
      () => t.page.evaluate(() => Reflect.get(window, '__interventions')),
      types => Array.isArray(types),
      "the page's own report of the intervention"
    );
    for (const side of [t.chrome, t.ours]) await side.send('Log.enable');
    const chrome = await interventions(t.chrome, 1);
    const ours = await interventions(t.ours, 1);
    assert.deepEqual(ours, chrome);
  });

  test('a same-origin iframe has its own, as in Chrome', async () => {
    for (const side of [t.chrome, t.ours]) await side.clear();
    await t.page.evaluate(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position: fixed; left: 0; top: 0; width: 300px; height: 300px';
      frame.srcdoc = '<p>frame</p><script>' + ${JSON.stringify(PASSIVE_WHEEL)} + '<\\/script>';
      frame.onload = resolve;
      document.body.append(frame);
    })`);
    await t.page.mouse.move(100, 100);
    await t.page.mouse.wheel({ deltaY: 100 });
    const chrome = await interventions(t.chrome, 1);
    const ours = await interventions(t.ours, 1);
    assert.deepEqual(ours, chrome);
  });

  test('Log.clear forgets them, as in Chrome', async () => {
    for (const side of [t.chrome, t.ours]) {
      await side.send('Log.clear');
      await side.send('Log.disable');
      await side.clear();
      await side.send('Log.enable');
    }
    // A new one: any sent again on enable came before it.
    await t.page.mouse.move(100, 100);
    await t.page.mouse.wheel({ deltaY: 100 });
    const chrome = await interventions(t.chrome, 1);
    const ours = await interventions(t.ours, 1);
    assert.equal(chrome.length, 1);
    assert.deepEqual(ours, chrome);
  });
});
