import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { settled, until } from '../../../../test-support/waits.ts';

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

test('inspect mode requests the hovered node and swallows touches', async () => {
  const { root } = await t.ours.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await t.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#app' });
  await t.ours.clear();
  await t.ours.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {} });
  await t.page.hover('#app');
  const requested = await until(
    () => t.ours.events('Overlay.nodeHighlightRequested'),
    events => events.length > 0,
    'Overlay.nodeHighlightRequested'
  );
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
      await settled(p, { sides: [p.chrome], count: 9 });
      await p.page.mouse.click(sx, sy);
      await settled(p, { sides: [p.chrome], count: 9 });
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
