// askChild, the agent's own commands to an iframe's agent (the Input domain's forwarding, the
// Target domain's questions): what the iframe's agent answered, its error, or one of askChild's
// own when the link closes or the agent does not answer. A stand-in link, bundled for Node.
import { before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { ChildLink, ChildTargets as ChildTargetsType, ParentLink, askChild as AskChild } from './child-targets.ts';

let askChild: typeof AskChild;
let ChildTargets: typeof ChildTargetsType;

before(async () => {
  const bundled = await build({
    entryPoints: [path.join(path.dirname(fileURLToPath(import.meta.url)), 'child-targets.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  });
  const code = bundled.outputFiles[0]?.text ?? '';
  const loaded: { askChild: typeof AskChild; ChildTargets: typeof ChildTargetsType } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  );
  askChild = loaded.askChild;
  ChildTargets = loaded.ChildTargets;
});

/** A link whose iframe agent answers each command with `answer` (nothing if it returns undefined). */
function linkAnswering(answer: (id: unknown) => object | undefined) {
  const messageListeners = new Set<(message: string) => void>();
  const closeListeners = new Set<() => void>();
  const link: ChildLink = {
    owner: {} as Element,
    frameId: 'F',
    send(message) {
      const { id }: { id: unknown } = JSON.parse(message);
      const response = answer(id);
      if (response) queueMicrotask(() => messageListeners.forEach(l => l(JSON.stringify({ id, ...response }))));
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    openSession: () => assert.fail('no session'),
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close: () => closeListeners.forEach(l => l()),
  };
  return link;
}

test('resolves with the result the iframe agent answered', async () => {
  const link = linkAnswering(() => ({ result: { ok: 1 } }));
  assert.deepEqual(await askChild(link, 'Input.insertText', { text: 'a' }, 1000), { ok: 1 });
});

test("rejects with the iframe agent's error as it answered it", async () => {
  const link = linkAnswering(() => ({ error: { code: -32000, message: 'Not supported in the page: x' } }));
  await assert.rejects(askChild(link, 'Input.dispatchKeyEvent', {}, 1000), {
    code: -32000,
    message: 'Not supported in the page: x',
  });
});

test('rejects when the iframe agent does not answer in time', async () => {
  const link = linkAnswering(() => undefined);
  await assert.rejects(askChild(link, 'Input.dispatchMouseEvent', {}, 10), { code: -32000 });
});

test('rejects when the link closes before the answer', async () => {
  const link = linkAnswering(() => undefined);
  const asked = askChild(link, 'Input.dispatchMouseEvent', {}, 1000);
  link.close();
  await assert.rejects(asked, { code: -32000 });
});

test('rejects on a link closed already, without asking', async () => {
  const link = linkAnswering(() => assert.fail('asked a closed link'));
  link.onClose = listener => {
    listener();
    return () => {};
  };
  await assert.rejects(askChild(link, 'Input.dispatchMouseEvent', {}, 1000), { code: -32000 });
});

test("a merged frame's link is found by linkOf, but is no child target, till it closes", () => {
  const targets = new ChildTargets();
  const link = linkAnswering(() => undefined);
  const told: ChildLink[] = [];
  targets.onChild(child => told.push(child));
  targets.addMerged(link);
  assert.deepEqual(targets.linkOf(link.owner), { link, merged: true });
  assert.deepEqual([...targets.children()], []);
  assert.deepEqual(told, []);
  link.close();
  assert.equal(targets.linkOf(link.owner), undefined);
});

test('the link to the parent tells whether it merges this page into the parent', () => {
  const targets = new ChildTargets();
  const closes = new Set<() => void>();
  const parent: ParentLink = {
    frameId: 'F',
    parentFrameId: 'P',
    parentTargetId: 'T',
    send: () => {},
    onMessage: () => () => {},
    onSession: () => () => {},
    onClose(listener) {
      closes.add(listener);
      return () => closes.delete(listener);
    },
    close: () => closes.forEach(l => l()),
  };
  targets.setParent(parent, { merged: true });
  assert.equal(targets.parentMerged, true);
  parent.close();
  assert.equal(targets.parent, undefined);
  assert.equal(targets.parentMerged, false);
  targets.setParent(parent);
  assert.equal(targets.parentMerged, false);
});

/** Targets with one, its iframe's link closed (`leave`), its end recorded; timers are the test's. */
function between() {
  const targets = new ChildTargets();
  const link = linkAnswering(() => undefined);
  const owner = Object.assign(new EventTarget(), { isConnected: true }) as unknown as Element;
  Object.assign(link, { owner });
  let ended = 0;
  targets.onGone(() => ended++);
  targets.addChild(link);
  return {
    targets,
    owner,
    leave: () => link.close(),
    load: () => owner.dispatchEvent(new Event('load')),
    ended: () => ended,
  };
}

/** Runs `body` with setTimeout's clock in the test's hands. */
const timed = (body: (tick: (ms: number) => void) => void) => () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    body(ms => mock.timers.tick(ms));
  } finally {
    mock.timers.reset();
  }
};
const LONG = 3_600_000;

for (const first of ['the old link closes', 'the next document is expected'])
  test(
    `a target waits for an expected agent with no limit, ${first} first; then as before once it is not coming`,
    timed(tick => {
      const { targets, owner, leave, load, ended } = between();
      if (first === 'the old link closes') leave();
      targets.expect(owner, 1);
      if (first !== 'the old link closes') leave();
      tick(LONG);
      load();
      tick(LONG);
      assert.equal(ended(), 0);
      // The bundle failed to load: the document has loaded, and no agent will come.
      targets.unexpect(owner, 1, true);
      tick(1999);
      assert.equal(ended(), 0);
      tick(1);
      assert.equal(ended(), 1);
    })
  );

test(
  'an expected document that leaves gives the next one the time a link leaves it',
  timed(tick => {
    const { targets, owner, leave, load, ended } = between();
    leave();
    targets.expect(owner, 1);
    tick(LONG);
    targets.unexpect(owner, 1, false);
    tick(9999);
    assert.equal(ended(), 0);
    load();
    tick(2000);
    assert.equal(ended(), 1);
  })
);

test(
  'an expected document that leaves after the next one is expected does not end the wait for it',
  timed(tick => {
    const { targets, owner, leave, ended } = between();
    leave();
    targets.expect(owner, 1);
    targets.expect(owner, 2);
    targets.unexpect(owner, 1, false);
    tick(LONG);
    assert.equal(ended(), 0);
  })
);

test(
  "another document's load ends the wait for one that left without a word",
  timed(tick => {
    const { targets, owner, leave, load, ended } = between();
    leave();
    targets.expect(owner, 1);
    load();
    load();
    tick(2000);
    assert.equal(ended(), 1);
  })
);

test(
  'what was expected before a link does not hold the target once that link closes',
  timed(tick => {
    const { targets, owner, leave, ended } = between();
    leave();
    targets.expect(owner, 1);
    const next = linkAnswering(() => undefined);
    Object.assign(next, { owner });
    targets.addChild(next);
    next.close();
    tick(10_000);
    assert.equal(ended(), 1);
  })
);

test('ending the target ends the wait too', () => {
  const { targets, owner, leave, ended } = between();
  leave();
  targets.expect(owner, 1);
  targets.end(owner);
  assert.equal(ended(), 1);
});
