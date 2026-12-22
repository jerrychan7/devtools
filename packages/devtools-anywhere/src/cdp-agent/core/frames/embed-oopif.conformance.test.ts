// Chrome's side of cross-origin <embed>: the document an embed shows from another site is a child
// target as a cross-origin iframe's is, and how such documents sit among the parent's window[i],
// which is all a page has to tell which element a child window belongs to. The reference for
// linking embeds (work/embed-cross-origin.md, Q1 and Q4-Q8). Pages: frame-link-parent.html with
// `owner=embed` (Q1), child-windows.html with child-windows-child.html (the rest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { type Env, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import {
  chromeSide,
  get,
  linkedUrl,
  oursSide,
  type Received,
  type Side,
} from '../../../../test-support/oopif/oopif-sides.ts';
import { fixtureUrl, launchOopif, OopifPage } from '../../../../test-support/oopif/oopif.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launchOopif();
  },
  () => env?.close()
);

/** One message a child sent child-windows.html, and where its source is in window[i] (or -1). */
interface Hello {
  n: string;
  name: string;
  index: number;
}

/** Opens child-windows.html (or `file`) with the query given, its children on 127.0.0.1. */
async function open(query: Record<string, string>, file = 'frames/child-windows.html'): Promise<OopifPage> {
  assert.ok(env);
  const url = new URL(fixtureUrl(env, file));
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  url.searchParams.set('child', fixtureUrl(env, 'frames/child-windows-child.html', '127.0.0.1'));
  return OopifPage.open(env, url.href);
}

/** Two frames drawn: Chrome updates what an embed shows as it updates the layout. */
const DRAWN = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))';

/** The value of `expression` in the page's main frame. */
async function value(page: OopifPage, expression: string, sessionId = page.sessionId): Promise<unknown> {
  const { result, exceptionDetails } = await page.cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId
  );
  assert.equal(exceptionDetails, undefined, expression);
  return result.value;
}

/** Waits until the page has heard `count` hellos and things have settled, and returns them. */
async function hellos(page: OopifPage, count: number): Promise<Hello[]> {
  const start = Date.now();
  while (Number(await value(page, 'hellos.length')) < count) {
    if (Date.now() - start > 10_000) throw new Error(`fewer than ${count} hellos`);
    await new Promise(r => setTimeout(r, 50));
  }
  await page.settle();
  return (await value(page, 'hellos')) as Hello[];
}

/** The child targets attached to the page's own session, in order, as their URLs' `n` (or URL). */
async function childTargets(
  page: OopifPage
): Promise<{ n: string; type: string; targetId: string; parentFrameId: string | undefined }[]> {
  const out = [];
  for (const e of page.cdp.events('Target.attachedToTarget', page.sessionId)) {
    const { targetId, type, parentFrameId } = e.params['targetInfo'] as Protocol.Target.TargetInfo;
    const { targetInfo } = await page.cdp.send('Target.getTargetInfo', { targetId });
    const url = new URL(targetInfo.url);
    out.push({ n: url.searchParams.get('n') ?? url.pathname.split('/').pop() ?? '', type, targetId, parentFrameId });
  }
  return out;
}

/** Every node of a document, shadow roots and frames' documents included, depth first. */
function nodes(node: Protocol.DOM.Node): Protocol.DOM.Node[] {
  return [
    node,
    ...(node.shadowRoots ?? []).flatMap(nodes),
    ...(node.contentDocument ? nodes(node.contentDocument) : []),
    ...(node.children ?? []).flatMap(nodes),
  ];
}

async function documentNodes(page: OopifPage): Promise<Protocol.DOM.Node[]> {
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1, pierce: true }, page.sessionId);
  return nodes(root);
}

const byId = (all: Protocol.DOM.Node[], id: string) => {
  const found = all.find(n => {
    const at = n.attributes?.indexOf('id') ?? -1;
    return at >= 0 && n.attributes?.[at + 1] === id;
  });
  assert.ok(found, `no #${id}`);
  return found;
};

test('chrome: a cross-origin <embed> of a page is a child target, as a cross-origin iframe is (Q1)', async () => {
  assert.ok(env);
  const page = await OopifPage.open(env, linkedUrl(env, { owner: 'embed' }));
  try {
    await page.child('frame-link-child');
    await page.settle();
    const root = page.sessionId;
    const log = page.cdp.log.filter(e => e.sessionId === root);
    const attachedAt = log.findIndex(e => e.method === 'Target.attachedToTarget');
    const attached = log[attachedAt]?.params['targetInfo'] as Protocol.Target.TargetInfo;
    const childTarget = attached.targetId;
    // The frame is first attached in the parent's process, then swapped out for the target.
    assert.equal(attached.type, 'iframe');
    assert.equal(attached.parentFrameId, page.targetId);
    const frameAttachedAt = log.findIndex(
      e => e.method === 'Page.frameAttached' && e.params['frameId'] === childTarget
    );
    assert.ok(frameAttachedAt >= 0 && frameAttachedAt < attachedAt);
    assert.equal(log[frameAttachedAt]?.params['parentFrameId'], page.targetId);
    const detachedAt = log.findIndex(e => e.method === 'Page.frameDetached' && e.params['frameId'] === childTarget);
    assert.ok(detachedAt > attachedAt);
    assert.equal(log[detachedAt]?.params['reason'], 'swap');

    // The EMBED carries the target's id as its frame id, without the document.
    const embed = byId(await documentNodes(page), 'child');
    assert.equal(embed.nodeName, 'EMBED');
    assert.equal(embed.frameId, childTarget);
    assert.equal(embed.contentDocument, undefined);
    const owner = await page.cdp.send('DOM.getFrameOwner', { frameId: childTarget }, root);
    assert.equal(owner.backendNodeId, embed.backendNodeId);
    // The parent's frame tree leaves it out, and the page sees one child window.
    const { frameTree } = await page.cdp.send('Page.getFrameTree', {}, root);
    assert.equal(frameTree.childFrames, undefined);
    assert.equal(await value(page, 'window.length'), 1);
  } finally {
    page.close();
  }
});

// The order of window[i] is that in which Chrome made the frames (Page.frameAttached), which is not the
// document's but depends on how the elements were inserted. An iframe gets its frame as it is inserted;
// objects and embeds get theirs after the next layout, those it laid out in no set order (Chrome 159
// keeps them in a hash set: LocalFrameView::part_update_set_). So the iframes come first when the parser
// (before any layout) or one script inserts them all, and only their order is pinned there. The child
// targets come in another order, that in which the documents' responses do.
for (const [mode, order] of [
  ['parser', null],
  ['task', null],
  // One per task: the order they are inserted in, here the document's.
  ['tasks', ['e0', 'i1', 'o1', 'e1', 'i2']],
] as const) {
  test(`chrome: window[i] holds cross-origin embeds, in the order their frames are made, inserted by ${mode} (Q4)`, async () => {
    // In document order: e0 (embed), i1 (iframe), o1 (object), e1 (embed), i2 (iframe).
    const page = await (mode === 'parser'
      ? open({}, 'frames/child-windows-parsed.html')
      : open({ case: 'order', mode }));
    try {
      const heard = await hellos(page, 5);
      assert.equal(await value(page, 'window.length'), 5);
      // Every child's message comes from one of window[i]: the same object, not just its origin.
      assert.ok(heard.every(h => h.index >= 0));
      const byIndex = [...new Map(heard.map(h => [h.index, h.n])).entries()].sort(([a], [b]) => a - b);
      const windows = byIndex.map(([, n]) => n);
      // Each is a child target, whose id is its frame's.
      const names = new Map((await childTargets(page)).map(t => [t.targetId, t.n]));
      assert.equal(names.size, 5);
      const made = page.cdp.events('Page.frameAttached', page.sessionId);
      assert.deepEqual(
        made.map(e => names.get(String(e.params['frameId']))),
        windows
      );
      if (order) assert.deepEqual(windows, order);
      else {
        assert.deepEqual(windows.slice(0, 2), ['i1', 'i2']);
        assert.deepEqual(windows.slice(2).sort(), ['e0', 'e1', 'o1']);
      }
    } finally {
      page.close();
    }
  });
}

test('chrome: window[i] leaves out frames in a shadow tree, which are frames all the same (Q5)', async () => {
  // i1 and i2 in the document tree; in an open shadow root between them a cross-origin iframe si,
  // a same-origin embed se and a cross-origin embed sx.
  const page = await open({ case: 'shadow' });
  try {
    const heard = await hellos(page, 5);
    assert.equal(await value(page, 'window.length'), 2);
    assert.deepEqual(Object.fromEntries(heard.map(h => [h.n, h.index])), { i1: 0, i2: 1, si: -1, se: -1, sx: -1 });
    assert.equal(
      await value(
        page,
        "Array.from({ length: window.length }, (_, i) => window[i]).includes(document.querySelector('#root > div').shadowRoot.getElementById('si').contentWindow)"
      ),
      false
    );
    // Chrome makes frames of all three: the cross-origin ones are child targets...
    const targets = await childTargets(page);
    assert.deepEqual(targets.map(t => t.n).sort(), ['i1', 'i2', 'si', 'sx']);
    assert.ok(targets.every(t => t.type === 'iframe'));
    const all = await documentNodes(page);
    for (const id of ['si', 'sx']) {
      assert.ok(byId(all, id).frameId, id);
      assert.equal(byId(all, id).contentDocument, undefined, id);
    }
    // ...and the same-origin embed is in the frame tree, its document in the DOM.
    const se = byId(all, 'se');
    assert.ok(se.frameId);
    assert.match(String(se.contentDocument?.documentURL), /child-windows-child\.html\?n=se$/);
    const { frameTree } = await page.cdp.send('Page.getFrameTree', {}, page.sessionId);
    assert.deepEqual(
      frameTree.childFrames?.map(f => f.frame.id),
      [se.frameId]
    );
  } finally {
    page.close();
  }
});

for (const [kind, length, targets] of [
  ['html', 1, ['x']],
  ['image', 0, []],
  ['pdf', 1, ['blank.pdf']],
  ['hidden', 0, []],
  ['empty', 0, []],
  ['fallback', 1, ['o']],
  // Of type image/svg+xml: a frame all the same, of an SVG file or of a page.
  ['svg', 1, ['shape.svg']],
  ['svghtml', 1, ['x']],
] as const) {
  test(`chrome: a single cross-origin embed (${kind}) gives the page ${length} child window(s) (Q6)`, async () => {
    const page = await open({ case: 'single', kind });
    try {
      await hellos(page, ['html', 'fallback', 'svghtml'].includes(kind) ? 1 : 0);
      if (kind === 'pdf') await page.child('blank.pdf');
      if (kind === 'svg') await page.child('shape.svg');
      await value(page, DRAWN);
      await page.settle();
      assert.equal(await value(page, 'window.length'), length);
      const attached = await childTargets(page);
      assert.deepEqual(
        attached.map(t => t.n),
        targets
      );
      assert.ok(attached.every(t => t.type === 'iframe' && t.parentFrameId === page.targetId));
      // A PDF's or an SVG file's window never says hello; the fallback embed's never loads.
      const heard = (await value(page, 'hellos')) as Hello[];
      assert.deepEqual(
        heard.map(h => h.n),
        targets.filter(n => n !== 'blank.pdf' && n !== 'shape.svg')
      );
    } finally {
      page.close();
    }
  });
}

// An embed whose document can no longer load keeps the frame it has: the window may still be its.
for (const change of [
  "x.type = 'image/png'",
  "x.removeAttribute('src')",
  "x.src = 'data:image/png;base64,iVBORw0KGgo='",
  "x.style.display = 'none'",
] as const) {
  test(`chrome: a cross-origin embed keeps its frame after \`${change}\``, async () => {
    const page = await open({ case: 'single', kind: 'html' });
    try {
      await hellos(page, 1);
      const shape = async () => ({
        targets: (await childTargets(page)).map(t => t.targetId),
        detached: page.cdp.events('Target.detachedFromTarget', page.sessionId).length,
        frameId: byId(await documentNodes(page), 'x').frameId,
        length: await value(page, 'window.length'),
      });
      const before = await shape();
      assert.equal(before.length, 1);
      assert.ok(before.frameId);
      await value(page, change);
      await value(page, DRAWN);
      await page.settle();
      assert.deepEqual(await shape(), before);
    } finally {
      page.close();
    }
  });
}

test("chrome: an embed's name names its window, which the parent finds by it; its id finds the element (Q7)", async () => {
  const page = await open({ case: 'single', kind: 'named' });
  try {
    const [hello] = await hellos(page, 1);
    assert.equal(hello?.name, 'foo');
    assert.equal(await value(page, 'window.foo === window[0]'), true);
    assert.equal(await value(page, 'window.bar instanceof HTMLEmbedElement'), true);
  } finally {
    page.close();
  }
});

test("chrome: a cross-origin embed's document request is the parent's, a Document of the embed's frame (Q8)", async () => {
  const page = await open({}, 'frames/child-windows-parsed.html');
  try {
    await hellos(page, 5);
    const requests = (sessionId: string, n: string) =>
      page.cdp
        .events('Network.requestWillBeSent', sessionId)
        .filter(e => (e.params['request'] as { url: string }).url.endsWith(`child-windows-child.html?n=${n}`));
    for (const n of ['e0', 'i1']) {
      const targetId = (await childTargets(page)).find(t => t.n === n)?.targetId;
      const target = page.children.find(c => c.targetId === targetId);
      assert.ok(target);
      const [request, ...more] = requests(page.sessionId, n);
      assert.ok(request, n);
      assert.equal(more.length, 0);
      assert.equal(request.params['type'], 'Document', n);
      assert.equal((request.params['initiator'] as { type: string }).type, 'parser', n);
      assert.equal(request.params['frameId'], target.targetId, n);
      assert.equal(requests(target.sessionId, n).length, 0, n);
    }
  } finally {
    page.close();
  }
});

/**
 * The linked embed as a side's client sees it: its child target, the EMBED node's frame id
 * (that target's) and no content document, and DOM.getFrameOwner naming the EMBED.
 */
async function embedShape(side: Side) {
  const attached = (await side.events()).filter(e => e.method === 'Target.attachedToTarget' && e.sessionId === '');
  const info = Object(get(attached[0]?.params, 'targetInfo'));
  const root = get(await side.send('DOM.getDocument', { depth: -1 }), 'root');
  const all = nodes(root as Protocol.DOM.Node);
  const embed = all.find(n => n.nodeName === 'EMBED');
  assert.ok(embed, 'the EMBED node');
  const owner = await side.send('DOM.getFrameOwner', { frameId: side.childTarget });
  assert.equal(typeof get(owner, 'backendNodeId'), 'number', String(owner));
  return {
    attached: attached.length,
    type: info.type,
    parentFrameId: info.parentFrameId === side.root,
    frameId: embed?.frameId === side.childTarget,
    contentDocument: embed?.contentDocument !== undefined,
    owner: get(owner, 'backendNodeId') === embed?.backendNodeId,
  };
}

test('ours: a cross-origin <embed> linked is a child target, its node a frame owner, as in Chrome', async () => {
  assert.ok(env);
  const shapes = [];
  for (const open of [chromeSide, oursSide]) {
    const side = await open(env, { owner: 'embed' });
    try {
      shapes.push(await embedShape(side));
    } finally {
      await side.close();
    }
  }
  const [expected, actual] = shapes;
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, {
    attached: 1,
    type: 'iframe',
    parentFrameId: true,
    frameId: true,
    contentDocument: false,
    owner: true,
  });
});

/**
 * What a side's client is told of the EMBED, sent without a frame, once its cross-origin document
 * loads: the DOM events about it since `from`, each with whether it carries a frame id and a
 * content document, waiting till one carries the frame id (or 5 s).
 */
async function embedResent(side: Side, from: number) {
  const about = (all: Received[]) =>
    all.slice(from).filter(e => /^DOM\.childNode(Inserted|Removed)$/.test(e.method) && e.sessionId === '');
  let found: Received[] = [];
  for (const start = Date.now(); Date.now() - start < 5000; await new Promise(r => setTimeout(r, 50))) {
    found = about(await side.events());
    if (found.some(e => (get(e.params, 'node') as Protocol.DOM.Node | undefined)?.frameId)) break;
  }
  return found.map(e => {
    const node = get(e.params, 'node') as Protocol.DOM.Node | undefined;
    return node
      ? {
          method: e.method,
          nodeName: node.nodeName,
          frameId: node.frameId !== undefined,
          contentDocument: node.contentDocument !== undefined,
        }
      : { method: e.method };
  });
}

// Chrome sends the element again when its frame is made after it was sent (its src set, or shown),
// as when a frame is swapped for a cross-origin one.
test('ours: an embed sent before its cross-origin document loads is sent again with its frame id, as in Chrome', async () => {
  assert.ok(env);
  const sent = [];
  for (const open of [chromeSide, oursSide]) {
    const side = await open(env, { owner: 'embed', later: true });
    try {
      const root = get(await side.send('DOM.getDocument', { depth: -1 }), 'root') as Protocol.DOM.Node;
      assert.equal(nodes(root).find(n => n.nodeName === 'EMBED')?.frameId, undefined);
      const from = (await side.events()).length;
      await side.run('loadChild()');
      sent.push(await embedResent(side, from));
    } finally {
      await side.close();
    }
  }
  const [expected, actual] = sent;
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, [
    { method: 'DOM.childNodeRemoved' },
    { method: 'DOM.childNodeInserted', nodeName: 'EMBED', frameId: true, contentDocument: false },
  ]);
});
