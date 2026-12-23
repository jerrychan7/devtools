// A linked cross-origin iframe's lifecycle and nesting, ours against Chrome on the same pages: a
// parent on localhost, its iframe on 127.0.0.1, which has one of its own on THIRD_HOST, all with
// the probe and trusting each other (oopif-sides.ts, `nested`), driven as the frontend drives
// Chrome. What Chrome does is in test-support/oopif/oopif-notes.md (Lifecycle, Nesting).
import { test } from 'node:test';
import { setUpAndTearDown } from '../../../../test-support/conformance.ts';
import assert from 'node:assert/strict';
import { chromeSide, get, oursSide, type Received, type Side } from '../../../../test-support/oopif/oopif-sides.ts';
import { fixtureUrl, launchOopif, THIRD_HOST } from '../../../../test-support/oopif/oopif.ts';
import type { Env } from '../../../../test-support/conformance.ts';
import { WAIT_LIMIT, until } from '../../../../test-support/until.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launchOopif();
  },
  () => env?.close()
);

const LOADED = `new Promise(r => {
  if (document.readyState === 'complete') r(0);
  else addEventListener('load', () => r(0), { once: true });
})`;

/**
 * Waits until the documents of `sessions` have loaded; the reply comes on the session itself, after
 * the events that session had before.
 */
async function loaded(side: Side, ...sessions: string[]) {
  for (const sessionId of sessions)
    await side.send('Runtime.evaluate', { expression: LOADED, awaitPromise: true }, sessionId);
}

/**
 * Waits until the iframe and its own are set up, loaded and have logged, so that no event of theirs
 * is still to come; returns the session of the iframe's own.
 */
async function ready(side: Side): Promise<string> {
  const s2 = await grandchildSession(side);
  await until(
    async () => (await side.events()).filter(isChildLoaded).map(e => e.sessionId),
    sessions => sessions.includes(side.child) && sessions.includes(s2),
    "both iframes' consoles"
  );
  await loaded(side, side.child, s2);
  await fence(side);
  return s2;
}

const isChildLoaded = (e: Received) =>
  e.method === 'Runtime.consoleAPICalled' && get(get(e.params['args'], '0'), 'value') === 'child loaded';

let fences = 0;
/**
 * Has the parent add an iframe of its own origin and waits until it is announced on the root's
 * session, once each iframe target still attached has loaded: what came before has been reported by then.
 */
async function fence(side: Side) {
  const live = new Set<string>();
  for (const { method, params } of await side.events()) {
    if (method === 'Target.attachedToTarget') live.add(String(params['sessionId']));
    if (method === 'Target.detachedFromTarget') live.delete(String(params['sessionId']));
  }
  // Chrome drops the sessions nested in a detached one without a word: those only reply with an error.
  await loaded(side, ...live);
  const name = `frame-child.html?fence${++fences}`;
  await side.run(`new Promise(r => { const f = document.createElement('iframe'); f.src = '${name}';
    f.onload = () => r(0); document.body.append(f); })`);
  await until(
    async () =>
      (await side.events())
        .filter(e => e.sessionId === '' && e.method === 'Page.frameNavigated')
        .map(e => String(get(get(e.params, 'frame'), 'url'))),
    urls => urls.some(url => url.endsWith(name)),
    `the fence ${name}`
  );
}

/**
 * The events that show the targets and the child's frame coming and going, as lines: sessions
 * named root, s1, s2… in the order they were attached, ids by what they are or in order of
 * appearance. Of the frames, only the child's own (its target's main frame); of targetInfoChanged
 * and documentUpdated, which Chrome may send more than once, the first.
 */
function lifecycle(side: Side, all: Received[], from: number): string[] {
  const sessions = new Map<string, string>([['', 'root']]);
  for (const e of all) {
    const id = e.params['sessionId'];
    if (e.method === 'Target.attachedToTarget' && typeof id === 'string') sessions.set(id, `s${sessions.size}`);
  }
  const ids = new Map<unknown, string>([
    [side.root, 'page'],
    [side.childTarget, 'child'],
  ]);
  const name = (id: unknown) => {
    if (typeof id === 'string' && sessions.has(id)) return sessions.get(id);
    if (!ids.has(id)) ids.set(id, `id${ids.size - 1}`);
    return ids.get(id);
  };
  const lines: string[] = [];
  for (const { sessionId, method, params } of all.slice(from)) {
    const session = sessions.get(sessionId) ?? sessionId;
    const frameId = get(params, 'frameId') ?? get(get(params, 'frame'), 'id');
    let line: string | undefined;
    if (method === 'Target.attachedToTarget' || method === 'Target.detachedFromTarget')
      line = `${session} ${method} ${name(params['sessionId'])}`;
    else if (method === 'Target.targetInfoChanged' && session === 'root')
      line = `${session} ${method} ${name(get(params['targetInfo'], 'targetId'))}`;
    else if (/^Page\.frame(Attached|Navigated)$/.test(method) && frameId === side.childTarget)
      line = `${session} ${method} child`;
    else if (method === 'DOM.documentUpdated' && session === 's1') line = `${session} ${method}`;
    else if (isChildLoaded({ sessionId, method, params })) line = `${session} console`;
    if (line && !(/targetInfoChanged|documentUpdated/.test(line) && lines.includes(line))) lines.push(line);
  }
  return lines;
}

/**
 * Each side's lifecycle lines after `act`, the iframe nesting another: once the agents of the `linked` documents
 * it loads have loaded, all of `expected` have come and then a {@link fence}, so that a line too many is there too.
 *
 * Our side hears of an iframe from its agent, which the probe loads after the page, in a process that may be new:
 * on a busy machine that takes longer than the lines are waited for, so the agents are waited for first.
 */
async function both(
  act: (side: Side) => Promise<unknown>,
  expected: string[],
  linked = 0
): Promise<{ chrome: string[]; ours: string[] }> {
  assert.ok(env);
  const lines: string[][] = [];
  for (const open of [chromeSide, oursSide]) {
    const side = await open(env, { nested: true });
    try {
      await ready(side);
      const from = (await side.events()).length;
      const read = async () => lifecycle(side, await side.events(), from);
      await side.run(`window.agentsLoaded = new Promise(r => {
        let left = ${linked};
        if (!left) return r(0);
        addEventListener('message', e => e.data === 'agent loaded' && !--left && r(0));
      }); 0`);
      await act(side);
      await side.run('window.agentsLoaded');
      await until(read, seen => expected.every(line => seen.includes(line)), `the lines ${expected.join(', ')}`);
      await fence(side);
      lines.push(await read());
    } finally {
      await side.close();
    }
  }
  const [chrome = [], ours = []] = lines;
  return { chrome, ours };
}

/** The child's next document: the same page, which nests the grandchild again. */
const RELOADED = [
  's1 Target.detachedFromTarget s2',
  's1 Page.frameNavigated child',
  'root Target.targetInfoChanged child',
  's1 DOM.documentUpdated',
  's1 console',
  's1 Target.attachedToTarget s3',
  's3 console',
];

test('a reloaded iframe keeps its target and session, its old child goes and a new one comes, as in Chrome', async () => {
  const { chrome, ours } = await both(side => side.run('setTimeout(() => location.reload()); 0', true), RELOADED, 2);
  assert.deepEqual(chrome, RELOADED);
  assert.deepEqual(ours, chrome);
});

test('so does an iframe going to another page of its origin, as in Chrome', async () => {
  const { chrome, ours } = await both(
    side => side.run("setTimeout(() => { location.href = location.href + '&again'; }); 0", true),
    RELOADED,
    2
  );
  assert.deepEqual(chrome, RELOADED);
  assert.deepEqual(ours, chrome);
});

test('and one the parent points at another site, whose own iframe is then same-origin with it, as in Chrome', async () => {
  // The grandchild, on the same site as its parent now, is a frame of the child's target, not a
  // target of its own: its console is on the child's session.
  const expected = [...RELOADED.slice(0, 5), 's1 console'];
  const { chrome, ours } = await both(
    side =>
      side.run(
        `const f = document.getElementById('child'); const u = new URL(f.src); u.hostname = '${THIRD_HOST}'; f.src = u.href; 0`
      ),
    expected,
    2
  );
  assert.deepEqual(chrome, expected);
  // The grandchild loads the probe itself: what it logged before its load event is kept by that
  // probe and taken over by the child's, so none of it is missed.
  assert.deepEqual(ours, chrome);
});

test('an iframe back on its parent origin is detached and a frame of the parent again, with the same id', async () => {
  assert.ok(env);
  const url = fixtureUrl(env, 'frames/frame-child.html');
  const expected = [
    'root Target.detachedFromTarget s1',
    'root Page.frameAttached child',
    'root Page.frameNavigated child',
  ];
  const { chrome, ours } = await both(
    side => side.run(`document.getElementById('child').src = ${JSON.stringify(url)}; 0`),
    expected
  );
  assert.deepEqual(chrome, expected);
  // Unlike Chrome, which drops the grandchild's session with its parent's without a word, ours
  // detaches it first, on the child's session, as on any other navigation of the child.
  assert.deepEqual(ours, ['s1 Target.detachedFromTarget s2', ...chrome]);
});

test('a removed iframe is detached from the inside out, as in Chrome', async () => {
  const expected = ['s1 Target.detachedFromTarget s2', 'root Target.detachedFromTarget s1'];
  const { chrome, ours } = await both(side => side.run("document.getElementById('child').remove(); 0"), expected);
  assert.deepEqual(chrome, expected);
  assert.deepEqual(ours, chrome);
});

/** What the frontend reads of the grandchild's target, on its session and on the child's. */
async function grandchild(side: Side) {
  const all = await side.events();
  const attached = all.find(e => e.sessionId === side.child && e.method === 'Target.attachedToTarget')?.params;
  const session = String(get(attached, 'sessionId'));
  const info = get(attached, 'targetInfo');
  const targetId = get(info, 'targetId');
  const name = (id: unknown) =>
    id === side.root ? 'page' : id === side.childTarget ? 'child' : id === targetId ? 'grandchild' : id;
  const frame = get(get(await side.send('Page.getFrameTree', {}, session), 'frameTree'), 'frame');
  const doc = get(await side.send('DOM.getDocument', {}, session), 'root');
  const childDoc = get(await side.send('DOM.getDocument', {}, side.child), 'root');
  const iframe = get(
    await side.send('DOM.querySelector', { nodeId: get(childDoc, 'nodeId'), selector: '#grandchild' }, side.child),
    'nodeId'
  );
  const owner = get(await side.send('DOM.getFrameOwner', { frameId: targetId }, side.child), 'nodeId');
  return {
    targetInfo: {
      targetId: name(targetId),
      type: get(info, 'type'),
      parentId: name(get(info, 'parentId')),
      parentFrameId: name(get(info, 'parentFrameId')),
    },
    frame: { id: name(get(frame, 'id')), parentId: name(get(frame, 'parentId')), origin: get(frame, 'securityOrigin') },
    documentURL: get(doc, 'documentURL'),
    ownerIsIframe: owner !== undefined && owner === iframe,
    console: all
      .filter(
        e =>
          e.method === 'Runtime.consoleAPICalled' &&
          get(get(e.params['args'], '1'), 'value') === get(frame, 'securityOrigin')
      )
      .map(e => (e.sessionId === session ? 'grandchild' : e.sessionId === side.child ? 'child' : 'root')),
    evaluated: get(
      get(await side.send('Runtime.evaluate', { expression: 'window.marker' }, session), 'result'),
      'value'
    ),
  };
}

/** The iframe's own iframe's session, once its main context has been reported on it. */
async function grandchildSession(side: Side, timeout = WAIT_LIMIT): Promise<string> {
  for (const start = Date.now(); ; await new Promise(r => setTimeout(r, 20))) {
    const all = await side.events();
    const session = get(
      all.find(e => e.sessionId === side.child && e.method === 'Target.attachedToTarget')?.params,
      'sessionId'
    );
    const ready = all.some(
      e =>
        e.sessionId === session &&
        e.method === 'Runtime.executionContextCreated' &&
        String(get(get(e.params, 'context'), 'origin')).includes(THIRD_HOST)
    );
    if (typeof session === 'string' && ready) return session;
    if (Date.now() - start > timeout) throw new Error("the iframe's own was not set up");
  }
}

test("a cross-origin iframe's own is a target on its session, end to end, as in Chrome", async () => {
  assert.ok(env);
  const views = [];
  for (const open of [chromeSide, oursSide]) {
    const side = await open(env, { nested: true });
    try {
      await ready(side);
      views.push(await grandchild(side));
    } finally {
      await side.close();
    }
  }
  const [expected, actual] = views;
  assert.deepEqual(actual, expected);
  assert.deepEqual(actual?.targetInfo, {
    targetId: 'grandchild',
    type: 'iframe',
    parentId: 'child',
    parentFrameId: 'child',
  });
  assert.deepEqual(actual?.console, ['grandchild']);
});

// Flaky history (2026-11): under full-suite load this test failed twice, without the s2 lines.
// - On our side: the iframe linked to its parent pings the grandchild after closing its link; the
//   ping (window.postMessage) could be handled before the bye (the link's port), so the grandchild
//   ignored it and never linked again. A product bug, fixed in 939259c (frame-links/child.ts).
// - On Chrome's side, once: never reproduced. The likely cause is this test's timing: s2 was read
//   right after a timed settle, possibly before Chrome had attached and set up the grandchild.
//   grandchildSession now waits for its context instead. That is an inference, not proven.
// If the s2 lines go missing again, on either side, the cause is something else: start from the
// events of the run (which session got what) rather than from these two.
/** The events a same-origin iframe added in a target gives. */
const ADDED = /^Page\.frame(Attached|Navigated)$|^Runtime\.executionContextCreated$/;

test('same-origin iframes in the iframe and in its own are frames of their targets, as in Chrome', async () => {
  assert.ok(env);
  const seen = [];
  for (const open of [chromeSide, oursSide]) {
    const side = await open(env, { nested: true });
    try {
      // The iframe's own is set up (enabled, resumed) once its context is reported on its session;
      // only then do the frames added in it come as events on it. It comes after the iframe's.
      const s2 = await ready(side);
      const from = (await side.events()).length;
      const add = `new Promise(r => { const f = document.createElement('iframe'); f.src = 'frame-child.html';
        f.onload = r; document.body.append(f); }).then(() => 0)`;
      for (const sessionId of [side.child, s2]) {
        await side.send('Runtime.evaluate', { expression: add, awaitPromise: true }, sessionId);
      }
      const added = async () =>
        (await side.events())
          .slice(from)
          .filter(e => ADDED.test(e.method))
          .map(e => `${e.sessionId} ${e.method}`);
      await until(added, lines => new Set(lines).size >= 6, "both added frames' three events");
      // Any other would have come on their sessions before these replies.
      await loaded(side, side.child, s2);
      const names = new Map([
        ['', 'root'],
        [side.child, 's1'],
        [s2, 's2'],
      ]);
      seen.push(
        (await side.events())
          .slice(from)
          .filter(e => ADDED.test(e.method))
          .map(e => {
            const url = get(get(e.params, 'frame'), 'url') ?? get(get(e.params, 'context'), 'origin');
            return `${names.get(e.sessionId) ?? e.sessionId} ${e.method} ${String(url ?? '')
              .replace(/:\d+/, '')
              .replace(/^.*\//, '')}`;
          })
      );
    } finally {
      await side.close();
    }
  }
  // A same-origin iframe's context comes before or after its frameNavigated, in Chrome from run to
  // run: the order is left out.
  const [chrome = [], ours = []] = seen.map(lines => lines.toSorted());
  assert.deepEqual(
    chrome,
    [
      's1 Page.frameAttached ',
      's1 Page.frameNavigated frame-child.html',
      's1 Runtime.executionContextCreated 127.0.0.1',
      's2 Page.frameAttached ',
      's2 Page.frameNavigated frame-child.html',
      's2 Runtime.executionContextCreated oopif.test',
    ].toSorted()
  );
  assert.deepEqual(ours, chrome);
});
