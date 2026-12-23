// The container query overlay against Chrome's: which descendants query a container
// (DOM.getQueryingDescendantsForContainer), and the pixels of Overlay.setShowContainerQueryOverlays
// and of highlightNode's container outline. Chrome has no test method giving this overlay's data
// (getHighlightObjectForTest's config has none), so the drawing is compared by its pixels, in
// opaque colors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { frames as framesOf } from '../../../../test-support/waits.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

const STYLE = `<style>body { margin: 0 } .c { container-type: inline-size; position: absolute; padding: 10px; border: 4px solid #ccc }
  i { display: block; height: 20px; margin: 4px; padding: 2px; background: #eee }
  @container (min-width: 100px) { .q { color: #111 } }
  @container (min-width: 9999px) { .qf { color: #222 } }
  @container inner (min-width: 10px) { .qi { color: #333 } }
  @media screen { @container (width > 50px) { .qm { color: #444 } } }
  @container (min-width: 50px) { @container inner (min-width: 10px) { .qn { color: #555 } } }
  @container style(--k: 1) { .qs { color: #666 } }
  .nest { @container (min-width: 100px) { color: #777 } }
  @container (min-width: 100px) { .qp::before { content: 'x' } }</style>`;

/**
 * A size container with descendants querying it (directly, in @media, nested in another
 * @container, through CSS nesting), querying it in a false condition, querying a named inner
 * container, querying with style() (their parent), not querying, not rendered, querying only
 * through a pseudo-element; a rotated container; an element that is no container, and an inline in it; a container
 * whose shadow tree's elements query it.
 */
const PAGE = `<div id=c1 class=c style="left:10px;top:10px;width:300px">
  <i id=q class=q></i><i id=qf class=qf></i><i id=qm class=qm></i><i id=nest class=nest></i><i id=qp class=qp></i>
  <i id=no></i><i id=hidden class=q style="display:none"></i><div style="display:none"><i id=hc class=q></i></div>
  <i id=dc class=q style="display:contents"></i><i id=vh class=q style="visibility:hidden"></i>
  <div id=inner class=c style="position:static;container-name:inner;width:200px"><i id=qi class=qi></i><i id=qn class=qn></i><i id=q2 class=q></i></div>
  <div id=ks style="--k:1"><i id=qs class=qs></i></div>
</div>
<div id=rot class=c style="left:420px;top:60px;width:200px;transform:rotate(15deg)"><i id=rq class=q></i><i></i></div>
<div id=plain style="position:absolute;left:420px;top:250px;width:200px;padding:6px;border:2px solid #ccc"><i class=q></i><span id=sp>inline</span></div>
<div id=host class=c style="left:10px;top:400px;width:300px"></div>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 800, height: 500, deviceScaleFactor: 1 });
    await t.page.evaluate(
      (style, html) => {
        document.head.insertAdjacentHTML('beforeend', style);
        document.body.insertAdjacentHTML('beforeend', html);
        const root = document.getElementById('host')?.attachShadow({ mode: 'open' });
        if (root)
          root.innerHTML = `<style>i { display: block; height: 20px } @container (min-width: 100px) { .s { color: red } }</style>
            <i id=s class=s></i>`;
      },
      STYLE,
      PAGE
    );
    for (const side of [t.chrome, t.ours]) {
      await side.send('DOM.enable');
      await side.send('CSS.enable');
      await side.send('Overlay.enable');
    }
  },
  () => env?.close()
);

const red = { r: 255, g: 0, b: 0, a: 1 };
const blue = { r: 0, g: 0, b: 255, a: 1 };
const none = { r: 0, g: 0, b: 0, a: 0 };
/** As the frontend sends it (OverlayPersistentHighlighter), in opaque colors. */
const CONFIG: Protocol.Overlay.ContainerQueryContainerHighlightConfig = {
  containerBorder: { color: red, pattern: 'dashed' },
  descendantBorder: { color: blue, pattern: 'dashed' },
};

/** Nodes' ids on a side, by selectors, from one document: each DOM.getDocument gives new ids. */
async function nodeIds(side: Side, selectors: string[]): Promise<number[]> {
  const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
  const ids = [];
  for (const selector of selectors)
    ids.push((await side.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId);
  return ids;
}

const nodeId = async (side: Side, selector: string) => (await nodeIds(side, [selector]))[0] ?? 0;

const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

/** What our overlay drew last, once it drew `count` calls (inspector-overlay.js loads first). */
async function drawn(count: number): Promise<[string, Record<string, unknown>][]> {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
    await frames();
    const calls = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    if (calls.length === count) return calls as [string, Record<string, unknown>][];
  }
  throw new Error(`the overlay did not draw ${count} calls`);
}

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/** The id attributes of nodes, or their names where they have none. */
async function names(side: Side, ids: number[]): Promise<string[]> {
  const out = [];
  for (const id of ids) {
    const { node } = await side.send('DOM.describeNode', { nodeId: id });
    const attrs = node.attributes ?? [];
    const at = attrs.indexOf('id');
    out.push(at >= 0 ? `#${attrs[at + 1]}` : node.nodeName);
  }
  return out;
}

test('DOM.getQueryingDescendantsForContainer lists what Chrome does', async () => {
  for (const selector of ['#c1', '#inner', '#rot', '#plain', '#host', '#ks', '#q', 'body']) {
    const lists = [];
    for (const side of [t.chrome, t.ours]) {
      const { nodeIds } = await side.send('DOM.getQueryingDescendantsForContainer', {
        nodeId: await nodeId(side, selector),
      });
      lists.push(await names(side, nodeIds));
    }
    assert.deepEqual(lists[1], lists[0], selector);
  }
});

test('DOM.getQueryingDescendantsForContainer rejects what Chrome does', async () => {
  const errors = [];
  for (const side of [t.chrome, t.ours]) {
    const { root } = await side.send('DOM.getDocument', { depth: -1 });
    const text = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#c1' }).then(async r => {
      const { node } = await side.send('DOM.describeNode', { nodeId: r.nodeId, depth: 1 });
      return node.children?.find(c => c.nodeType === 3)?.nodeId ?? 0;
    });
    const out = [];
    for (const nodeId of [123456, text, root.nodeId])
      out.push(
        await side.send('DOM.getQueryingDescendantsForContainer', { nodeId }).then(
          () => 'ok',
          (e: Error) => e.message.replace(/^Protocol error \(.*?\): /, '')
        )
      );
    errors.push(out);
  }
  assert.deepEqual(errors[1], errors[0]);
});

/** Each side's screenshot with `show` on, then the page with nothing shown. */
async function compare(show: (side: Side, on: boolean) => Promise<void>, count: number) {
  await show(t.chrome, true);
  await frames();
  const chrome = await shot();
  await show(t.chrome, false);
  await show(t.ours, true);
  await drawn(count);
  const ours = await shot();
  await show(t.ours, false);
  await frames();
  const blank = await shot();
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  return { covered: mismatches(chrome, blank, all), missed: mismatches(chrome, ours, all, 48) };
}

const persistent =
  (selectors: string[], config = CONFIG) =>
  async (side: Side, on: boolean) => {
    const configs = (await nodeIds(side, on ? selectors : [])).map(nodeId => ({
      nodeId,
      containerQueryContainerHighlightConfig: config,
    }));
    await side.send('Overlay.setShowContainerQueryOverlays', { containerQueryHighlightConfigs: configs });
  };

test("the container query overlay looks like Chrome's: the content box, and the querying descendants'", async () => {
  const { covered, missed } = await compare(persistent(['#c1', '#rot', '#plain', '#host']), 4);
  assert.ok(covered > 3000, `Chrome's overlay covers ${covered} pixels`);
  assert.ok(missed < covered / 50, `${missed} of the ${covered} pixels differ`);
});

test('without a descendant border, or a transparent one, only the container is drawn', async () => {
  for (const descendantBorder of [undefined, { color: none }]) {
    const config = { containerBorder: { color: red }, ...(descendantBorder ? { descendantBorder } : {}) };
    const { covered, missed } = await compare(persistent(['#c1'], config), 1);
    assert.ok(covered > 1000, `Chrome's overlay covers ${covered} pixels`);
    assert.ok(missed < covered / 50, `${missed} of the ${covered} pixels differ`);
    await persistent(['#c1'], config)(t.ours, true);
    const [call] = await drawn(1);
    await persistent([])(t.ours, false);
    assert.equal(call?.[0], 'drawContainerQueryHighlight');
    assert.equal('queryingDescendants' in (call?.[1] ?? {}), false);
  }
});

/**
 * Which line styles Blink writes into the config, and whether it then lists the descendants: only
 * rgba(0, 0, 0, 0) is transparent (LineStyle::IsFullyTransparent, inspector_highlight.h:29), the
 * alpha taken in 8 bits by truncation, and a line with no color is (ParseColor,
 * inspector_overlay_agent.cc:129-149). Either way nothing visible is drawn, so this is checked
 * against Blink's code (AppendLineStyleConfig, inspector_highlight.cc:448; include_descendants,
 * :2851), not pixels.
 */
test('line styles are left out of the config as Blink leaves them out', async () => {
  const cases: [Protocol.Overlay.LineStyle, boolean][] = [
    [{ color: { r: 0, g: 0, b: 255, a: 0 } }, true],
    [{ color: { r: 0, g: 0, b: 0, a: 0.003 } }, false],
    [{ color: { r: 0, g: 0, b: 0, a: 0.004 } }, true],
    [{ color: { r: 0, g: 0, b: 0 } }, true],
    [{ color: none }, false],
  ];
  const results = [];
  for (const [style] of cases) {
    await persistent(['#c1'], { containerBorder: style, descendantBorder: style })(t.ours, true);
    const [call] = await drawn(1);
    await persistent([])(t.ours, false);
    const data = call?.[1] ?? {};
    const config = Object(data['containerQueryContainerHighlightConfig']);
    results.push(['queryingDescendants' in data, 'containerBorder' in config, 'descendantBorder' in config]);
  }
  assert.deepEqual(
    results,
    cases.map(([, kept]) => [kept, kept, kept])
  );
});

test("highlightNode's container outline looks like Chrome's", async () => {
  const show = (selector: string) => async (side: Side, on: boolean) => {
    if (!on) {
      await side.send('Overlay.hideHighlight');
      return;
    }
    await side.send('Overlay.highlightNode', {
      nodeId: await nodeId(side, selector),
      highlightConfig: {
        contentColor: none,
        paddingColor: none,
        borderColor: none,
        marginColor: none,
        containerQueryContainerHighlightConfig: { containerBorder: { color: red, pattern: 'dashed' } },
      },
    });
  };
  // A rotated container's dashes differ by antialiasing: its data is compared instead (below).
  for (const selector of ['#c1', '#inner']) {
    const { covered, missed } = await compare(show(selector), 1);
    assert.ok(covered > 500, `${selector}: Chrome's highlight covers ${covered} pixels`);
    assert.ok(missed < covered / 50, `${selector}: ${missed} of the ${covered} pixels differ`);
  }
});

/** A quad as a closed path, as Blink writes one. */
const path = (q: number[]) => ['M', q[0], q[1], 'L', q[2], q[3], 'L', q[4], q[5], 'L', q[6], q[7], 'Z'];

/** Whether two paths are the same within a hundredth of a pixel. */
const samePath = (a: unknown, b: unknown[]) =>
  Array.isArray(a) &&
  a.length === b.length &&
  a.every((v, i) => (typeof v === 'number' ? Math.abs(v - Number(b[i])) < 0.01 : v === b[i]));

test("the data is Blink's: the content boxes of the container and of its querying descendants that have one", async () => {
  for (const selector of ['#c1', '#inner', '#rot']) {
    // Chrome's: the content quads of what it lists (those it gives a box model, which Blink draws).
    const [id] = await nodeIds(t.chrome, [selector]);
    const quad = async (nodeId: number) =>
      t.chrome.send('DOM.getBoxModel', { nodeId }).then(
        ({ model }) => model.content,
        () => null
      );
    const container = await quad(id ?? 0);
    const { nodeIds: listed } = await t.chrome.send('DOM.getQueryingDescendantsForContainer', { nodeId: id ?? 0 });
    const descendants = [];
    for (const nodeId of listed) {
      const q = await quad(nodeId);
      if (q) descendants.push(q);
    }
    for (const highlight of [false, true]) {
      const [ours] = await nodeIds(t.ours, [selector]);
      if (highlight)
        await t.ours.send('Overlay.highlightNode', {
          nodeId: ours ?? 0,
          highlightConfig: { containerQueryContainerHighlightConfig: CONFIG },
        });
      else
        await t.ours.send('Overlay.setShowContainerQueryOverlays', {
          containerQueryHighlightConfigs: [{ nodeId: ours ?? 0, containerQueryContainerHighlightConfig: CONFIG }],
        });
      const [call] = await drawn(1);
      await t.ours.send('Overlay.hideHighlight');
      await t.ours.send('Overlay.setShowContainerQueryOverlays', { containerQueryHighlightConfigs: [] });
      // The highlight's is in its drawHighlight call, as Blink gives it (containerQueryInfo).
      const data: Record<string, unknown> = highlight
        ? ((call?.[1]['containerQueryInfo'] as Record<string, unknown>[] | undefined)?.[0] ?? {})
        : (call?.[1] ?? {});
      assert.ok(container && samePath(data['containerBorder'], path(container)), `${selector}: the container`);
      const drawnDescendants = data['queryingDescendants'];
      assert.ok(Array.isArray(drawnDescendants), selector);
      assert.equal(drawnDescendants.length, descendants.length, selector);
      descendants.forEach((q, i) =>
        assert.ok(
          samePath(Reflect.get(Object(drawnDescendants[i]), 'descendantBorder'), path(q)),
          `${selector}: descendant ${i}`
        )
      );
    }
  }
});

test('nothing is drawn for an element laid out as no box: an inline, a display: contents one', async () => {
  for (const selector of ['#sp', '#dc']) {
    const { covered } = await compare(persistent([selector]), 0);
    assert.equal(covered, 0, `${selector}: Chrome draws nothing`);
    // Drawn with a container first, so that the overlay's code is loaded and nothing is left to wait for.
    const [c1, id] = await nodeIds(t.ours, ['#c1', selector]);
    const show = (nodeId: number) =>
      t.ours.send('Overlay.setShowContainerQueryOverlays', {
        containerQueryHighlightConfigs: [{ nodeId, containerQueryContainerHighlightConfig: CONFIG }],
      });
    await show(c1 ?? 0);
    await drawn(1);
    await show(id ?? 0);
    await frames();
    assert.deepEqual(await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls()), [], selector);
    await t.ours.send('Overlay.setShowContainerQueryOverlays', { containerQueryHighlightConfigs: [] });
  }
});

/** Elements of each kind, `display: inline` where they would not be: inserted for one test, as the audio control's own drawing changes between screenshots. */
const KINDS = `<div id=kinds style="position:absolute;left:420px;top:320px;width:360px">x <img id=k-img style="display:inline;width:20px;height:20px;padding:3px">
  <video id=k-video style="display:inline;width:20px;height:20px;padding:3px"></video><audio id=k-audio controls style="display:inline;width:40px;padding:3px"></audio>
  <canvas id=k-canvas style="display:inline;width:20px;height:20px;padding:3px"></canvas><iframe id=k-iframe style="display:inline;width:20px;height:20px;padding:3px"></iframe>
  <embed id=k-embed style="display:inline;width:20px;height:20px;padding:3px"><object id=k-object style="display:inline;width:20px;height:20px;padding:3px"></object>
  <input id=k-input style="display:inline;width:20px;padding:3px"><select id=k-select style="display:inline;width:30px;padding:3px"></select>
  <textarea id=k-textarea style="display:inline;width:20px;padding:3px"></textarea><button id=k-button style="display:inline;padding:3px">b</button>
  <progress id=k-progress style="display:inline;width:30px;padding:3px"></progress><meter id=k-meter style="display:inline;width:30px;padding:3px"></meter>
  <span id=k-span style="padding:3px">s</span><b id=k-ib style="display:inline-block;padding:3px">ib</b>
  <svg id=k-svg style="display:inline;width:20px;height:20px;padding:3px"><rect id=k-rect width=10 height=10></rect><foreignObject id=k-fo width=10 height=10></foreignObject></svg>
  <math id=k-math style="padding:3px"><mi>x</mi></math></div>`;

test('the overlay is drawn for the same kinds of element as in Chrome', async () => {
  await t.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), KINDS);
  const ids: string[] = await t.page.evaluate(() => [...document.querySelectorAll('#kinds [id]')].map(el => el.id));
  const differ = [];
  for (const id of ids) {
    const blank = await shot();
    await persistent([`#${id}`])(t.chrome, true);
    await frames();
    const chrome = await shot();
    await persistent([])(t.chrome, false);
    // Around the element only, as the audio control's own drawing changes.
    const box = await t.page.evaluate(sel => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r
        ? {
            x: Math.max(0, Math.floor(r.left) - 4),
            y: Math.max(0, Math.floor(r.top) - 4),
            width: Math.ceil(r.width) + 8,
            height: Math.ceil(r.height) + 8,
          }
        : null;
    }, `#${id}`);
    const covered = box && box.width > 8 ? mismatches(chrome, blank, box) : 0;
    await persistent([`#${id}`])(t.ours, true);
    await frames();
    await frames();
    await frames();
    const ours = (await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls())).length;
    await persistent([])(t.ours, false);
    if (covered > 0 !== ours > 0) differ.push(`${id}: Chrome ${covered > 0}, ours ${ours > 0}`);
  }
  await t.page.evaluate(() => document.getElementById('kinds')?.remove());
  assert.deepEqual(differ, []);
});

/**
 * Elements with no style in Blink (no ComputedStyle, ContainerQueriedByElement in
 * inspector_dom_agent.cc:2426) query nothing: a light child of a shadow host that no slot takes,
 * the descendants of a container in a `display: none` subtree (its own `display: none` included),
 * which a style() query, unlike a size query, would still answer. Asked of Chrome first: a page
 * script reading an element's computed style gives it one that Blink keeps, and then lists it.
 */
const UNSTYLED = `<div id=un style="position:absolute;left:0;top:480px;width:300px">
  <div id=u1 class=c><div id=u1h><i id=u1a class=q></i><i id=u1b class=q slot=s></i></div></div>
  <div id=u2 style="--k:1;display:none"><i id=u2a class=qs></i></div>
  <div style="display:none"><div id=u3 style="--k:1"><i id=u3a class=qs></i></div></div></div>`;

test('elements with no style in Blink are not listed, as in Chrome', async () => {
  await t.page.evaluate(html => {
    document.body.insertAdjacentHTML('beforeend', html);
    const root = document.getElementById('u1h')?.attachShadow({ mode: 'open' });
    if (root) root.innerHTML = '<slot name=s></slot>';
  }, UNSTYLED);
  const lists: string[][][] = [[], []];
  for (const [i, side] of [t.chrome, t.ours].entries())
    for (const selector of ['#u1', '#u2', '#u3']) {
      const { nodeIds } = await side.send('DOM.getQueryingDescendantsForContainer', {
        nodeId: await nodeId(side, selector),
      });
      lists[i]?.push(await names(side, nodeIds));
    }
  await t.page.evaluate(() => document.getElementById('un')?.remove());
  assert.deepEqual(lists[1], lists[0]);
});

/**
 * A large container (a body set as one, thousands of descendants) is looked through again for its
 * querying descendants once the page changed, in chunks of a few ms per frame, and one added is
 * drawn once the search is complete. A frame held up longer than an overlay hidden is given up on
 * (200 ms) does not have it looked through all at once: on a machine where that takes as long, each
 * frame's search would hold up the next, for good.
 *
 * What is measured is our own work, by the elements looked at in each frame (the search asks each
 * for its slot), not the main thread's long tasks: those are also the page's own style, layout and
 * drawing, and other processes' taking the processor.
 */
test('looking again for the querying descendants of a large container is spread over frames', async () => {
  await t.page.evaluate(() => {
    const big = document.createElement('div');
    big.id = 'big';
    big.className = 'c';
    big.style.cssText = 'left:0;top:0;width:300px;visibility:hidden';
    big.innerHTML = Array.from({ length: 4000 }, (_, i) => `<p class=${i % 20 ? 'x' : 'q'}><b>s</b></p>`).join('');
    document.body.append(big);
  });
  const [id] = await nodeIds(t.ours, ['#big']);
  const show = (on: boolean) =>
    t.ours.send('Overlay.setShowContainerQueryOverlays', {
      containerQueryHighlightConfigs: on ? [{ nodeId: id ?? 0, containerQueryContainerHighlightConfig: CONFIG }] : [],
    });
  await show(true);
  await drawn(1);
  const { before, after, total, most } = await t.page.evaluate(
    () =>
      new Promise<{ before: number; after: number; total: number; most: number }>(resolve => {
        const big = document.getElementById('big');
        const slot = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot');
        if (!big || !slot) throw new Error('no container, or no assignedSlot');
        const inFrame = new Set<Element>();
        const all = new Set<Element>();
        let most = 0;
        Object.defineProperty(Element.prototype, 'assignedSlot', {
          ...slot,
          get(this: Element) {
            if (this !== big && big.contains(this)) inFrame.add(this);
            return slot.get?.call(this);
          },
        });
        const listed = () => {
          const [call] = window.__devtoolsAnywhereTest.overlay.drawnCalls();
          const list: unknown = Reflect.get(Object(call?.[1]), 'queryingDescendants');
          return Array.isArray(list) ? list.length : -1;
        };
        const before = listed();
        const p = document.createElement('p');
        p.className = 'q';
        big.append(p);
        const start = performance.now();
        let frames = 0;
        // Until the element added is in the list drawn.
        requestAnimationFrame(function frame() {
          for (const el of inFrame) all.add(el);
          most = Math.max(most, inFrame.size);
          inFrame.clear();
          if (listed() <= before && performance.now() - start < 60_000) {
            requestAnimationFrame(frame);
            // A slow frame, before the search and once it is under way.
            if (++frames === 1 || frames === 4) for (const from = performance.now(); performance.now() - from < 300;);
            return;
          }
          Object.defineProperty(Element.prototype, 'assignedSlot', slot);
          resolve({ before, after: listed(), total: all.size, most });
        });
      })
  );
  await show(false);
  await t.page.evaluate(() => document.getElementById('big')?.remove());
  assert.deepEqual([before, after], [200, 201]);
  assert.equal(total, 8001, 'the elements looked at, all told');
  assert.ok(most < 4000, `${most} elements of 8001 were looked at in one frame`);
});

/**
 * Chrome draws the overlay from the layout of each frame (InspectorOverlayAgent::PaintOverlayPage
 * from LocalFrameView's prepaint), so a descendant that comes to query the container, or stops, is
 * drawn or left out on the next frame: added, given a class that queries or losing it, or reached
 * by a rule inserted through the CSSOM (measured in Chrome 159).
 */
test('a descendant that comes to query the container, or stops, is drawn on the next frame as in Chrome', async () => {
  const changes: [string, () => void][] = [
    ['added', () => document.getElementById('c1')?.insertAdjacentHTML('afterbegin', '<i id=added class=q></i>')],
    ['class set', () => document.getElementById('no')?.setAttribute('class', 'q')],
    [
      'rule inserted',
      () => {
        const sheet = [...document.styleSheets].find(s => s.ownerNode?.parentNode === document.head);
        sheet?.insertRule('@container (min-width: 100px) { #no { color: #888 } }', sheet.cssRules.length);
      },
    ],
    ['class removed', () => document.getElementById('q')?.removeAttribute('class')],
  ];
  const restore = () => {
    document.getElementById('added')?.remove();
    document.getElementById('no')?.removeAttribute('class');
    document.getElementById('q')?.setAttribute('class', 'q');
    const sheet = [...document.styleSheets].find(s => s.ownerNode?.parentNode === document.head);
    const at = [...(sheet?.cssRules ?? [])].findIndex(r => r.cssText.includes('#no'));
    if (at >= 0) sheet?.deleteRule(at);
  };
  const differ = [];
  for (const [name, change] of changes) {
    const shots: Pixels[] = [];
    for (const side of [t.chrome, t.ours]) {
      await t.page.evaluate(restore);
      await persistent(['#c1'])(side, true);
      if (side === t.ours) await drawn(1);
      else await frames();
      // Ours lists again no sooner than four times as long as its last search took: within these frames.
      await framesOf(t.page, 6);
      if (side === t.chrome) shots.push(await shot());
      await t.page.evaluate(`(${change.toString()})()`);
      await frames();
      shots.push(await shot());
      await persistent([])(side, false);
      await frames();
    }
    const [before, chrome, ours] = shots as [Pixels, Pixels, Pixels];
    const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
    assert.ok(mismatches(before, chrome, all, 48) > 100, `${name}: Chrome's overlay changed on the next frame`);
    const missed = mismatches(chrome, ours, all, 48);
    if (missed > 20) differ.push(`${name}: ${missed} pixels differ`);
  }
  await t.page.evaluate(restore);
  assert.deepEqual(differ, []);
});
