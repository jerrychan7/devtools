// Prints Chrome's and our CDP output side by side for one action.
//   node packages/devtools-anywhere/test-support/dump.ts log "<expr>"       console.log(expr)
//   node packages/devtools-anywhere/test-support/dump.ts run "<code>"       run code, show console/exception events
//   node packages/devtools-anywhere/test-support/dump.ts props "<expr>"     getProperties(ownProperties) of expr
import { launch, openPage } from './conformance.ts';
import { drawn } from '../../../tests/support/browser.ts';

const [mode, code] = process.argv.slice(2);
if (code === undefined)
  throw new Error('usage: node packages/devtools-anywhere/test-support/dump.ts log|run|props "<code>"');
const env = await launch();
try {
  const t = await openPage(env, ['Runtime.consoleAPICalled', 'Runtime.exceptionThrown']);
  await t.chrome.send('Runtime.enable');
  await t.ours.send('Runtime.enable');
  await t.chrome.clear();
  await t.ours.clear();
  const show = (label: string, value: unknown) => console.log(`--- ${label}\n${JSON.stringify(value, null, 1)}`);
  if (mode === 'props') {
    const [o, c] = await Promise.all([
      t.ours.send('Runtime.evaluate', { expression: code }),
      t.chrome.send('Runtime.evaluate', { expression: code }),
    ]);
    if (!c.result.objectId || !o.result.objectId) throw new Error('expression did not evaluate to an object');
    show('chrome', await t.chrome.send('Runtime.getProperties', { objectId: c.result.objectId, ownProperties: true }));
    show('ours', await t.ours.send('Runtime.getProperties', { objectId: o.result.objectId, ownProperties: true }));
  } else {
    await t.page.evaluate(mode === 'log' ? `console.log(${code})` : code);
    // What the code left to a task or a frame has run, and both sides' events of it have come.
    await drawn(t.page);
    for (const side of [t.chrome, t.ours]) await side.send('Runtime.evaluate', { expression: '0' });
    for (const m of ['Runtime.consoleAPICalled', 'Runtime.exceptionThrown'] as const) {
      show('chrome ' + m, await t.chrome.events(m));
      show('ours ' + m, await t.ours.events(m));
    }
  }
} finally {
  await env.close();
}
