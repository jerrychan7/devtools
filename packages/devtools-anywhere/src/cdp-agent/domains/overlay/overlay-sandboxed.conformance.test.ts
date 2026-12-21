// The overlay over a sandboxed iframe merged into the page's agent (core/frames/merged-frames.ts), against
// Chrome (test-support/oopif/merged-sides.ts): a node of the iframe highlighted on the page where Chrome
// places it, and inspect mode picking the node under the mouse in the iframe; the persistent overlays
// (grid, flex, container query, scroll snap, isolation) of its nodes and the grid and flex parts of their
// highlight, which Chrome draws on the page in its viewport, past the iframe's edges, unclipped
// (screenshots, Chrome for Testing 159); and how they go with a bad id or the iframe's reload. The iframe's nodes are
// reached by objects of its execution context (Runtime.evaluate there), not through DOM.getDocument,
// whose graft of the iframe's document is the DOM domain's.
import { test } from 'node:test';
import { setUpAndTearDown } from '../../../../test-support/conformance.ts';
import assert from 'node:assert/strict';
import type { Env } from '../../../../../../tests/support/browser.ts';
import { launchOopif } from '../../../../test-support/oopif/oopif.ts';
import {
  chromeSide,
  get,
  type MergedOptions,
  type MergedSide,
  oursSide,
} from '../../../../test-support/oopif/merged-sides.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launchOopif();
  },
  () => env?.close()
);

const DRAWN = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';
/** The drawHighlight calls our highlight's drawing layer drew last, in the page (the test bundle's hook). */
const HIGHLIGHTS = "window.__devtoolsAnywhereTest.overlay.drawnCalls().filter(c => c[0] === 'drawHighlight')";
/**
 * Whether our highlight is shown: its drawing layer holds its iframe, taken out once hidden. (The
 * test hook tells only the calls of the layer that drew last, which a persistent overlay's can be.)
 */
const HIGHLIGHT_SHOWN = 'document.querySelectorAll(\'[data-devtools-anywhere="overlay-highlight-drawing"]\').length';

/** HIGHLIGHT_SHOWN once drawn, or after a while if never (inspector-overlay.js loads first, the iframe's agent answers). */
async function oursHighlightShown(side: MergedSide): Promise<unknown> {
  let shown: unknown = 0;
  for (let i = 0; i < 50 && !shown; i++)
    shown = get(
      get(
        await side.send('Runtime.evaluate', {
          returnByValue: true,
          awaitPromise: true,
          expression: `${DRAWN}.then(() => ${HIGHLIGHT_SHOWN})`,
        }),
        'result'
      ),
      'value'
    );
  return shown;
}

/** Our highlight's drawHighlight data, once drawn (inspector-overlay.js loads first, the iframe's agent answers). */
async function oursHighlight(side: MergedSide): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const reply = await side.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `${DRAWN}.then(() => ${HIGHLIGHTS}[0]?.[1] ?? null)`,
    });
    const value = get(get(reply, 'result'), 'value');
    if (value && typeof value === 'object') return { ...value };
  }
  throw new Error('our overlay drew no highlight');
}

/** The quads of a drawHighlight call's paths, margin first (Blink lists content first). */
const pathQuads = (data: unknown): number[][] => {
  const paths = get(data, 'paths');
  return (Array.isArray(paths) ? paths : [])
    .map(p => {
      const path = get(p, 'path');
      return (Array.isArray(path) ? path : []).filter((v): v is number => typeof v === 'number');
    })
    .reverse();
};

/** The sandboxed frame's latest execution context id. */
async function childContext(side: MergedSide): Promise<unknown> {
  const tree = await side.send('Page.getFrameTree');
  const children = get(get(tree, 'frameTree'), 'childFrames');
  const frameId = get(get(Array.isArray(children) ? children[0] : undefined, 'frame'), 'id');
  const created = (await side.events()).findLast(
    e =>
      e.method === 'Runtime.executionContextCreated' && get(get(e.params['context'], 'auxData'), 'frameId') === frameId
  );
  const id = get(created?.params['context'], 'id');
  assert.ok(id !== undefined, 'the sandboxed frame has an execution context');
  return id;
}

/** One side at a time: a page in a background tab draws no frames, which input waits for. */
async function run<T>(open: (env: Env) => Promise<MergedSide>, act: (side: MergedSide) => Promise<T>): Promise<T> {
  assert.ok(env);
  const side = await open(env);
  try {
    return await act(side);
  } finally {
    await side.close();
  }
}

const ours = oursSide;

/** The object of the iframe's #target, in its context. */
async function targetObject(side: MergedSide): Promise<string> {
  const contextId = await childContext(side);
  const reply = await side.send('Runtime.evaluate', {
    expression: "document.getElementById('target')",
    contextId,
  });
  const objectId = get(get(reply, 'result'), 'objectId');
  assert.equal(typeof objectId, 'string', String(reply));
  return String(objectId);
}

const round = (q: unknown) => (Array.isArray(q) ? q.map(n => Math.round(Number(n))) : q);

test("highlightNode draws a sandboxed iframe's node on the page where Chrome places it", async () => {
  // Chrome's box model of the node is in the page's viewport: one process, one layout.
  const expected = await run(chromeSide, async side => {
    const reply = await side.send('DOM.getBoxModel', { objectId: await targetObject(side) });
    const model = get(reply, 'model');
    return ['margin', 'border', 'padding', 'content'].map(k => round(get(model, k)));
  });
  const actual = await run(ours, async side => {
    await side.send('Overlay.enable');
    const reply = await side.send('Overlay.highlightNode', {
      objectId: await targetObject(side),
      highlightConfig: { contentColor: { r: 1, g: 2, b: 3 } },
    });
    assert.equal(typeof reply, 'object', String(reply));
    const drawn = pathQuads(await oursHighlight(side)).map(round);
    await side.send('Overlay.hideHighlight');
    return drawn;
  });
  assert.deepEqual(actual, expected);
});

test("hideHighlight sent while a sandboxed iframe's node is being highlighted leaves nothing drawn", async () => {
  // Chrome applies overlay commands in order; its overlay is not in the page's DOM, so only ours
  // is looked at. The merged highlight awaits the iframe's agent, and the hide arrives meanwhile.
  const layers = await run(ours, async side => {
    await side.send('Overlay.enable');
    const objectId = await targetObject(side);
    await Promise.all([
      side.send('Overlay.highlightNode', { objectId, highlightConfig: {} }),
      side.send('Overlay.hideHighlight'),
    ]);
    const drawn = await side.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `${DRAWN}.then(() => ${HIGHLIGHT_SHOWN})`,
    });
    return get(get(drawn, 'result'), 'value');
  });
  assert.equal(layers, 0);
});

test("of two highlightNode commands for a sandboxed iframe's nodes sent at once, the later is drawn, as in Chrome", async () => {
  // Chrome applies the commands in order, the later highlight replacing the earlier. Ours awaits the
  // iframe's agent for each: the earlier answered first must not take the later's turn. Its overlay is
  // not in the page's DOM, so only ours is looked at, against the later node's box on the page.
  const { drawn, box } = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid, flex } = await childNodeIds(side, 'grid', 'flex');
    const highlight = (nodeId: number | undefined) =>
      `window.__client.send('Overlay.highlightNode', ${JSON.stringify({ nodeId, highlightConfig: { contentColor: BLUE } })})`;
    const sent = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `Promise.all([${highlight(grid)}, ${highlight(flex)}]).then(replies => replies.filter(r => r.error).length)`,
    });
    assert.equal(get(get(sent, 'result'), 'value'), 0);
    await settle(side);
    // The margin quad's top left corner (the path's first point).
    const layer = (pathQuads(await oursHighlight(side))[0] ?? []).slice(0, 2).map(Math.round);
    const frame = await side.send('Runtime.evaluate', {
      returnByValue: true,
      expression: "(r => [r.left, r.top])(document.getElementById('child').getBoundingClientRect())",
    });
    const node = await side.send('Runtime.evaluate', {
      returnByValue: true,
      contextId: await childContext(side),
      expression: "(r => [r.left, r.top])(document.getElementById('flex').getBoundingClientRect())",
    });
    const [fx = 0, fy = 0] = get(get(frame, 'result'), 'value') as number[];
    const [nx = 0, ny = 0] = get(get(node, 'result'), 'value') as number[];
    await side.send('Overlay.disable');
    return { drawn: layer, box: [Math.round(fx + nx), Math.round(fy + ny)] };
  });
  assert.deepEqual(drawn, box);
});

test("a highlight or title bar sent while a persistent overlay checks a sandboxed iframe's ids stays, as in Chrome", async () => {
  // Chrome applies the commands in order: the persistent overlay's takes the highlight and the title
  // bar away, and a highlight or a title bar sent after it is drawn (each takes the other's place).
  // Ours checks the iframe's ids with its agent first, the later command applied meanwhile: it
  // must stay. Its overlay is not in the page's DOM, so only ours is looked at.
  const layers = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    // The iframe's owner by its object: DOM.getDocument again would take the ids given back.
    const object = await side.send('Runtime.evaluate', { expression: "document.getElementById('child')" });
    const owner = get(
      await side.send('DOM.requestNode', { objectId: get(get(object, 'result'), 'objectId') }),
      'nodeId'
    );
    const later = [
      ['Overlay.highlightNode', { nodeId: owner, highlightConfig: { contentColor: BLUE } }],
      [
        'Overlay.setShowWindowControlsOverlay',
        { windowControlsOverlayConfig: { showCSS: false, selectedPlatform: 'Linux', themeColor: '#1a73e8' } },
      ],
    ] as const;
    const grids = { gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }] };
    const shown = [];
    for (const [i, [method, params]] of later.entries()) {
      // Both dispatched in the same task, so that the second comes before the iframe's agent answers.
      const sent = await side.send('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: `Promise.all([
          window.__client.send('Overlay.setShowGridOverlays', ${JSON.stringify(grids)}),
          window.__client.send(${JSON.stringify(method)}, ${JSON.stringify(params)}),
        ]).then(replies => replies.filter(r => r.error).length)`,
      });
      assert.equal(get(get(sent, 'result'), 'value'), 0, method);
      if (i === 0) {
        // The highlight: its drawing layer.
        shown.push(await oursHighlightShown(side));
      } else {
        const drawn = await side.send('Runtime.evaluate', {
          returnByValue: true,
          awaitPromise: true,
          expression: `${DRAWN}.then(() => document.querySelectorAll('[data-devtools-anywhere="overlay-window-controls"]').length)`,
        });
        shown.push(get(get(drawn, 'result'), 'value'));
      }
      await side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
    }
    await side.send('Overlay.disable');
    return shown;
  });
  assert.deepEqual(layers, [1, 1]);
});

test('inspect mode picks the node clicked in a sandboxed iframe, as in Chrome', async () => {
  const pick = async (side: MergedSide) => {
    await side.send('Overlay.enable');
    const contextId = await childContext(side);
    const rect = async (expression: string, inChild: boolean) =>
      get(
        get(
          await side.send('Runtime.evaluate', {
            expression: `JSON.stringify(${expression}.getBoundingClientRect())`,
            returnByValue: true,
            ...(inChild ? { contextId } : {}),
          }),
          'result'
        ),
        'value'
      );
    const frame = JSON.parse(String(await rect("document.getElementById('child')", false)));
    const node = JSON.parse(String(await rect("document.getElementById('target')", true)));
    const x = Math.round(frame.left + node.left + 5);
    const y = Math.round(frame.top + node.top + 5);
    assert.equal(
      typeof (await side.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {} })),
      'object'
    );
    for (const args of [
      { expression: DRAWN, awaitPromise: true, contextId },
      { expression: DRAWN, awaitPromise: true },
    ])
      await side.send('Runtime.evaluate', args);
    const left = { button: 'left', clickCount: 1 };
    for (const [type, extra] of [
      ['mouseMoved', {}],
      ['mousePressed', left],
      ['mouseReleased', left],
    ] as const)
      assert.equal(typeof (await side.send('Input.dispatchMouseEvent', { type, x, y, ...extra })), 'object');
    let requested;
    for (let i = 0; i < 40 && !requested; i++, await new Promise(r => setTimeout(r, 50)))
      requested = (await side.events()).find(e => e.method === 'Overlay.inspectNodeRequested');
    assert.ok(requested, 'Overlay.inspectNodeRequested');
    await side.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} });
    const described = await side.send('DOM.describeNode', { backendNodeId: requested.params['backendNodeId'] });
    const n = get(described, 'node');
    // What the page's document got of the click: nothing, as inspect mode eats it.
    const clicked = await side.send('Runtime.evaluate', {
      expression: "document.getElementById('target').dataset.clicked ?? 'no'",
      returnByValue: true,
      contextId,
    });
    return {
      localName: get(n, 'localName'),
      attributes: get(n, 'attributes'),
      clicked: get(get(clicked, 'result'), 'value'),
    };
  };
  const setUp = async (side: MergedSide) => {
    await side.send('Runtime.evaluate', {
      expression: "document.getElementById('target').onclick = e => (e.target.dataset.clicked = 'yes')",
      contextId: await childContext(side),
    });
    return pick(side);
  };
  const expected = await run(chromeSide, setUp);
  const actual = await run(ours, setUp);
  assert.deepEqual(actual, expected);
  assert.equal(expected.localName, 'p');
});

// Inspect mode goes on under the title bar or a rectangle's highlight, which only take its tool's
// place: in the iframe too, it picks no node till a command picks the right tool again.
test('inspect mode picks no node in a sandboxed iframe under the title bar or a rectangle, and does again once picked, as in Chrome', async () => {
  const steps = async (side: MergedSide) => {
    await side.send('Overlay.enable');
    const contextId = await childContext(side);
    const rect = async (expression: string, inChild: boolean) =>
      JSON.parse(
        String(
          get(
            get(
              await side.send('Runtime.evaluate', {
                expression: `JSON.stringify(${expression}.getBoundingClientRect())`,
                returnByValue: true,
                ...(inChild ? { contextId } : {}),
              }),
              'result'
            ),
            'value'
          )
        )
      );
    const frame = await rect("document.getElementById('child')", false);
    const node = await rect("document.getElementById('target')", true);
    const x = Math.round(frame.left + node.left + 5);
    const y = Math.round(frame.top + node.top + 5);
    /** Whether a click on the iframe's node asks for it. */
    const click = async () => {
      const before = (await side.events()).filter(e => e.method === 'Overlay.inspectNodeRequested').length;
      for (const args of [
        { expression: DRAWN, awaitPromise: true, contextId },
        { expression: DRAWN, awaitPromise: true },
      ])
        await side.send('Runtime.evaluate', args);
      const left = { button: 'left', clickCount: 1 };
      for (const [type, extra] of [
        ['mouseMoved', {}],
        ['mousePressed', left],
        ['mouseReleased', left],
      ] as const)
        await side.send('Input.dispatchMouseEvent', { type, x: x + 1, y, ...extra });
      await side.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await new Promise(r => setTimeout(r, 500));
      return (await side.events()).filter(e => e.method === 'Overlay.inspectNodeRequested').length > before;
    };
    const config = { showCSS: false, selectedPlatform: 'Windows', themeColor: '#1a73e8' };
    await side.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {} });
    const seen = [await click()];
    await side.send('Overlay.setShowWindowControlsOverlay', { windowControlsOverlayConfig: config });
    seen.push(await click());
    await side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
    seen.push(await click());
    await side.send('Overlay.setShowWindowControlsOverlay', {});
    seen.push(await click());
    await side.send('Overlay.setPausedInDebuggerMessage', {});
    seen.push(await click());
    // A rectangle's highlight takes the input from inspect mode too, till hideHighlight picks again.
    await side.send('Overlay.highlightRect', { x: 0, y: 0, width: 5, height: 5 });
    seen.push(await click());
    await side.send('Overlay.hideHighlight');
    seen.push(await click());
    await side.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} });
    return seen;
  };
  const expected = await run(chromeSide, steps);
  const actual = await run(ours, steps);
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, [true, false, true, false, true, false, true]);
});

/** The page with a container of each persistent overlay in its sandboxed iframe (sandboxed-overlays.html). */
const OVERLAYS: MergedOptions = { child: 'sandboxed-overlays.html', viewport: { width: 800, height: 500 } };
const chromeOverlays = (e: Env) => chromeSide(e, OVERLAYS);
const oursOverlays = (e: Env) => oursSide(e, OVERLAYS);

/** Node ids of the iframe's elements, by their id attributes, from one DOM.getDocument (a later one renumbers). */
async function childNodeIds(side: MergedSide, ...ids: string[]): Promise<Record<string, number>> {
  await side.send('DOM.getDocument', { depth: -1, pierce: true });
  const contextId = await childContext(side);
  const out: Record<string, number> = {};
  for (const id of ids) {
    const object = await side.send('Runtime.evaluate', { expression: `document.getElementById('${id}')`, contextId });
    const node = await side.send('DOM.requestNode', { objectId: get(get(object, 'result'), 'objectId') });
    const nodeId = get(node, 'nodeId');
    assert.equal(typeof nodeId, 'number', `${id}: ${String(node)}`);
    out[id] = Number(nodeId);
  }
  return out;
}

const opaque = (r: number, g: number, b: number) => ({ r, g, b, a: 1 });
const RED = opaque(255, 0, 0);
const GREEN = opaque(0, 160, 0);
const BLUE = opaque(0, 0, 255);
const MAGENTA = opaque(255, 0, 255);
const CYAN = opaque(0, 180, 180);
const NONE = { r: 0, g: 0, b: 0, a: 0 };

/** Each persistent overlay of the iframe's containers on, in opaque colors without labels (whose text antialiases). */
async function showAll(side: MergedSide, mask: typeof NONE | null = NONE): Promise<unknown[]> {
  // Chrome draws nothing before Overlay.enable.
  await side.send('Overlay.enable');
  const ids = await childNodeIds(side, 'grid', 'wide', 'flex', 'container', 'snap', 'iso');
  const grid = { gridBorderColor: RED, rowLineColor: RED, columnLineColor: RED, rowGapColor: opaque(255, 200, 200) };
  return [
    await side.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [ids['grid'], ids['wide']].map(nodeId => ({ nodeId, gridHighlightConfig: grid })),
    }),
    await side.send('Overlay.setShowFlexOverlays', {
      flexNodeHighlightConfigs: [
        { nodeId: ids['flex'], flexContainerHighlightConfig: { containerBorder: { color: GREEN } } },
      ],
    }),
    await side.send('Overlay.setShowContainerQueryOverlays', {
      containerQueryHighlightConfigs: [
        {
          nodeId: ids['container'],
          containerQueryContainerHighlightConfig: {
            containerBorder: { color: BLUE },
            descendantBorder: { color: CYAN },
          },
        },
      ],
    }),
    await side.send('Overlay.setShowScrollSnapOverlays', {
      scrollSnapHighlightConfigs: [
        {
          nodeId: ids['snap'],
          scrollSnapContainerHighlightConfig: {
            snapportBorder: { color: MAGENTA },
            snapAreaBorder: { color: GREEN },
            scrollMarginColor: opaque(200, 200, 255),
            scrollPaddingColor: opaque(200, 255, 200),
          },
        },
      ],
    }),
    await side.send('Overlay.setShowIsolatedElements', {
      isolatedElementHighlightConfigs: mask
        ? [{ nodeId: ids['iso'], isolationModeHighlightConfig: { resizerColor: CYAN, maskColor: mask } }]
        : [],
    }),
  ];
}

const settle = (side: MergedSide) =>
  side.send('Runtime.evaluate', { expression: `${DRAWN}.then(() => ${DRAWN})`, awaitPromise: true });

/** What our overlay's drawing layers drew last, in the page (the test bundle's hook). */
async function oursDrawn(side: MergedSide): Promise<[string, Record<string, unknown>][]> {
  const reply = await side.send('Runtime.evaluate', {
    expression: 'window.__devtoolsAnywhereTest.overlay.drawnCalls()',
    returnByValue: true,
  });
  const value = get(get(reply, 'result'), 'value');
  return Array.isArray(value) ? value : [];
}

/** Waits for our overlay to draw `count` calls at least (inspector-overlay.js loads first, the iframe's agent answers). */
async function oursDrawnAtLeast(side: MergedSide, count: number) {
  for (let i = 0; i < 100; i++) {
    await settle(side);
    const calls = await oursDrawn(side);
    if (calls.length >= count) return calls;
  }
  throw new Error(`our overlay drew fewer than ${count} calls`);
}

const shot = async (side: MergedSide): Promise<Pixels> => decodePng(await side.screenshot());

test("a sandboxed iframe's persistent overlays are drawn on the page, past its edges, as Chrome draws them", async () => {
  const none = await run(chromeOverlays, shot);
  const chrome = await run(chromeOverlays, async side => {
    assert.deepEqual(await showAll(side, null), [{}, {}, {}, {}, {}]);
    await settle(side);
    return shot(side);
  });
  const ours = await run(oursOverlays, async side => {
    assert.deepEqual(await showAll(side, null), [{}, {}, {}, {}, {}]);
    await oursDrawnAtLeast(side, 5);
    return shot(side);
  });
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  // Past the iframe's right edge (x 400): #wide's grid, which Chrome does not clip.
  const past = { x: 400, y: 0, width: chrome.width - 400, height: chrome.height };
  assert.ok(mismatches(chrome, none, past) > 100, "Chrome draws #wide's grid past the iframe");
  const covered = mismatches(chrome, none, all);
  const missed = mismatches(chrome, ours, all, 48);
  assert.ok(covered > 2000, `Chrome's overlays cover ${covered} pixels`);
  assert.ok(missed < covered / 50, `${missed} of the ${covered} pixels Chrome's overlays cover differ`);
  // Each container's overlay on its own, so that one missing is not lost among the others' pixels:
  // its box in the iframe (sandboxed-overlays.html), placed by the iframe (at 0, 54), 6px around.
  const boxes = { grid: [20, 10, 160, 80], flex: [220, 10, 150, 60], container: [20, 120, 160, 60] };
  for (const [name, [x = 0, y = 0, w = 0, h = 0]] of Object.entries({
    ...boxes,
    snap: [220, 120, 150, 80],
    wide: [300, 230, 200, 40],
  })) {
    const box = { x: x - 6, y: y + 54 - 6, width: w + 12, height: h + 12 };
    const c = mismatches(chrome, none, box);
    const m = mismatches(chrome, ours, box, 48);
    assert.ok(c > 50 && m < c / 10, `#${name}: ${m} of the ${c} pixels Chrome's overlay covers differ`);
  }
});

/** Only the iframe's #iso isolated, its mask `mask`. */
async function isolate(side: MergedSide, mask: typeof NONE) {
  await side.send('Overlay.enable');
  const { iso } = await childNodeIds(side, 'iso');
  return side.send('Overlay.setShowIsolatedElements', {
    isolatedElementHighlightConfigs: [
      { nodeId: iso, isolationModeHighlightConfig: { resizerColor: CYAN, maskColor: mask } },
    ],
  });
}

/** Waits for our overlay to draw the isolated element, and a frame more for its resizers. */
async function oursMasked(side: MergedSide) {
  for (let i = 0; i < 100; i++) {
    const calls = await oursDrawnAtLeast(side, 1);
    if (calls.some(([name]) => name === 'drawIsolatedElementHighlight')) return settle(side);
  }
  throw new Error('our overlay drew no mask');
}

test("a sandboxed iframe's isolated element masks the whole page and the other overlays, as in Chrome", async () => {
  // With the others: the mask, drawn last, covers them.
  const mask = opaque(40, 40, 40);
  const chrome = await run(chromeOverlays, async side => {
    await showAll(side, mask);
    await settle(side);
    return shot(side);
  });
  const ours = await run(oursOverlays, async side => {
    await showAll(side, mask);
    await oursMasked(side);
    return shot(side);
  });
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  // The mask, all over the page, the iframe's area and beyond it alike.
  for (const [x, y] of [
    [5, 5],
    [790, 490],
    [600, 100],
    [200, 200],
  ] as const)
    for (const [side, pixels] of [
      ['chrome', chrome],
      ['ours', ours],
    ] as const) {
      const i = (y * pixels.width + x) * 4;
      assert.deepEqual(Array.from(pixels.data.slice(i, i + 3)), [40, 40, 40], `${side} at ${x}, ${y}`);
    }
  const missed = mismatches(chrome, ours, all, 48);
  assert.ok(missed < 100, `${missed} pixels differ`);
});

/** Rounded paths and points: Blink's are floats of layout units, ours of the CSSOM. */
const rounded = (value: unknown): unknown =>
  typeof value === 'number'
    ? Math.round(value)
    : Array.isArray(value)
      ? value.map(rounded)
      : typeof value === 'object' && value !== null
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rounded(v)]))
        : value;

const GEOMETRY = ['gridBorder', 'rows', 'columns', 'rowGaps', 'columnGaps'] as const;
const geometry = (grid: unknown) => Object.fromEntries(GEOMETRY.map(key => [key, rounded(get(grid, key))]));

test("a sandboxed iframe's grid overlay is Blink's, in the page's viewport", async () => {
  const config = { gridBorderColor: RED, rowLineColor: RED, columnLineColor: RED };
  const show = async (side: MergedSide) => {
    await side.send('Overlay.enable');
    const { wide } = await childNodeIds(side, 'wide');
    await side.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [{ nodeId: wide, gridHighlightConfig: config }],
    });
    return wide;
  };
  const expected = await run(chromeOverlays, async side => {
    const wide = await show(side);
    const reply = await side.send('Overlay.getGridHighlightObjectsForTest', { nodeIds: [wide] });
    return geometry(get(get(get(reply, 'highlights'), 'gridHighlights'), '0'));
  });
  const actual = await run(oursOverlays, async side => {
    await show(side);
    const [call] = await oursDrawnAtLeast(side, 1);
    assert.equal(call?.[0], 'drawGridHighlight');
    return geometry(call?.[1]);
  });
  assert.deepEqual(actual, expected);
});

test("a bad id among a sandboxed iframe's nodes fails the command and changes nothing, as in Chrome", async () => {
  const act = async (side: MergedSide, drawn: (side: MergedSide) => Promise<unknown>) => {
    await side.send('Overlay.enable');
    const { flex, grid } = await childNodeIds(side, 'flex', 'grid');
    const blank = await shot(side);
    const config = { containerBorder: { color: GREEN } };
    await side.send('Overlay.setShowFlexOverlays', {
      flexNodeHighlightConfigs: [{ nodeId: flex, flexContainerHighlightConfig: config }],
    });
    await drawn(side);
    const before = await shot(side);
    const reply = await side.send('Overlay.setShowFlexOverlays', {
      flexNodeHighlightConfigs: [
        { nodeId: grid, flexContainerHighlightConfig: config },
        { nodeId: 987654, flexContainerHighlightConfig: config },
      ],
    });
    await drawn(side);
    const all = { x: 0, y: 0, width: blank.width, height: blank.height };
    return {
      reply,
      drawn: mismatches(before, blank, all) > 200,
      unchanged: mismatches(await shot(side), before, all, 48) === 0,
    };
  };
  const expected = await run(chromeOverlays, side => act(side, settle));
  const actual = await run(oursOverlays, side => act(side, s => oursDrawnAtLeast(s, 1)));
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, { reply: 'Could not find node with given id', drawn: true, unchanged: true });
});

test("a sandboxed iframe's persistent overlays go when it reloads, as in Chrome", async () => {
  const reload = async (side: MergedSide, drawn: (side: MergedSide) => Promise<unknown>) => {
    const blank = await shot(side);
    await showAll(side, null);
    await drawn(side);
    const shown = await shot(side);
    await side.send('Runtime.evaluate', { expression: 'location.reload()', contextId: await childContext(side) });
    const all = { x: 0, y: 0, width: blank.width, height: blank.height };
    // Until the page shows no overlay again, or for 5s at most.
    let left = Infinity;
    for (let i = 0; i < 50 && left; i++, await new Promise(r => setTimeout(r, 100))) {
      await settle(side);
      left = mismatches(await shot(side), blank, all, 48);
    }
    return { shown: mismatches(shown, blank, all) > 2000, left };
  };
  const expected = await run(chromeOverlays, side => reload(side, settle));
  const actual = await run(oursOverlays, side => reload(side, s => oursDrawnAtLeast(s, 5)));
  assert.deepEqual(expected, { shown: true, left: 0 });
  assert.deepEqual(actual, expected);
});

/**
 * Drops the page's requests to the iframe's agent for overlay data that `filter` (a JS expression of
 * the message's text, `m`) picks, '' for none: the iframe's agent then never answers them.
 */
const unanswered = (side: MergedSide, filter: string) =>
  side.send('Runtime.evaluate', {
    expression: `(() => {
      const proto = MessagePort.prototype;
      proto.__send ??= proto.postMessage;
      proto.postMessage = ${filter ? `function (m, ...rest) { if (typeof m === 'string' && m.includes('mergedHighlights') && (${filter})) return; return proto.__send.call(this, m, ...rest); }` : 'proto.__send'};
    })()`,
  });

test("a sandboxed iframe's agent not answering for its overlays holds up neither the set* commands nor later drawing", async () => {
  // A frame not answering within 1 s is taken as not answering, as elsewhere. Chrome has no such
  // frame: only ours is looked at, by whether the commands settle and the overlay is drawn after.
  const { settled, drawn } = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    const grids = { gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }] };
    // Its ids' check unanswered: the command and the next one, waiting for it, settle anyway.
    await unanswered(side, 'true');
    const sent = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `Promise.race([
        Promise.all([
          window.__client.send('Overlay.setShowGridOverlays', ${JSON.stringify(grids)}),
          window.__client.send('Overlay.setShowFlexOverlays', { flexNodeHighlightConfigs: [] }),
        ]).then(() => true),
        new Promise(r => setTimeout(() => r(false), 5000)),
      ])`,
    });
    // Its ids checked, the request for their data unanswered: once it answers again, they are drawn.
    await unanswered(side, `!m.includes('"strict":true')`);
    assert.deepEqual(await side.send('Overlay.setShowGridOverlays', grids), {});
    await settle(side);
    await unanswered(side, '');
    let calls: [string, Record<string, unknown>][] = [];
    for (let i = 0; i < 40 && !calls.length; i++, await new Promise(r => setTimeout(r, 100)))
      calls = await oursDrawn(side);
    await side.send('Overlay.disable');
    return { settled: get(get(sent, 'result'), 'value'), drawn: calls.map(([name]) => name) };
  });
  assert.deepEqual({ settled, drawn }, { settled: true, drawn: ['drawGridHighlight'] });
});

test("a sandboxed iframe's persistent overlay shown stays drawn while a set* command shows it again", async () => {
  // Chrome draws the overlays of the new list in its next frame, with no frame without them; ours
  // asks the iframe's agent for their data, and must not draw nothing meanwhile. Only ours is looked
  // at: what its drawing layer drew in each of the frames after the command.
  const frames = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    const grids = (color: typeof RED) => ({
      gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: color } }],
    });
    await side.send('Overlay.setShowGridOverlays', grids(RED));
    await oursDrawnAtLeast(side, 1);
    const sampled = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `new Promise(resolve => {
        const seen = [];
        const tick = () => {
          seen.push(window.__devtoolsAnywhereTest.overlay.drawnCalls().length);
          if (seen.length < 20) requestAnimationFrame(tick);
          else resolve(seen);
        };
        window.__client.send('Overlay.setShowGridOverlays', ${JSON.stringify(grids(BLUE))});
        requestAnimationFrame(tick);
      })`,
    });
    await side.send('Overlay.disable');
    return get(get(sampled, 'result'), 'value');
  });
  assert.deepEqual(frames, Array(20).fill(1));
});

test("a sandboxed iframe's overlay of another kind set while a grid's data is asked for stays drawn", async () => {
  // The grid's data is asked for again as soon as it is in: a flex overlay set meanwhile has its
  // data from its check, which that answer, asked without it, must not take away for a frame.
  const frames = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid, flex } = await childNodeIds(side, 'grid', 'flex');
    await side.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }],
    });
    await oursDrawnAtLeast(side, 1);
    // The data's requests and answers held 300 ms, so that one is under way when the check answers.
    await side.send('Runtime.evaluate', {
      expression: `(() => {
        const proto = MessagePort.prototype;
        proto.__send ??= proto.postMessage;
        proto.postMessage = function (m, ...rest) {
          if (typeof m === 'string' && m.includes('mergedHighlights') && !m.includes('"strict":true'))
            return void setTimeout(() => proto.__send.call(this, m, ...rest), 300);
          return proto.__send.call(this, m, ...rest);
        };
      })()`,
    });
    const sampled = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `new Promise(resolve => {
        const seen = [];
        const tick = () => {
          seen.push(window.__devtoolsAnywhereTest.overlay.drawnCalls().length);
          if (seen.length < 90) requestAnimationFrame(tick);
          else resolve(seen);
        };
        window.__client.send('Overlay.setShowFlexOverlays', ${JSON.stringify({
          flexNodeHighlightConfigs: [
            { nodeId: flex, flexContainerHighlightConfig: { containerBorder: { color: BLUE } } },
          ],
        })});
        requestAnimationFrame(tick);
      })`,
    });
    await unanswered(side, '');
    await side.send('Overlay.disable');
    return get(get(sampled, 'result'), 'value') as number[];
  });
  // Once both are drawn, both stay drawn.
  const first = frames.indexOf(2);
  assert.ok(first >= 0, String(frames));
  assert.deepEqual(frames.slice(first), Array(frames.length - first).fill(2));
});

test("a zoomed sandboxed iframe's flex lengths are scaled as Chrome scales them", async () => {
  // Chrome 159, the iframe zoomed 2: the paths, the baselines and an item's base size are in the
  // page's pixels, scaled, while the container's gaps are its computed ones, as they are.
  const opts: MergedOptions = { ...OVERLAYS, zoom: '2' };
  const item = "document.querySelector('#flex > div')";
  const lengths = (container: unknown, flexItem: unknown) => ({
    baselines: (get(get(container, 'lines'), '0') as unknown[]).map(i => get(i, 'baseline')),
    gaps: [get(container, 'mainGap'), get(container, 'crossGap')],
    baseSize: get(flexItem, 'baseSize'),
  });
  const expected = await run(
    e => chromeSide(e, opts),
    async side => {
      const { flex } = await childNodeIds(side, 'flex');
      const c = get(await side.send('Overlay.getHighlightObjectForTest', { nodeId: flex }), 'highlight');
      const object = await side.send('Runtime.evaluate', { expression: item, contextId: await childContext(side) });
      const nodeId = get(
        await side.send('DOM.requestNode', { objectId: get(get(object, 'result'), 'objectId') }),
        'nodeId'
      );
      const i = get(await side.send('Overlay.getHighlightObjectForTest', { nodeId }), 'highlight');
      return lengths(get(get(c, 'flexInfo'), '0'), get(get(i, 'flexItemInfo'), '0'));
    }
  );
  const actual = await run(
    e => oursSide(e, opts),
    async side => {
      const config = {
        // With its cross alignment, which the baselines are given for (as Chrome's test config has).
        flexContainerHighlightConfig: { containerBorder: { color: GREEN }, crossAlignment: { color: BLUE } },
        flexItemHighlightConfig: { baseSizeBox: { fillColor: RED } },
      };
      await side.send('Overlay.enable');
      const { flex } = await childNodeIds(side, 'flex');
      await side.send('Overlay.highlightNode', { nodeId: flex, highlightConfig: config });
      const [c] = await oursDrawnAtLeast(side, 1);
      const object = await side.send('Runtime.evaluate', { expression: item, contextId: await childContext(side) });
      await side.send('Overlay.highlightNode', {
        objectId: get(get(object, 'result'), 'objectId'),
        highlightConfig: config,
      });
      let i;
      for (let k = 0; k < 100 && !get(i?.[1], 'flexItemInfo'); k++) [i] = await oursDrawnAtLeast(side, 1);
      return lengths(get(get(c?.[1], 'flexInfo'), '0'), get(get(i?.[1], 'flexItemInfo'), '0'));
    }
  );
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, { baselines: [120, 120, 120], gaps: [8, 8], baseSize: 60 });
});

test("the grid and flex parts of a sandboxed iframe's node's highlight are Blink's, in the page's viewport", async () => {
  const config = {
    gridHighlightConfig: { gridBorderColor: RED, rowLineColor: RED, columnLineColor: RED },
    flexContainerHighlightConfig: { containerBorder: { color: GREEN } },
  };
  const expected = await run(chromeOverlays, async side => {
    const { grid, flex } = await childNodeIds(side, 'grid', 'flex');
    const g = get(await side.send('Overlay.getHighlightObjectForTest', { nodeId: grid }), 'highlight');
    const f = get(await side.send('Overlay.getHighlightObjectForTest', { nodeId: flex }), 'highlight');
    return {
      grid: geometry(get(get(g, 'gridInfo'), '0')),
      flex: rounded(get(get(get(f, 'flexInfo'), '0'), 'containerBorder')),
    };
  });
  const actual = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid, flex } = await childNodeIds(side, 'grid', 'flex');
    await side.send('Overlay.highlightNode', { nodeId: grid, highlightConfig: config });
    // Chrome's drawHighlight carries the grid as its gridInfo, as ours does.
    const g = get(get(await oursHighlight(side), 'gridInfo'), '0');
    await side.send('Overlay.highlightNode', { nodeId: flex, highlightConfig: config });
    // The flex's highlight replaces the grid's: wait for its flexInfo.
    let f;
    for (let i = 0; i < 100 && !Array.isArray(get(f, 'flexInfo')); i++) f = await oursHighlight(side);
    return { grid: geometry(g), flex: rounded(get(get(get(f, 'flexInfo'), '0'), 'containerBorder')) };
  });
  assert.deepEqual(actual, expected);
});

test("dragging a sandboxed iframe's isolated element's handle resizes it, as in Chrome", async () => {
  const drag = async (side: MergedSide, wait: (side: MergedSide) => Promise<unknown>, cdp: boolean) => {
    await isolate(side, opaque(40, 40, 40));
    await wait(side);
    const contextId = await childContext(side);
    const frame = get(
      get(
        await side.send('Runtime.evaluate', {
          expression: "JSON.stringify(document.getElementById('child').getBoundingClientRect())",
          returnByValue: true,
        }),
        'result'
      ),
      'value'
    );
    const top = Number(JSON.parse(String(frame)).top);
    // The right handle of #iso (20, 220, 60 × 40 in the iframe), 5px past its right edge.
    const y = Math.round(top + 240);
    // `buttons` as a user's mouse has them: the left one held from the press to the release.
    for (const [type, x, buttons] of [
      ['mouseMoved', 85, 0],
      ['mousePressed', 85, 1],
      ['mouseMoved', 105, 1],
      ['mouseMoved', 125, 1],
      ['mouseReleased', 125, 0],
    ] as const)
      // The browser's own input, as a user's mouse, or Input.dispatchMouseEvent, which hands the
      // overlay its input before the iframe under the handle gets it.
      if (cdp) await side.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
      else await side.mouse({ type, x, y, button: 'left', buttons, clickCount: 1 });
    await settle(side);
    const width = await side.send('Runtime.evaluate', {
      expression: "getComputedStyle(document.getElementById('iso')).width",
      returnByValue: true,
      contextId,
    });
    return get(get(width, 'result'), 'value');
  };
  for (const cdp of [false, true]) {
    const expected = await run(chromeOverlays, side => drag(side, settle, cdp));
    const actual = await run(oursOverlays, side => drag(side, oursMasked, cdp));
    assert.equal(expected, '100px');
    assert.equal(actual, expected, cdp ? 'Input.dispatchMouseEvent' : "the browser's own input");
  }
});

test("the iframe's agent draws the persistent overlays its own clients ask for, by its own ids", async () => {
  // Its node ids start from 2^32, which it must not take for another frame's. Shown is told by
  // isolation's resizer elements, which are there without inspector-overlay.js (a page of an
  // opaque origin loads it only with CORS).
  const shown = await run(oursOverlays, async side => {
    const reply = await side.send('Runtime.evaluate', {
      contextId: await childContext(side),
      awaitPromise: true,
      returnByValue: true,
      expression: `new Promise(resolve => {
        const session = DevtoolsAnywhere.createCdpSession();
        const pending = new Map();
        let seq = 0;
        session.onMessage(m => { const p = JSON.parse(m); pending.get(p.id)?.(p.result); });
        const send = (method, params = {}) => new Promise(r => { pending.set(++seq, r); session.dispatch(JSON.stringify({ id: seq, method, params })); });
        const masked = () => !!document.querySelector('[data-devtools-anywhere="overlay-tools"]')?.shadowRoot?.querySelector('[data-resizer]');
        (async () => {
          const { root } = await send('DOM.getDocument');
          const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#iso' });
          // As in Chrome, nothing is drawn before Overlay.enable.
          await send('Overlay.enable');
          await send('Overlay.setShowIsolatedElements', { isolatedElementHighlightConfigs: [{ nodeId, isolationModeHighlightConfig: { maskColor: { r: 0, g: 0, b: 0, a: 0.5 } } }] });
          for (let i = 0; i < 100 && !masked(); i++) await new Promise(r => setTimeout(r, 50));
          resolve({ nodeId, masked: masked() });
        })();
      })`,
    });
    return get(get(reply, 'result'), 'value');
  });
  assert.ok(Number(get(shown, 'nodeId')) >= 2 ** 32, JSON.stringify(shown));
  assert.equal(get(shown, 'masked'), true);
});
// The title bar is the page's: Chrome draws one, over the page. The iframe's agent, which gets the
// command too (which leaves it without a tool till the page's next pick), draws none in the iframe.
test('the title bar is drawn once, on the page, not in a sandboxed iframe, as in Chrome', async () => {
  const config = { showCSS: false, selectedPlatform: 'Windows', themeColor: '#1a73e8' };
  const titleBar = (open: (env: Env) => Promise<MergedSide>) =>
    run(open, async side => {
      await side.send('Overlay.enable');
      await side.send('Overlay.setShowWindowControlsOverlay', { windowControlsOverlayConfig: config });
      for (let i = 0; i < 10; i++) await settle(side);
      return shot(side);
    });
  const chrome = await titleBar(chromeOverlays);
  const ours = await titleBar(oursOverlays);
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  assert.equal(mismatches(chrome, ours, all, 64), 0);
});

test("a highlight of a sandboxed iframe's node that fails leaves no highlight a persistent overlay sent before it took away, as in Chrome", async () => {
  // Chrome applies the commands in order: the persistent overlay's takes the page's highlight away,
  // then the highlight of an id of no node of the iframe fails and draws nothing. Ours checks the
  // iframe's ids with its agent first: the failed highlight must not keep the old one.
  const error = await run(chromeOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    return side.send('Overlay.highlightNode', { nodeId: Number(grid) + 100000, highlightConfig: {} });
  });
  const { replies, layers } = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    const object = await side.send('Runtime.evaluate', { expression: "document.getElementById('child')" });
    const owner = get(
      await side.send('DOM.requestNode', { objectId: get(get(object, 'result'), 'objectId') }),
      'nodeId'
    );
    await side.send('Overlay.highlightNode', { nodeId: owner, highlightConfig: { contentColor: BLUE } });
    const grids = { gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }] };
    const none = { nodeId: Number(grid) + 100000, highlightConfig: {} };
    // Both dispatched in the same task, so that the second comes before the iframe's agent answers.
    const sent = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `Promise.all([
        window.__client.send('Overlay.setShowGridOverlays', ${JSON.stringify(grids)}),
        window.__client.send('Overlay.highlightNode', ${JSON.stringify(none)}),
      ]).then(replies => replies.map(r => r.error?.message ?? null))`,
    });
    const drawn = await side.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `${DRAWN}.then(() => ${HIGHLIGHT_SHOWN})`,
    });
    await side.send('Overlay.disable');
    return { replies: get(get(sent, 'result'), 'value'), layers: get(get(drawn, 'result'), 'value') };
  });
  assert.equal(typeof error, 'string');
  assert.ok(Array.isArray(replies) && replies[0] === null && typeof replies[1] === 'string', JSON.stringify(replies));
  assert.equal(layers, 0);
});

test("a highlight sent after a failed highlight of a sandboxed iframe's node and a persistent overlay stays, as in Chrome", async () => {
  // Chrome applies the commands in order: the failed highlight draws nothing, the persistent
  // overlay's takes the highlight away, then the page's iframe highlighted after both is drawn.
  // Ours checks the iframe's ids with its agent first; the later highlight, sent once the failed
  // one is answered, comes before that check ends and must stay. Only ours is looked at.
  const layers = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    const object = await side.send('Runtime.evaluate', { expression: "document.getElementById('child')" });
    const owner = get(
      await side.send('DOM.requestNode', { objectId: get(get(object, 'result'), 'objectId') }),
      'nodeId'
    );
    const none = { nodeId: Number(grid) + 100000, highlightConfig: {} };
    const grids = { gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }] };
    const later = { nodeId: owner, highlightConfig: { contentColor: BLUE } };
    const sent = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const send = window.__client.send;
        const failed = send('Overlay.highlightNode', ${JSON.stringify(none)});
        const set = send('Overlay.setShowGridOverlays', ${JSON.stringify(grids)});
        const replies = [await failed, await send('Overlay.highlightNode', ${JSON.stringify(later)}), await set];
        return replies.map(r => r.error?.message ?? null);
      })()`,
    });
    const replies = get(get(sent, 'result'), 'value');
    assert.ok(
      Array.isArray(replies) && typeof replies[0] === 'string' && replies[1] === null && replies[2] === null,
      JSON.stringify(replies)
    );
    const drawn = await oursHighlightShown(side);
    await side.send('Overlay.disable');
    return drawn;
  });
  assert.equal(layers, 1);
});

test("two failed highlights of a sandboxed iframe's nodes around a persistent overlay leave nothing shown, as in Chrome", async () => {
  // Chrome in order: the page's iframe highlighted, a highlight that fails, the persistent overlay's
  // set*, which takes the first highlight away, another highlight that fails: nothing is left. Ours
  // checks the ids first; the second failed highlight comes before that check ends. Only ours.
  const layers = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid } = await childNodeIds(side, 'grid');
    const object = await side.send('Runtime.evaluate', { expression: "document.getElementById('child')" });
    const owner = get(
      await side.send('DOM.requestNode', { objectId: get(get(object, 'result'), 'objectId') }),
      'nodeId'
    );
    const none = { nodeId: Number(grid) + 100000, highlightConfig: {} };
    const grids = { gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }] };
    await side.send('Overlay.highlightNode', { nodeId: owner, highlightConfig: { contentColor: BLUE } });
    const sent = await side.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const send = window.__client.send;
        const failed = send('Overlay.highlightNode', ${JSON.stringify(none)});
        const set = send('Overlay.setShowGridOverlays', ${JSON.stringify(grids)});
        const replies = [await failed, await send('Overlay.highlightNode', ${JSON.stringify(none)}), await set];
        return replies.map(r => r.error?.message ?? null);
      })()`,
    });
    const replies = get(get(sent, 'result'), 'value');
    assert.ok(
      Array.isArray(replies) && typeof replies[0] === 'string' && typeof replies[1] === 'string' && replies[2] === null,
      JSON.stringify(replies)
    );
    const drawn = await side.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `${DRAWN}.then(() => ${HIGHLIGHT_SHOWN})`,
    });
    await side.send('Overlay.disable');
    return get(get(drawn, 'result'), 'value');
  });
  assert.equal(layers, 0);
});

test("hovering a sandboxed iframe's grid, then another of its nodes and back, keeps the drawing iframe", async () => {
  // Chrome's overlay page stays the same; ours is not rebuilt either, but drawn empty, as for the
  // page's own nodes (overlay-drawing.conformance.test.ts).
  const marks = await run(oursOverlays, async side => {
    await side.send('Overlay.enable');
    const { grid, container } = await childNodeIds(side, 'grid', 'container');
    const config = { gridHighlightConfig: { gridBorderColor: RED }, contentColor: BLUE };
    const mark = async () => {
      await settle(side);
      const reply = await side.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const el = document.querySelector('[data-devtools-anywhere="overlay-highlight-drawing"]')?.shadowRoot?.firstElementChild;
          if (el && !el.__mark) el.__mark = Math.random();
          return el?.__mark ?? 0;
        })()`,
      });
      return get(get(reply, 'result'), 'value');
    };
    const out = [];
    for (const nodeId of [grid, container, grid]) {
      await side.send('Overlay.highlightNode', { nodeId, highlightConfig: config });
      out.push(await mark());
    }
    await side.send('Overlay.disable');
    return out;
  });
  assert.ok(marks[0]);
  assert.deepEqual(marks, [marks[0], marks[0], marks[0]]);
});
