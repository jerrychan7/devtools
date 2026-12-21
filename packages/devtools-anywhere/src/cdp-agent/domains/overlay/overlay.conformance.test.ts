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
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

/** Boxes drawn by highlightNode: margin, border, padding, content, then the info label. */
const highlightBoxes = () =>
  t.page.evaluate(() =>
    Array.from(
      [
        ...(document.querySelector('[data-devtools-anywhere="overlay"]')?.shadowRoot?.firstElementChild?.children ??
          []),
      ],
      d => {
        const r = d.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height];
      }
    )
  );

const quadRect = (q: number[]) => {
  const [left = 0, top = 0, , , right = 0, bottom = 0] = q;
  return [left, top, right - left, bottom - top];
};

test('highlightNode draws the box model, hideHighlight removes it', async () => {
  const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.box' });
  const { model } = await t.ours.send('DOM.getBoxModel', { nodeId });
  await t.ours.send('Overlay.highlightNode', { nodeId, highlightConfig: {} });
  const boxes = await highlightBoxes();
  assert.deepEqual(boxes.slice(0, 4), [model.margin, model.border, model.padding, model.content].map(quadRect));
  // Chrome has popovers: the <devtools-anywhere> panel is in the top layer, the overlay can take
  // the highest z-index.
  const zIndex = await t.page.evaluate(
    () =>
      (
        document.querySelector('[data-devtools-anywhere="overlay"]')?.shadowRoot
          ?.firstElementChild as HTMLElement | null
      )?.style.zIndex
  );
  assert.equal(zIndex, '2147483647');
  await t.ours.send('Overlay.hideHighlight');
  assert.deepEqual(await highlightBoxes(), []);
});

test('highlightRect and highlightQuad draw one box', async () => {
  await t.ours.send('Overlay.highlightRect', { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(await highlightBoxes(), [[10, 20, 30, 40]]);
  await t.ours.send('Overlay.highlightQuad', { quad: [5, 6, 25, 6, 25, 16, 5, 16] });
  assert.deepEqual(await highlightBoxes(), [[5, 6, 20, 10]]);
  await t.ours.send('Overlay.hideHighlight');
  assert.deepEqual(await highlightBoxes(), []);
});

test('inspect mode swallows the click and requests the clicked node', async () => {
  const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#app' });
  const { node } = await t.ours.send('DOM.describeNode', { nodeId });
  await t.page.evaluate(() => {
    let clicks = 0;
    addEventListener('click', () => (document.body.dataset['clicks'] = String(++clicks)));
  });
  await t.ours.clear();
  await t.ours.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {} });
  await t.page.click('#app');
  assert.deepEqual(await t.ours.events('Overlay.inspectNodeRequested'), [{ backendNodeId: node.backendNodeId }]);
  const clicks = () => t.page.evaluate(() => document.body.dataset['clicks'] ?? '0');
  assert.equal(await clicks(), '0');
  await t.ours.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} });
  await t.page.click('#app');
  assert.equal(await clicks(), '1');
  assert.equal((await t.ours.events('Overlay.inspectNodeRequested')).length, 1);
});

// Chrome's area screenshot tool is not there yet (roadmap): the mode is accepted and inspects nothing.
test('captureAreaScreenshot mode picks no node', async () => {
  await t.ours.clear();
  await t.ours.send('Overlay.setInspectMode', { mode: 'captureAreaScreenshot', highlightConfig: {} });
  await t.page.click('#app');
  assert.deepEqual(await t.ours.events('Overlay.inspectNodeRequested'), []);
  await t.ours.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} });
});

test('highlightNode shows the info label only when showInfo is true', async () => {
  const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.box' });
  await t.ours.send('Overlay.highlightNode', { nodeId, highlightConfig: {} });
  assert.equal((await highlightBoxes()).length, 4);
  await t.ours.send('Overlay.highlightNode', { nodeId, highlightConfig: { showInfo: true } });
  assert.equal((await highlightBoxes()).length, 5);
  await t.ours.send('Overlay.hideHighlight');
});

test('inspect mode requests the hovered node and swallows touches', async () => {
  const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#app' });
  await t.ours.clear();
  await t.ours.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {} });
  await t.page.hover('#app');
  let requested: unknown[] = [];
  for (let i = 0; i < 20 && !requested.length; i++) {
    await new Promise(r => setTimeout(r, 50));
    requested = await t.ours.events('Overlay.nodeHighlightRequested');
  }
  assert.deepEqual(requested, [{ nodeId }]);
  const touch = () =>
    t.page.evaluate(() =>
      ['touchstart', 'touchmove', 'touchend'].map(type => {
        const app = document.getElementById('app');
        const event = new TouchEvent(type, { bubbles: true, cancelable: true });
        app?.dispatchEvent(event);
        return event.defaultPrevented;
      })
    );
  assert.deepEqual(await touch(), [true, true, true]);
  // Nothing derived from the eaten input reaches the page either.
  const derived = () =>
    t.page.evaluate(() =>
      [
        'pointerover',
        'pointerout',
        'pointerenter',
        'pointerleave',
        'mouseenter',
        'mouseleave',
        'dblclick',
        'contextmenu',
        'auxclick',
      ].map(type => {
        const app = document.getElementById('app');
        let seen = false;
        app?.addEventListener(type, () => (seen = true), { once: true });
        app?.dispatchEvent(new MouseEvent(type, { cancelable: true }));
        return seen;
      })
    );
  assert.deepEqual(await derived(), Array(9).fill(false));
  await t.ours.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} });
  assert.deepEqual(await touch(), [false, false, false]);
  assert.deepEqual(await derived(), Array(9).fill(true));
});

test('highlightNode follows a rotated element and labels its layout size', async () => {
  await t.page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="ov-rot" style="position:absolute;left:200px;top:200px;width:60px;height:30px;transform:rotate(45deg)"></div>'
    )
  );
  const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#ov-rot' });
  const { model } = await t.ours.send('DOM.getBoxModel', { nodeId });
  await t.ours.send('Overlay.highlightNode', { nodeId, highlightConfig: { showInfo: true } });
  // Polygon points are relative to their box; shifted back they are viewport points.
  const drawn = await t.page.evaluate(() =>
    Array.from(
      [
        ...(document.querySelector('[data-devtools-anywhere="overlay"]')?.shadowRoot?.firstElementChild?.children ??
          []),
      ] as HTMLElement[],
      d => {
        const r = d.getBoundingClientRect();
        const points = d.querySelector('polygon')?.getAttribute('points');
        return {
          quad: points ? points.split(/[ ,]/).map((n, i) => Number(n) + (i % 2 ? r.top : r.left)) : null,
          text: d.textContent,
        };
      }
    )
  );
  const quads = drawn.flatMap(d => (d.quad ? [d.quad] : []));
  const expected = [model.margin, model.border, model.padding, model.content];
  assert.equal(quads.length, expected.length);
  // A rotated quad is not axis-aligned, so these points differ from any rectangle's.
  quads.forEach((quad, i) => {
    const want = expected[i] ?? [];
    assert.equal(quad.length, want.length);
    quad.forEach((n, j) => assert.ok(Math.abs(n - (want[j] ?? NaN)) < 0.5, `quad ${i} point ${j}: ${n} vs ${want[j]}`));
  });
  assert.notEqual(model.border[1], model.border[3]);
  const info = drawn.find(d => !d.quad);
  assert.match(info?.text ?? '', /60 × 30$/);
  await t.ours.send('Overlay.hideHighlight');
});

test('highlightQuad outlines a rotated quad', async () => {
  await t.ours.send('Overlay.highlightQuad', {
    quad: [20, 10, 40, 30, 20, 50, 0, 30],
    color: { r: 255, g: 0, b: 0, a: 0.5 },
    outlineColor: { r: 0, g: 0, b: 255 },
  });
  const drawn = await t.page.evaluate(() => {
    const div = document.querySelector('[data-devtools-anywhere="overlay"]')?.shadowRoot?.firstElementChild
      ?.firstElementChild as HTMLElement | null;
    const polygon = div?.querySelector('polygon');
    const r = div?.getBoundingClientRect();
    return {
      box: r ? [r.left, r.top, r.width, r.height] : null,
      points: polygon?.getAttribute('points'),
      fill: polygon ? getComputedStyle(polygon).fill : null,
      stroke: polygon ? getComputedStyle(polygon).stroke : null,
    };
  });
  assert.deepEqual(drawn, {
    box: [0, 10, 40, 40],
    points: '20,0 40,20 20,40 0,20',
    fill: 'rgba(255, 0, 0, 0.5)',
    stroke: 'rgb(0, 0, 255)',
  });
  await t.ours.send('Overlay.hideHighlight');
});

// Inspect mode is one of Chrome's inspect tools (SearchingForNodeTool): another tool installed
// after it (a highlight, the title bar) takes the input from it, till a command picks the right
// tool again (hideHighlight, a persistent overlay's list); before Overlay.enable none is installed.
test('inspect mode hands the input to the tool that takes its place, as in Chrome', async () => {
  assert.ok(env);
  const p = await openPage(env, ['Overlay.inspectNodeRequested', 'Overlay.nodeHighlightRequested']);
  try {
    await p.chrome.send('DOM.enable');
    await p.page.evaluate(() => {
      let clicks = 0;
      addEventListener('click', () => (document.body.dataset['clicks'] = String(++clicks)));
    });
    const center = (selector: string) =>
      p.page.evaluate(s => {
        const r = document.querySelector(s)?.getBoundingClientRect();
        return r ? [r.left + r.width / 2, r.top + r.height / 2] : [0, 0];
      }, selector);
    const [ax = 0, ay = 0] = await center('#app');
    const [bx = 0, by = 0] = await center('.box');
    const [sx = 0, sy = 0] = await center('#spec');
    await p.page.evaluate(() => {
      const moves = { pointermove: 0, mousemove: 0 };
      for (const type of ['pointermove', 'mousemove'] as const)
        document.addEventListener(type, () => (document.body.dataset[type] = String(++moves[type])));
    });
    const clicks = () => p.page.evaluate(() => Number(document.body.dataset['clicks'] ?? '0'));
    const moves = () =>
      p.page.evaluate(() => ['pointermove', 'mousemove'].map(type => Number(document.body.dataset[type] ?? '0')));
    /**
     * What a move over two nodes and a click do: whether the page sees the first move, hover
     * requests, an inspect request, the page's click.
     */
    const probe = async (side: Side) => {
      await side.clear();
      const before = await clicks();
      const moved = await moves();
      await p.page.mouse.move(ax, ay);
      const first = (await moves()).map((n, i) => n > (moved[i] ?? 0)).join('/');
      await p.page.mouse.move(bx, by, { steps: 2 });
      await new Promise(r => setTimeout(r, 150));
      await p.page.mouse.click(sx, sy);
      await new Promise(r => setTimeout(r, 150));
      const hovers = (await side.events('Overlay.nodeHighlightRequested')).length > 0;
      const inspects = (await side.events('Overlay.inspectNodeRequested')).length > 0;
      return `move ${first} hover ${hovers} inspect ${inspects} click ${(await clicks()) > before}`;
    };
    const config = { highlightConfig: {} };
    const wcoConfig = { showCSS: false, selectedPlatform: 'Windows', themeColor: '#ff0000' };
    const steps = async (side: Side) => {
      const { root } = await side.send('DOM.getDocument', { depth: 0 });
      const { nodeId } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#spec' });
      const out: string[] = [];
      const step = async (name: string, run: () => Promise<unknown>) => {
        const result = await run().then(
          () => '',
          (e: Error) => ` (${e.message.replace(/^.*?\): /, '')})`
        );
        out.push(`${name}${result}: ${await probe(side)}`);
      };
      await side.send('Overlay.enable');
      await step('inspect', () => side.send('Overlay.setInspectMode', { mode: 'searchForNode', ...config }));
      await step('highlightNode', () => side.send('Overlay.highlightNode', { nodeId, ...config }));
      await step('hideHighlight', () => side.send('Overlay.hideHighlight'));
      await step('highlightRect', () => side.send('Overlay.highlightRect', { x: 0, y: 0, width: 5, height: 5 }));
      await step('hideHighlight again', () => side.send('Overlay.hideHighlight'));
      await step('title bar', () =>
        side.send('Overlay.setShowWindowControlsOverlay', { windowControlsOverlayConfig: wcoConfig })
      );
      await step('grid list', () => side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] }));
      await step('title bar again', () =>
        side.send('Overlay.setShowWindowControlsOverlay', { windowControlsOverlayConfig: wcoConfig })
      );
      await step('no title bar', () => side.send('Overlay.setShowWindowControlsOverlay', {}));
      await step('disable', () => side.send('Overlay.disable'));
      await step('inspect while disabled', () =>
        side.send('Overlay.setInspectMode', { mode: 'searchForNode', ...config })
      );
      await step('enable', () => side.send('Overlay.enable'));
      await step('grid list once enabled', () =>
        side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] })
      );
      await step('no inspect', () => side.send('Overlay.setInspectMode', { mode: 'none', ...config }));
      await side.send('Overlay.disable');
      return out;
    };
    const chrome = await steps(p.chrome);
    const ours = await steps(p.ours);
    assert.deepEqual(ours, chrome);
  } finally {
    await p.page.close();
  }
});
