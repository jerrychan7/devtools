// Box models and content quads against Chrome's at the edges of the layout we follow: nodes
// without a box, slotted nodes scrolled in a shadow tree, !important individual transforms under
// 3D, zoom with fractional offsets in 3D, iframes under zoom and transforms, fixed elements whose
// containing block is no offsetParent, and rotations close to 45°.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

let env: Env | undefined;
let t: TestPage;

const PAGE = `<div id=vis>hello there</div><div style="width:40px;transform:rotate(12deg)"><span id=vis-turned>two lines</span></div><svg width=20 height=20><defs><rect id=in-defs width=5 height=5 /></defs></svg><div id=none style="display:none">x</div><div id=contents style="display:contents">y</div>
<div id=g3-host style="position:relative;margin:10px;width:200px"><div id=g3 style="width:40px;height:20px;transform:rotate(10deg)"></div></div>
<div style="perspective:200px;width:150px;height:80px;margin:20px"><div style="width:60px;height:40px;margin:10px;transform:rotateY(35deg);rotate:10deg !important;translate:5px 3px !important"><span id=g4>text</span></div></div>
<div style="zoom:1.5;perspective:200px;width:150px;height:80px"><div style="padding:3.3px 0 0 7.4px"><div id=g5 style="margin:10.3px 7.4px;width:60.6px;height:30px;transform:rotateY(50deg)"></div></div></div>
<div style="zoom:1.5;perspective:200px;width:150px;height:80px;padding:3.3px 7.4px"><div id=g5b style="margin:10.3px 7.4px;width:60.6px;height:30px;transform:rotateY(50deg)"></div></div>
<div style="transform:rotate(7deg);margin:12.3px 0 0 9.6px;width:300px"><iframe id=g6 style="zoom:1.3;width:120px;height:60px;border:3px solid;padding:1.7px" srcdoc="<body style='margin:3px'><div id='g6-in' style='width:30px;height:12px;margin:2.5px'></div></body>"></iframe></div>
<div style="transform-style:preserve-3d;margin:30px;height:40px"><div id=g7a style="position:fixed;left:10px;top:10px;width:30px;height:20px;transform:rotate(10deg)"></div></div>
<div style="offset-path:path('M0,0 L0,0');margin:30px;height:40px"><div id=g7b style="position:fixed;left:10px;top:10px;width:30px;height:20px;transform:rotate(10deg)"></div></div>
<div style="filter:blur(0);margin:20px;height:60px"><div style="position:relative;margin:15px"><div id=g7c style="position:fixed;zoom:1.5;left:10px;top:10px;width:30px;height:20px;transform:rotate(10deg)"></div></div></div>
<div style="position:relative;transform:rotate(5deg);margin:20px;height:60px"><div style="margin:7px"><div id=g7d style="position:absolute;zoom:2;left:10px;top:5px;width:20px;height:10px;transform:rotate(8deg)"></div></div></div>
<div style="width:120px;margin:40px;transform:rotate(44.7deg)"><span id=g8>some text</span></div>
<p>a <span id=g9 style="padding:4px;margin:7px;border:1px solid">margined inline</span> box</p>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, []);
    await t.page.evaluate(async html => {
      document.body.insertAdjacentHTML('beforeend', html);
      // A slotted node in a shadow tree's scroller: the host is its offsetParent.
      const host = document.getElementById('g3-host');
      const root = host?.attachShadow({ mode: 'open' });
      if (root)
        root.innerHTML =
          '<div id=scroller style="overflow:auto;height:50px"><div style="height:30px"></div><slot></slot><div style="height:200px"></div></div>';
      const scroller = root?.getElementById('scroller');
      if (scroller) scroller.scrollTop = 20;
      const frame = document.getElementById('g6') as HTMLIFrameElement | null;
      if (frame && frame.contentDocument?.readyState !== 'complete')
        await new Promise(r => frame.addEventListener('load', r, { once: true }));
    }, PAGE);
    for (const side of [t.chrome, t.ours]) await side.send('DOM.getDocument', { depth: -1, pierce: true });
  },
  () => env?.close()
);

/** A node's backend id on a side, by its id attribute (in iframes and shadow trees too), or its first child's. */
async function backendId(side: Side, id: string, child = false): Promise<number> {
  const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
  type N = { attributes?: string[]; children?: N[]; contentDocument?: N; shadowRoots?: N[]; backendNodeId: number };
  const find = (n: N): N | undefined => {
    const a = n.attributes ?? [];
    for (let i = 0; i < a.length; i += 2) if (a[i] === 'id' && a[i + 1] === id) return n;
    for (const c of [
      ...(n.shadowRoots ?? []),
      ...(n.children ?? []),
      ...(n.contentDocument ? [n.contentDocument] : []),
    ]) {
      const f = find(c);
      if (f) return f;
    }
    return undefined;
  };
  const node = find(root as N);
  assert.ok(node, id);
  const found = child ? node.children?.[0] : node;
  assert.ok(found, `${id}'s child`);
  return found.backendNodeId;
}

/** What a side answers, or its error message. */
const answer = <T>(promise: Promise<T>): Promise<T | string> =>
  promise.catch((e: unknown) => (e instanceof Error ? e.message.replace(/^.*?: /, '') : String(e)));

const close = (ours: number[], chrome: number[], what: string) => {
  assert.equal(ours.length, chrome.length, what);
  ours.forEach((v, i) => assert.ok(Math.abs(v - (chrome[i] ?? NaN)) <= 0.5, `${what}[${i}]: ${v} vs ${chrome[i]}`));
};

test('a node without a box has no box model nor content quads, as in Chrome', async () => {
  for (const [id, child] of [
    ['none', false],
    ['none', true],
    ['contents', false],
  ] as const) {
    const ask = async (side: Side) => {
      const backendNodeId = await backendId(side, id, child);
      return [
        await answer(side.send('DOM.getBoxModel', { backendNodeId })),
        await answer(side.send('DOM.getContentQuads', { backendNodeId })),
      ];
    };
    const chrome = await ask(t.chrome);
    assert.deepEqual(await ask(t.ours), chrome, `${id}${child ? "'s text" : ''}`);
  }
});

test("a visible text node's box model is its line boxes' bounds, and an SVG element in <defs> has one, as in Chrome", async () => {
  for (const [id, child] of [
    ['vis', true],
    ['vis-turned', true],
    ['in-defs', false],
  ] as const) {
    const ask = async (side: Side) =>
      (await side.send('DOM.getBoxModel', { backendNodeId: await backendId(side, id, child) })).model;
    const chrome = await ask(t.chrome);
    const ours = await ask(t.ours);
    assert.deepEqual([ours.width, ours.height], [chrome.width, chrome.height], id);
    for (const box of ['content', 'padding', 'border', 'margin'] as const)
      close(ours[box], chrome[box], `${id} ${box}`);
  }
});

for (const [id, what, child] of [
  ['g3', 'a slotted element scrolled in its shadow tree', false],
  ['g4', 'text under a 3D rotation with !important individual transforms', true],
  ['g5', "a 3D-rotated element under zoom whose parent flattens its grandparent's perspective", false],
  ['g5b', 'a 3D-rotated element with fractional offsets under a zoomed perspective', false],
  ['g6-in', 'a node in a zoomed iframe under a rotated ancestor, at fractional offsets', false],
  ['g7a', 'a fixed element in a preserve-3d ancestor', false],
  ['g7b', 'a fixed element in an offset-path ancestor', false],
  ['g7c', 'a zoomed fixed element whose containing block is above its offsetParent', false],
  ['g7d', 'an absolute element with its own zoom', false],
  ['g8', 'text rotated close to 45°', true],
  ['g9', 'an inline box, whose margin box leaves out its top and bottom margins', false],
] as const)
  // An offset-path moves its element like a transform, which we do not follow yet (roadmap).
  test(`the quads match Chrome: ${what} (#${id})`, { todo: id === 'g7b' }, async () => {
    // Chrome first: our 3D text measurement leaves it mapping text untransformed until the next frame.
    const ask = async (side: Side) => {
      const backendNodeId = await backendId(side, id, child);
      return {
        model: child ? null : (await side.send('DOM.getBoxModel', { backendNodeId })).model,
        quads: (await side.send('DOM.getContentQuads', { backendNodeId })).quads,
      };
    };
    const chrome = await ask(t.chrome);
    const ours = await ask(t.ours);
    if (chrome.model && ours.model)
      for (const box of ['content', 'padding', 'border', 'margin'] as const)
        close(ours.model[box], chrome.model[box], box);
    assert.equal(ours.quads.length, chrome.quads.length, 'quads');
    ours.quads.forEach((q, i) => close(q, chrome.quads[i] ?? [], 'quad'));
  });
