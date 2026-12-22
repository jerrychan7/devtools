import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import type { CDPSession } from 'puppeteer-core';
import { launch, setUpAndTearDown } from '../../../../../test-support/conformance.ts';
import type { Env, TestPage } from '../../../../../test-support/conformance.ts';
import { openAxPage, setBody } from '../../../../../test-support/accessibility.ts';
import { settled, until } from '../../../../../test-support/waits.ts';

let env: Env | undefined;
let t: TestPage;
/** A Chrome session of its own, whose nodesUpdated events are kept in `chromeEvents`. */
let chrome: CDPSession;
const chromeEvents: Protocol.Accessibility.NodesUpdatedEvent[] = [];
/** Another session of Chrome's, only told of `#w`, for `fence`; ours is `window.__fence`. */
let watcher: CDPSession;
const watched: Protocol.Accessibility.NodesUpdatedEvent[] = [];

const FIXTURE = `<div id=a><button id=b>Go</button><p id=c>text</p><span id=d>dd</span></div><p><span id=e>ee</span></p><section><p id=w>w</p></section>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openAxPage(env);
    // openAxPage's session does not keep its events.
    await t.page.evaluate(() => {
      window.__ours = [];
      window.__session.onMessage(m => {
        const msg: { method?: string; params: unknown } = JSON.parse(m);
        if (msg.method) window.__ours.push({ method: msg.method, params: msg.params });
      });
    });
    chrome = await t.page.createCDPSession();
    chrome.on('Accessibility.nodesUpdated', e => chromeEvents.push(e));
    await chrome.send('DOM.getDocument', { depth: -1 });
    // Made after the sessions compared, so told after them.
    watcher = await t.page.createCDPSession();
    watcher.on('Accessibility.nodesUpdated', e => watched.push(e));
    await watcher.send('Accessibility.enable');
    await t.page.evaluate(async base => {
      const session = window.DevtoolsAnywhere.createCdpSession({
        loadAccessibility: () => import(base + '/packages/devtools-anywhere/dist/accessibility.js'),
      });
      const seen: string[] = [];
      session.onMessage(m => {
        if (JSON.parse(m).method === 'Accessibility.nodesUpdated') seen.push(m);
      });
      Reflect.set(window, '__fence', { session, seen });
      await session.call('Accessibility.enable', {});
    }, env.baseUrl);
  },
  () => env?.close()
);

let fences = 0;
/**
 * Waits until both sides have told of a change made now to `#w`, a node only sessions of its own were given:
 * the changes before it have been told by then to the sessions compared.
 */
async function fence() {
  await settled(t, { sides: [t.ours] });
  const { root } = await watcher.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await watcher.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#w' });
  // Not getPartialAXTree, whose nodes nodesUpdated does not report.
  await watcher.send('Accessibility.getAXNodeAndAncestors', { nodeId });
  await t.page.evaluate(async () => {
    const { session } = Reflect.get(window, '__fence') as { session: typeof window.__session };
    const call = (method: string, params: object) => session.call(method, params) as Promise<unknown>;
    const { root } = (await call('DOM.getDocument', { depth: 0 })) as Protocol.DOM.GetDocumentResponse;
    const { nodeId } = (await call('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '#w',
    })) as Protocol.DOM.QuerySelectorResponse;
    await call('Accessibility.getAXNodeAndAncestors', { nodeId });
  });
  const name = `fence${++fences}`;
  await t.page.evaluate(name => document.getElementById('w')?.setAttribute('aria-label', name), name);
  await until(() => JSON.stringify(watched).includes(`"${name}"`), `Chrome's ${name}`);
  await until(
    () =>
      t.page.evaluate(
        name => (Reflect.get(window, '__fence') as { seen: string[] }).seen.some(m => m.includes(`"${name}"`)),
        name
      ),
    `our ${name}`
  );
  // The events sent before a reply have come with it.
  await chrome.send('Animation.getPlaybackRate');
}

/** The backend node id of `#id` on our side and on Chrome's (the same page, the same ids). */
async function backendIds(id: string): Promise<{ ours: number; chrome: number }> {
  const ours = async () => {
    const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await t.ours.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: `#${id}`,
    });
    return (await t.ours.send('DOM.describeNode', { nodeId })).node.backendNodeId;
  };
  const theirs = async () => {
    const { root } = await chrome.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await chrome.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: `#${id}`,
    });
    return (await chrome.send('DOM.describeNode', { nodeId })).node.backendNodeId;
  };
  return { ours: await ours(), chrome: await theirs() };
}

/**
 * Both sides give the client `#b` and its ancestors, and `#a`'s children: the nodes nodesUpdated
 * then reports (the Accessibility pane's commands).
 */
async function giveNodes() {
  const b = await backendIds('b');
  await t.ours.send('Accessibility.getAXNodeAndAncestors', {
    backendNodeId: b.ours,
  });
  await chrome.send('Accessibility.getAXNodeAndAncestors', {
    backendNodeId: b.chrome,
  });
  const a = await backendIds('a');
  await t.ours.send('Accessibility.getChildAXNodes', { id: String(a.ours) });
  const ax = await chrome.send('Accessibility.getPartialAXTree', {
    backendNodeId: a.chrome,
    fetchRelatives: false,
  });
  await chrome.send('Accessibility.getChildAXNodes', {
    id: ax.nodes[0]?.nodeId ?? '',
  });
}

async function fresh() {
  await setBody(t, FIXTURE);
  await Promise.all([t.ours.send('Accessibility.enable'), chrome.send('Accessibility.enable')]);
  await giveNodes();
  await fence();
  await clear();
}

async function clear() {
  chromeEvents.length = 0;
  await t.ours.clear();
}

/** Runs `change` in the page and gives the nodes each side reported, as `role:name`. */
async function after(change: string): Promise<{ ours: string[][]; chrome: string[][] }> {
  await clear();
  await t.page.evaluate(change);
  await fence();
  const label = (e: Protocol.Accessibility.NodesUpdatedEvent) =>
    e.nodes.map(n => `${String(n.role?.value)}:${String(n.name?.value ?? '')}`);
  const ours = (await t.ours.events('Accessibility.nodesUpdated')).map(label);
  return { ours, chrome: chromeEvents.map(label) };
}

/** Our nodes are among Chrome's, which may add a parent whose AXNode did not change. */
function assertAmong(ours: string[][], chrome: string[][], expected: string) {
  assert.ok(ours.flat().includes(expected), `ours: ${JSON.stringify(ours)}`);
  assert.ok(chrome.flat().includes(expected), `chrome: ${JSON.stringify(chrome)}`);
  for (const node of ours.flat()) assert.ok(chrome.flat().includes(node), `${node} not in ${JSON.stringify(chrome)}`);
}

describe('Accessibility.nodesUpdated', () => {
  test('a node given to the client is sent when its name changes', async () => {
    await fresh();
    const { ours, chrome } = await after(`document.getElementById('b').setAttribute('aria-label', 'X')`);
    assert.deepEqual(ours, [['button:X']]);
    assertAmong(ours, chrome, 'button:X');
  });

  test("a parent is sent when its children change, with the new child's id", async () => {
    await fresh();
    const { ours, chrome } = await after(
      `document.getElementById('a').append(Object.assign(document.createElement('h2'), { textContent: 'H' }))`
    );
    assertAmong(ours, chrome, 'generic:');
    const [event] = await t.ours.events('Accessibility.nodesUpdated');
    assert.equal(event?.nodes[0]?.childIds?.length, 4);
  });

  test('a role change is sent', async () => {
    await fresh();
    const { ours, chrome } = await after(
      `const a = document.getElementById('a'); a.setAttribute('aria-label', 'Z'); a.setAttribute('role', 'region')`
    );
    assertAmong(ours, chrome, 'region:Z');
  });

  test('a class that hides a node is seen: its parent is sent, not the node', async () => {
    await fresh();
    const { ours, chrome } = await after(
      `document.head.insertAdjacentHTML('beforeend', '<style>.h{display:none}</style>');
       document.getElementById('b').className = 'h'`
    );
    assertAmong(ours, chrome, 'generic:');
    assert.ok(!ours.flat().some(n => n.startsWith('button')));
    assert.ok(!chrome.flat().some(n => n.startsWith('button')));
  });

  test('the changes of one task come in one event', async () => {
    await fresh();
    const { ours } = await after(`const b = document.getElementById('b');
      b.setAttribute('aria-label', 'L1'); b.setAttribute('aria-label', 'L2')`);
    assert.deepEqual(ours, [['button:L2']]);
  });

  test('a child given by getChildAXNodes is sent', async () => {
    await fresh();
    const { ours, chrome } = await after(`const d = document.getElementById('d');
      d.setAttribute('role', 'note'); d.setAttribute('aria-label', 'Y')`);
    assertAmong(ours, chrome, 'note:Y');
  });

  test('a node not given to the client is not sent', async () => {
    await fresh();
    const { ours, chrome } = await after(`const e = document.getElementById('e');
      e.setAttribute('role', 'note'); e.setAttribute('aria-label', 'Y')`);
    assert.deepEqual(ours, []);
    assert.deepEqual(chrome, []);
  });

  test('getFullAXTree gives no node that is sent', async () => {
    await setBody(t, FIXTURE);
    await Promise.all([t.ours.send('Accessibility.disable'), chrome.send('Accessibility.disable')]);
    await Promise.all([t.ours.send('Accessibility.enable'), chrome.send('Accessibility.enable')]);
    await Promise.all([t.ours.send('Accessibility.getFullAXTree'), chrome.send('Accessibility.getFullAXTree')]);
    const { ours, chrome: theirs } = await after(`document.getElementById('b').setAttribute('aria-label', 'F')`);
    assert.deepEqual(ours, []);
    assert.deepEqual(theirs, []);
  });

  test('nothing is sent after disable, nor for the nodes given before it once enabled again', async () => {
    await fresh();
    await Promise.all([t.ours.send('Accessibility.disable'), chrome.send('Accessibility.disable')]);
    let r = await after(`document.getElementById('b').setAttribute('aria-label', 'D')`);
    assert.deepEqual(r, { ours: [], chrome: [] });
    await Promise.all([t.ours.send('Accessibility.enable'), chrome.send('Accessibility.enable')]);
    r = await after(`document.getElementById('b').setAttribute('aria-label', 'E')`);
    assert.deepEqual(r, { ours: [], chrome: [] });
  });

  test('a command right after a change gives the new tree', async () => {
    await fresh();
    const b = await backendIds('b');
    const name = async () => {
      const { nodes } = await t.ours.send('Accessibility.getPartialAXTree', {
        backendNodeId: b.ours,
        fetchRelatives: false,
      });
      return nodes[0]?.name?.value;
    };
    for (const label of ['N1', 'N2']) {
      await t.page.evaluate(l => document.getElementById('b')?.setAttribute('aria-label', l), label);
      assert.equal(await name(), label);
    }
    // A style change the observer does not see (the CSSOM) still shows in the next command.
    await t.page.evaluate(() => document.head.appendChild(document.createElement('style')));
    await fence();
    await t.page.evaluate(() => [...document.styleSheets].at(-1)?.insertRule('#b { display: none }'));
    const { nodes } = await t.ours.send('Accessibility.getPartialAXTree', {
      backendNodeId: b.ours,
      fetchRelatives: false,
    });
    assert.equal(nodes[0]?.ignored, true);
  });
});
