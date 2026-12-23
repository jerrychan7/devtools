// A linked cross-origin iframe whose next document's agent comes late: the probe loads it after the
// page, over a network that may be slow. The target waits for it, as Chrome keeps an iframe's target
// whatever it loads, and ends when no agent is coming. The agent's script comes from a server of this
// file, which answers when the test says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Env, setUpAndTearDown } from '../../test-support/conformance.ts';
import { chromeSide, get, oursSide, type Side } from '../../test-support/oopif/oopif-sides.ts';
import { fixtureUrl, launchOopif, THIRD_HOST } from '../../test-support/oopif/oopif.ts';
import { until } from '../../test-support/until.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launchOopif();
  },
  () => env?.close()
);

const script = readFileSync(new URL('../../dist-test/devtools-anywhere.iife.js', import.meta.url));

/** Serves the bundle to who asks once `answer` is called, with a 404 if not `ok`. */
async function holdBundle() {
  const held: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    // The probe may ask for its other scripts next to the bundle.
    if (req.url === '/devtools-anywhere.iife.js') held.push(res);
    else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/devtools-anywhere.iife.js`,
    /** The probe asks for the bundle once its page has loaded. */
    asked: () => until(() => held.length > 0, 'the bundle to be asked for'),
    answer(ok: boolean) {
      for (const res of held.splice(0))
        if (ok) res.writeHead(200, { 'content-type': 'text/javascript' }).end(script);
        else res.writeHead(404).end();
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The child page, trusting the parent's, its agent's script at `bundle`; on another `host` if given. */
function childUrl(bundle?: string, host = '127.0.0.1'): string {
  assert.ok(env);
  const url = new URL(fixtureUrl(env, 'frames/frame-link-child.html', host));
  url.searchParams.set('parentOrigins', new URL(fixtureUrl(env, '')).origin);
  if (bundle) url.searchParams.set('bundle', bundle);
  return url.href;
}

/** The child goes to `url` by itself, which every kind of owner element allows. */
const go = (side: Side, url: string) =>
  side.run(`setTimeout(() => { location.href = ${JSON.stringify(url)}; }); 0`, true);

const targetEvents = async (side: Side, method: string) =>
  (await side.events()).filter(e => e.sessionId === '' && e.method === `Target.${method}`).map(e => e.params);
const ended = async (side: Side, sessionId: string) =>
  (await targetEvents(side, 'detachedFromTarget')).some(p => p['sessionId'] === sessionId);
const waitEnded = (side: Side) => until(() => ended(side, side.child), "the iframe's target to end");

/**
 * Has another iframe link and then go to a page without the probe, and waits until its target has ended:
 * by then, the target of an iframe that loaded before it has ended too, if it is not waited for.
 */
async function outlastWait(side: Side): Promise<void> {
  assert.ok(env);
  const known = new Set((await targetEvents(side, 'attachedToTarget')).map(p => p['sessionId']));
  await side.run(`{ const f = document.createElement('iframe'); f.id = 'other';
    f.src = ${JSON.stringify(childUrl())}; document.body.append(f); } 0`);
  const other = await until(
    async () => (await targetEvents(side, 'attachedToTarget')).find(p => !known.has(p['sessionId'])),
    'the other iframe to be attached'
  );
  const plain = fixtureUrl(env, 'frames/frame-other.html', '127.0.0.1');
  await side.run(`document.getElementById('other').src = ${JSON.stringify(plain)}; 0`);
  await until(() => ended(side, String(other['sessionId'])), "the other iframe's target to end");
}

for (const owner of ['iframe', 'embed', 'object'] as const)
  test(`an ${owner} whose next document's agent comes long after its load keeps its target and session, as in Chrome`, async () => {
    assert.ok(env);
    const seen = [];
    for (const open of [chromeSide, oursSide]) {
      const bundle = await holdBundle();
      const side = await open(env, { owner });
      try {
        const url = childUrl(bundle.url);
        await go(side, url);
        await bundle.asked();
        // Chrome's targets do not end with the probe.
        if (open === oursSide) await outlastWait(side);
        const kept = !(await ended(side, side.child));
        bundle.answer(true);
        const at = async () =>
          get(get(await side.send('Runtime.evaluate', { expression: 'location.href' }, side.child), 'result'), 'value');
        await until(at, href => href === url, 'the next document to answer on the session');
        const own = (await targetEvents(side, 'attachedToTarget')).filter(
          p => get(p['targetInfo'], 'targetId') === side.childTarget
        );
        seen.push({ kept, attached: own.length, detached: await ended(side, side.child) });
      } finally {
        await side.close();
        bundle.close();
      }
    }
    const [chrome, ours] = seen;
    assert.deepEqual(chrome, { kept: true, attached: 1, detached: false });
    assert.deepEqual(ours, chrome);
  });

/** Our side, its iframe gone to a page whose agent is held, and the parent told that it is coming. */
async function expecting(
  body: (side: Side, bundle: Awaited<ReturnType<typeof holdBundle>>) => Promise<void>,
  query = ''
) {
  assert.ok(env);
  const bundle = await holdBundle();
  const side = await oursSide(env);
  try {
    await side.run(`addEventListener('message', e => {
      if (e.data?.type === 'devtools-anywhere:frame-coming') (window.stages ??= []).push(e.data.stage);
    }); 0`);
    await go(side, childUrl(bundle.url) + query.replace('HELD', encodeURIComponent(bundle.url)));
    await until(async () => String(await side.run('window.stages')).includes('coming'), 'the probe to say so');
    await body(side, bundle);
  } finally {
    await side.close();
    bundle.close();
  }
}

test('the target ends when the bundle fails to load', () =>
  expecting(async (side, bundle) => {
    await bundle.asked();
    assert.equal(await ended(side, side.child), false);
    bundle.answer(false);
    await waitEnded(side);
  }));

test('the target ends at once when the iframe is removed while its agent is coming', () =>
  expecting(async (side, bundle) => {
    await bundle.asked();
    assert.equal(await ended(side, side.child), false);
    // A task later, before any wait could be over.
    await side.run("document.getElementById('child').remove(); new Promise(r => setTimeout(r)).then(() => 0)");
    assert.equal(await ended(side, side.child), true);
  }));

for (const loaded of [true, false])
  test(`the target ends when the iframe goes on to a page without the probe, ${loaded ? 'after' : 'before'} the document expected has loaded`, () =>
    expecting(
      async (side, bundle) => {
        assert.ok(env);
        // Its own iframe never answers, or it has loaded and its bundle does not.
        await bundle.asked();
        const plain = fixtureUrl(env, 'frames/frame-other.html', '127.0.0.1');
        await side.run(`document.getElementById('child').src = ${JSON.stringify(plain)}; 0`);
        await waitEnded(side);
        assert.deepEqual(await side.run('window.stages'), ['coming', 'leaving']);
      },
      loaded ? '' : '&grandchild=HELD'
    ));

test('a page of an origin the parent does not trust cannot have the target wait for it', async () => {
  assert.ok(env);
  const bundle = await holdBundle();
  const side = await oursSide(env);
  try {
    await go(side, childUrl(bundle.url, THIRD_HOST));
    await bundle.asked();
    await waitEnded(side);
  } finally {
    await side.close();
    bundle.close();
  }
});
