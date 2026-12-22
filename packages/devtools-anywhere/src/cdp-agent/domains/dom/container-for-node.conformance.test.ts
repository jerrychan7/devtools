// DOM.getContainerForNode, which the Styles pane calls for each @container rule to link the rule to
// its container: which container each side finds for the same element and query, and the errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, []);
    await t.page.evaluate(() => {
      document.body.insertAdjacentHTML(
        'beforeend',
        `<div id=named style="container:foo bar / inline-size;width:200px">
          <div id=sized style="container-type:size;height:50px;width:100px"><span id=deep>x</span></div>
        </div>
        <div id=scroller style="container-type:scroll-state"><p id=in-scroller>y</p></div>
        <div id=anchored style="container-type:anchored"><p id=in-anchored>z</p></div>
        <div id=both-types style="container-type:inline-size scroll-state"><p id=in-both>w</p></div>
        <p id=plain>n</p>
        <div id=vertical style="writing-mode:vertical-rl;container-type:inline-size;height:80px"><i id=in-vertical>v</i></div>
        <div id=host style="container-type:inline-size"><span id=slotted>s</span></div>`
      );
      const host = document.querySelector('#host');
      const shadow = host?.attachShadow({ mode: 'open' });
      if (shadow) shadow.innerHTML = '<div id=in-shadow style="container-type:size;height:20px"><slot></slot></div>';
    });
    for (const side of [t.chrome, t.ours]) await side.send('DOM.enable');
  },
  () => env?.close()
);

const nodeId = async (side: Side, selector: string) => {
  const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
  return (await side.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId;
};

/** The container found, by name and id (ids differ between the sides), or null. */
async function container(side: Side, selector: string, query: object): Promise<string | null> {
  const id = await nodeId(side, selector);
  const { nodeId: found } = await side.send('DOM.getContainerForNode', { nodeId: id, ...query });
  if (!found) return null;
  const { node } = await side.send('DOM.describeNode', { nodeId: found });
  const attrs = node.attributes ?? [];
  return `${node.nodeName}#${attrs[attrs.indexOf('id') + 1] ?? ''}`;
}

test('the container found matches Chrome', async () => {
  const cases: [string, object][] = [
    ['#deep', {}],
    ['#deep', { containerName: 'foo' }],
    ['#deep', { containerName: 'bar' }],
    ['#deep', { containerName: 'nope' }],
    ['#deep', { physicalAxes: 'Horizontal' }],
    ['#deep', { physicalAxes: 'Vertical' }],
    ['#deep', { logicalAxes: 'Inline' }],
    ['#deep', { logicalAxes: 'Block' }],
    ['#deep', { containerName: 'foo', logicalAxes: 'Block' }],
    ['#deep', { containerName: 'foo', physicalAxes: 'Horizontal' }],
    // The element itself is not its own container.
    ['#sized', {}],
    ['#sized', { logicalAxes: 'Inline' }],
    ['#named', {}],
    ['#named', { physicalAxes: 'Horizontal' }],
    ['#plain', {}],
    ['#in-scroller', {}],
    ['#in-scroller', { queriesScrollState: true }],
    ['#in-scroller', { logicalAxes: 'Inline' }],
    ['#in-anchored', { queriesAnchored: true }],
    ['#in-anchored', { queriesScrollState: true }],
    ['#in-both', { queriesScrollState: true, logicalAxes: 'Inline' }],
    ['#in-both', { queriesScrollState: true, logicalAxes: 'Block' }],
    // In a vertical writing mode, the inline axis is the vertical one.
    ['#in-vertical', { physicalAxes: 'Horizontal' }],
    ['#in-vertical', { physicalAxes: 'Vertical' }],
    ['#in-vertical', { logicalAxes: 'Inline' }],
    // A slotted element's container is looked for up the flat tree: its slot's, in the shadow tree.
    ['#slotted', { logicalAxes: 'Block' }],
    ['#slotted', { logicalAxes: 'Inline' }],
    // Values the protocol does not know count as no axis.
    ['#deep', { physicalAxes: 'Bogus' }],
    ['#deep', { logicalAxes: 'Bogus' }],
  ];
  for (const [selector, query] of cases) {
    const label = `${selector} ${JSON.stringify(query)}`;
    assert.equal(await container(t.ours, selector, query), await container(t.chrome, selector, query), label);
  }
});

/** The error a command fails with, or null. */
async function failure(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (e) {
    // Chrome's data ends with the byte offset in its CBOR encoding of the params, which the page does not have.
    return e instanceof Error
      ? e.message
          .replace(/^.*?\): /, '')
          .replace(/^Error: /, '')
          .replace(/ at position \d+$/, '')
      : String(e);
  }
}

test('errors match Chrome', async () => {
  const cases: [string, (side: Side) => Promise<unknown>][] = [
    ['unknown node', s => s.send('DOM.getContainerForNode', { nodeId: 99999 })],
    [
      'document',
      async s => s.send('DOM.getContainerForNode', { nodeId: (await s.send('DOM.getDocument', {})).root.nodeId }),
    ],
    [
      'text node',
      async s => {
        const { node } = await s.send('DOM.describeNode', { nodeId: await nodeId(s, '#plain'), depth: 1 });
        return s.send('DOM.getContainerForNode', { nodeId: node.children?.[0]?.nodeId ?? 0 });
      },
    ],
    ['the root element', async s => s.send('DOM.getContainerForNode', { nodeId: await nodeId(s, 'html') })],
  ];
  for (const [name, run] of cases) {
    assert.equal(await failure(() => run(t.ours)), await failure(() => run(t.chrome)), name);
  }
  // The root element has no container: no error, and no nodeId.
  for (const side of [t.chrome, t.ours])
    assert.deepEqual(await side.send('DOM.getContainerForNode', { nodeId: await nodeId(side, 'html') }), {});
});
