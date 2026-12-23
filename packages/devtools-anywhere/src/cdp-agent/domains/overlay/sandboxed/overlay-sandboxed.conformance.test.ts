// The overlay over a sandboxed iframe merged into the page's agent (core/frames/merged-frames.ts), against
// Chrome (test-support/oopif/merged-sides.ts): a node of the iframe highlighted on the page where Chrome
// places it, and inspect mode picking the node under the mouse in the iframe. The iframe's nodes are
// reached by objects of its execution context (Runtime.evaluate there), not through DOM.getDocument,
// whose graft of the iframe's document is the DOM domain's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeSide, get, type MergedSide } from '../../../../../test-support/oopif/merged-sides.ts';
import {
  BLUE,
  childContext,
  childNodeIds,
  oursOverlays,
  RED,
  settle,
  DRAWN,
  HIGHLIGHT_SHOWN,
  ours,
  oursHighlight,
  oursHighlightShown,
  pathQuads,
  round,
  run,
  targetObject,
  useOopif,
} from '../../../../../test-support/oopif/sandboxed-overlay.ts';
import { until } from '../../../../../test-support/waits.ts';

useOopif();

test("highlightNode draws a sandboxed iframe's node on the page where Chrome places it", async () => {
  // Chrome's box model of the node is in the page's viewport: one process, one layout.
  const expected = await run(chromeSide, async side => {
    const reply = await side.send('DOM.getBoxModel', {
      objectId: await targetObject(side),
    });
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
    const object = await side.send('Runtime.evaluate', {
      expression: "document.getElementById('child')",
    });
    const owner = get(
      await side.send('DOM.requestNode', {
        objectId: get(get(object, 'result'), 'objectId'),
      }),
      'nodeId'
    );
    const later = [
      ['Overlay.highlightNode', { nodeId: owner, highlightConfig: { contentColor: BLUE } }],
      [
        'Overlay.setShowWindowControlsOverlay',
        {
          windowControlsOverlayConfig: {
            showCSS: false,
            selectedPlatform: 'Linux',
            themeColor: '#1a73e8',
          },
        },
      ],
    ] as const;
    const grids = {
      gridNodeHighlightConfigs: [{ nodeId: grid, gridHighlightConfig: { gridBorderColor: RED } }],
    };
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
      await side.send('Overlay.setShowGridOverlays', {
        gridNodeHighlightConfigs: [],
      });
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
      typeof (await side.send('Overlay.setInspectMode', {
        mode: 'searchForNode',
        highlightConfig: {},
      })),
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
      assert.equal(
        typeof (await side.send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          ...extra,
        })),
        'object'
      );
    const requested = await until(
      async () => (await side.events()).find(e => e.method === 'Overlay.inspectNodeRequested'),
      event => event !== undefined,
      'Overlay.inspectNodeRequested'
    );
    assert.ok(requested, 'Overlay.inspectNodeRequested');
    await side.send('Overlay.setInspectMode', {
      mode: 'none',
      highlightConfig: {},
    });
    const described = await side.send('DOM.describeNode', {
      backendNodeId: requested.params['backendNodeId'],
    });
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
        await side.send('Input.dispatchMouseEvent', {
          type,
          x: x + 1,
          y,
          ...extra,
        });
      await side.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      // Frames of both pages after the input: the iframe's agent has told the page of a request before
      // it answers for its own frames.
      for (let i = 0; i < 3; i++)
        for (const args of [
          { expression: DRAWN, awaitPromise: true, contextId },
          { expression: DRAWN, awaitPromise: true },
        ])
          await side.send('Runtime.evaluate', args);
      return (await side.events()).filter(e => e.method === 'Overlay.inspectNodeRequested').length > before;
    };
    const config = {
      showCSS: false,
      selectedPlatform: 'Windows',
      themeColor: '#1a73e8',
    };
    await side.send('Overlay.setInspectMode', {
      mode: 'searchForNode',
      highlightConfig: {},
    });
    const seen = [await click()];
    await side.send('Overlay.setShowWindowControlsOverlay', {
      windowControlsOverlayConfig: config,
    });
    seen.push(await click());
    await side.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [],
    });
    seen.push(await click());
    await side.send('Overlay.setShowWindowControlsOverlay', {});
    seen.push(await click());
    await side.send('Overlay.setPausedInDebuggerMessage', {});
    seen.push(await click());
    // A rectangle's highlight takes the input from inspect mode too, till hideHighlight picks again.
    await side.send('Overlay.highlightRect', {
      x: 0,
      y: 0,
      width: 5,
      height: 5,
    });
    seen.push(await click());
    await side.send('Overlay.hideHighlight');
    seen.push(await click());
    await side.send('Overlay.setInspectMode', {
      mode: 'none',
      highlightConfig: {},
    });
    return seen;
  };
  const expected = await run(chromeSide, steps);
  const actual = await run(ours, steps);
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, [true, false, true, false, true, false, true]);
});
