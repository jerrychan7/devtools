// Shadow roots that scripts of same-origin iframes attach, against Chrome's: pushed to the client
// like the top page's, closed ones included, and the iframes in them given a frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import {
  VOLATILE,
  diffSubset,
  launch,
  openPage,
  waitForBoth,
  setUpAndTearDown,
} from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

for (const key of ['nodeId', 'backendNodeId', 'parentId', 'hostId', 'id']) VOLATILE.add(key);

const CHILD = '/packages/devtools-anywhere/test-support/frames/frame-child.html';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, ['DOM.shadowRootPushed', 'Page.frameAttached']);
    await t.page.evaluate(
      src =>
        new Promise(resolve => {
          const frame = Object.assign(document.createElement('iframe'), { id: 'host-frame', src, onload: resolve });
          document.body.append(frame);
        }),
      CHILD
    );
    for (const side of [t.ours, t.chrome]) {
      await side.send('Page.enable');
      await side.send('DOM.getDocument', { depth: -1, pierce: true });
    }
  },
  () => env?.close()
);

const both = async <T>(fn: (side: Side) => Promise<T>) => Promise.all([fn(t.ours), fn(t.chrome)]);

/** Runs `script` in the iframe's window. */
const inFrame = (script: (win: Window) => void) =>
  t.page.evaluate(`(${script.toString()})(document.querySelector('#host-frame').contentWindow)`);

test('a shadow root attached in an iframe to a known host is pushed, closed ones too', async () => {
  await both(side => side.clear());
  await inFrame(win => {
    const doc = win.document;
    doc.querySelector('#child')?.attachShadow({ mode: 'closed' });
    doc.body.attachShadow({ mode: 'open' });
  });
  const [ours, chrome] = await waitForBoth(t, 'DOM.shadowRootPushed', 2);
  assert.deepEqual(diffSubset(ours, chrome), []);
  assert.deepEqual(
    ours.map(e => e.root.shadowRootType),
    ['closed', 'open']
  );
});

test('an iframe in a closed shadow root attached in an iframe gets a frame', async () => {
  await both(side => side.clear());
  await t.page.evaluate(`new Promise(resolve => {
    const doc = document.querySelector('#host-frame').contentDocument;
    const host = doc.createElement('div');
    doc.body.append(host);
    const inner = doc.createElement('iframe');
    inner.name = 'deep';
    inner.srcdoc = '<i>deep</i>';
    inner.onload = resolve;
    host.attachShadow({ mode: 'closed' }).append(inner);
  })`);
  await waitForBoth(t, 'Page.frameAttached');
  const [ours, chrome] = await both(side => side.send('Page.getFrameTree'));
  assert.deepEqual(diffSubset(ours, chrome), []);
  const deep = ours.frameTree.childFrames?.[0]?.childFrames?.[0] satisfies Protocol.Page.FrameTree | undefined;
  assert.equal(deep?.frame.name, 'deep');
});

/**
 * Disables DOM on both sides, runs `whileOff` in the iframe, then follows the tree again; events are
 * cleared first, so whatever the disabled spell pushed is counted.
 */
const offAndOn = async (whileOff: (win: Window) => void) => {
  await both(side => side.clear());
  await both(side => side.send('DOM.disable'));
  await inFrame(whileOff);
  await both(side => side.send('DOM.getDocument', { depth: -1, pierce: true }));
};

test('after DOM.disable the iframe attachShadow is native again and pushes nothing, until getDocument', async () => {
  // The probe's own hook (which records closed roots) stays under ours for good, so "native" here
  // means: no longer the method DOM installed while on.
  await inFrame(win => {
    const w = win as Window & { Element: typeof Element; whileOn?: unknown };
    w.whileOn = w.Element.prototype.attachShadow;
  });
  await offAndOn(win => {
    const doc = win.document;
    const off = Object.assign(doc.createElement('div'), { id: 'off-host' });
    const later = Object.assign(doc.createElement('div'), { id: 'later-host' });
    doc.body.append(off, later);
    const shadowable = win as Window & { Element: typeof Element; whileOn?: unknown };
    if (shadowable.Element.prototype.attachShadow === shadowable.whileOn) throw new Error('not restored');
    off.attachShadow({ mode: 'open' });
  });
  await inFrame(win => win.document.querySelector('#later-host')?.attachShadow({ mode: 'open' }));
  const [ours, chrome] = await waitForBoth(t, 'DOM.shadowRootPushed');
  assert.deepEqual(diffSubset(ours, chrome), []);
  assert.equal(ours.length, 1);
  assert.equal(chrome.length, 1);
});

test('a page wrapper over ours survives disable and getDocument, and each attachment is pushed once', async () => {
  await inFrame(win => {
    const proto = (win as Window & { Element: typeof Element }).Element.prototype;
    const ours = proto.attachShadow;
    proto.attachShadow = function (this: Element, init: ShadowRootInit) {
      return ours.call(this, init);
    };
    (win as Window & { pageWrapper?: unknown }).pageWrapper = proto.attachShadow;
  });
  await offAndOn(win => {
    const doc = win.document;
    doc.body.append(Object.assign(doc.createElement('div'), { id: 'wrapped-host' }));
  });
  await inFrame(win => {
    const w = win as Window & { Element: typeof Element; pageWrapper?: unknown };
    if (w.Element.prototype.attachShadow !== w.pageWrapper) throw new Error('page wrapper lost');
    win.document.querySelector('#wrapped-host')?.attachShadow({ mode: 'open' });
  });
  const [ours, chrome] = await waitForBoth(t, 'DOM.shadowRootPushed');
  assert.deepEqual(diffSubset(ours, chrome), []);
  assert.equal(ours.length, 1);
  assert.equal(chrome.length, 1);
});
