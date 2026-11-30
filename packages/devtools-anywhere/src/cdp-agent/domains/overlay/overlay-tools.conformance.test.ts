import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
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
        `<div id=g style="display:grid;grid-template-columns:50px 1fr;grid-template-rows:20px 30px;gap:10px 6px;width:300px"><i>a</i><i>b</i><i>c</i></div>
      <div id=f style="display:flex;gap:5px"><b style="margin:2px">x</b><b>y</b></div>
      <div id=c style="container-type:inline-size;width:100px;height:10px"></div>
      <div id=s style="overflow:scroll;scroll-snap-type:x mandatory;scroll-padding:4px;height:50px;width:100px">
        <div style="width:300px;height:10px;scroll-snap-align:start;scroll-margin:3px"></div></div>
      <div id=iso style="width:40px;height:40px"></div>
      <iframe id=fr srcdoc="hi" style="width:120px;height:60px;border:2px solid;padding:3px"></iframe>`
      );
    });
    await t.chrome.send('DOM.enable');
    await t.chrome.send('Overlay.enable');
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

const nodeId = async (side: Side, selector: string) => {
  const { root } = await side.send('DOM.getDocument', { depth: -1 });
  return (await side.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId;
};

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

/** Shapes the overlay tools drew, by kind: [x, y, width, height] for a rect, [x1, y1, x2, y2] for a line. */
const shapes = (kind: string) =>
  t.page.evaluate(
    k =>
      Array.from(document.querySelectorAll(`[data-devtools-anywhere="overlay-tools"] [data-kind="${k}"]`), e =>
        ['x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2']
          .filter(a => e.hasAttribute(a))
          .map(a => Number(e.getAttribute(a)))
      ),
    kind
  );

/** Waits for the next frames, when the tools draw. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

const quadRect = (q: number[]) => {
  const [left = 0, top = 0, , , right = 0, bottom = 0] = q;
  return [left, top, right - left, bottom - top];
};

/**
 * Our side, its errors with their data appended as Puppeteer appends Chrome's (what failed to
 * deserialize), which a call through page.evaluate loses.
 */
const oursWithData: Side = {
  send: ((method: string, params?: object) =>
    t.page.evaluate(
      (m, p) =>
        window.__session.call(m, p).catch((e: { message: string; data?: string }) => {
          throw new Error(e.data === undefined ? e.message : `${e.message} ${e.data}`);
        }),
      method,
      params ?? {}
    )) as Side['send'],
  events: () => Promise.resolve([]),
  clear: () => Promise.resolve(),
};

test('errors match Chrome', async () => {
  const red = { r: 255, g: 0, b: 0 };
  const cases: [string, (side: Side) => Promise<unknown>][] = [
    [
      'grid unknown node',
      s =>
        s.send('Overlay.setShowGridOverlays', {
          gridNodeHighlightConfigs: [{ nodeId: 99999, gridHighlightConfig: {} }],
        }),
    ],
    [
      'flex unknown node',
      s =>
        s.send('Overlay.setShowFlexOverlays', {
          flexNodeHighlightConfigs: [{ nodeId: 99999, flexContainerHighlightConfig: {} }],
        }),
    ],
    [
      'container unknown node',
      s =>
        s.send('Overlay.setShowContainerQueryOverlays', {
          containerQueryHighlightConfigs: [{ nodeId: 99999, containerQueryContainerHighlightConfig: {} }],
        }),
    ],
    [
      'snap unknown node',
      s =>
        s.send('Overlay.setShowScrollSnapOverlays', {
          scrollSnapHighlightConfigs: [{ nodeId: 99999, scrollSnapContainerHighlightConfig: {} }],
        }),
    ],
    [
      'isolated unknown node',
      s =>
        s.send('Overlay.setShowIsolatedElements', {
          isolatedElementHighlightConfigs: [{ nodeId: 99999, isolationModeHighlightConfig: {} }],
        }),
    ],
    [
      'hinge negative',
      s => s.send('Overlay.setShowHinge', { hingeConfig: { rect: { x: -1, y: 0, width: 5, height: 5 } } }),
    ],
    [
      'hinge empty',
      s => s.send('Overlay.setShowHinge', { hingeConfig: { rect: { x: 1, y: 0, width: 0, height: 5 } } }),
    ],
    ['hinge off', s => s.send('Overlay.setShowHinge', {})],
    // rect is mandatory, which the types do not let a call leave out.
    [
      'hinge no rect',
      s => s.send('Overlay.setShowHinge', JSON.parse('{"hingeConfig":{"contentColor":{"r":0,"g":0,"b":0}}}')),
    ],
    [
      'hinge rect without width',
      s => s.send('Overlay.setShowHinge', JSON.parse('{"hingeConfig":{"rect":{"x":0,"y":0,"height":5}}}')),
    ],
    ['hinge off again', s => s.send('Overlay.setShowHinge', {})],
    [
      'window controls on',
      s =>
        s.send('Overlay.setShowWindowControlsOverlay', {
          windowControlsOverlayConfig: { showCSS: true, selectedPlatform: 'Windows', themeColor: '#ff0000' },
        }),
    ],
    [
      'window controls unknown platform',
      s =>
        s.send('Overlay.setShowWindowControlsOverlay', {
          windowControlsOverlayConfig: { showCSS: false, selectedPlatform: 'Bogus', themeColor: 'zzz' },
        }),
    ],
    [
      'window controls without showCSS',
      s =>
        s.send(
          'Overlay.setShowWindowControlsOverlay',
          JSON.parse('{"windowControlsOverlayConfig":{"selectedPlatform":"Linux","themeColor":"#000"}}')
        ),
    ],
    [
      'window controls showCSS not a boolean',
      s =>
        s.send(
          'Overlay.setShowWindowControlsOverlay',
          JSON.parse('{"windowControlsOverlayConfig":{"showCSS":1,"selectedPlatform":"Linux","themeColor":"#000"}}')
        ),
    ],
    ['window controls off', s => s.send('Overlay.setShowWindowControlsOverlay', {})],
    ['frame unknown', s => s.send('Overlay.highlightFrame', { frameId: 'nope', contentColor: red })],
    ...(
      [
        ['cutout negative', { rect: { x: -1, y: 0, width: 9, height: 9 }, shape: 'pill' }],
        ['cutout negative radius', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'pill', borderRadius: -1 }],
        ['cutout shape', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'blob' }],
        ['cutout pill', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'pill' }],
        ['cutout notch', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'notch', upperRadius: 2 }],
        ['cutout circle', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'circle', cx: 2 }],
        ['cutout rectangle', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'rectangle' }],
      ] as const
    ).map(([name, config]): [string, (side: Side) => Promise<unknown>] => [
      name,
      // An unknown shape is what is checked, which the types do not allow.
      s => s.send('Overlay.setShowDisplayCutout', JSON.parse(JSON.stringify({ displayCutoutConfig: config }))),
    ]),
    ['cutout off', s => s.send('Overlay.setShowDisplayCutout', {})],
  ];
  for (const [name, run] of cases) {
    assert.equal(await failure(() => run(oursWithData)), await failure(() => run(t.chrome)), name);
  }
  // Puppeteer drops the code of Chrome's errors: these are invalid parameters in Chrome's source
  // (InspectorOverlayAgent::setShowHinge, setShowDisplayCutout).
  const codes = await t.page.evaluate(async () => {
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 0,
        (e: { code?: number }) => e.code
      );
    const rect = { x: -1, y: 0, width: 5, height: 5 };
    return [
      await code(window.__session.call('Overlay.setShowHinge', { hingeConfig: { rect } })),
      await code(
        window.__session.call('Overlay.setShowDisplayCutout', { displayCutoutConfig: { rect, shape: 'pill' } })
      ),
      await code(
        window.__session.call('Overlay.setShowDisplayCutout', {
          displayCutoutConfig: { rect: { ...rect, x: 1 }, shape: 'blob' },
        })
      ),
    ];
  });
  assert.deepEqual(codes, [-32602, -32602, -32602]);
});

test('a node that is no grid, or no element, is left out as in Chrome', async () => {
  for (const side of [t.chrome, t.ours]) {
    // The text in the first item of #g, known once the whole tree is.
    const { root } = await side.send('DOM.getDocument', { depth: -1 });
    const find = (n: Protocol.DOM.Node): Protocol.DOM.Node | undefined =>
      n.nodeValue === 'a' ? n : (n.children ?? []).map(find).find(Boolean);
    const text = find(root)?.nodeId ?? 0;
    const { nodeId: body } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'body' });
    for (const id of [body, text])
      await side.send('Overlay.setShowGridOverlays', {
        gridNodeHighlightConfigs: [{ nodeId: id, gridHighlightConfig: {} }],
      });
  }
  await frames();
  assert.deepEqual(await shapes('column'), []);
});

test('grid lines and gaps are where Chrome draws them', async () => {
  const gridHighlightConfig = {
    columnLineColor: { r: 1, g: 2, b: 3 },
    rowLineColor: { r: 1, g: 2, b: 3 },
    columnGapColor: { r: 0, g: 0, b: 255, a: 0.2 },
    rowGapColor: { r: 0, g: 0, b: 255, a: 0.2 },
    gridBorderColor: { r: 9, g: 9, b: 9 },
  };
  const ours = await nodeId(t.ours, '#g');
  await t.ours.send('Overlay.setShowGridOverlays', {
    gridNodeHighlightConfigs: [{ nodeId: ours, gridHighlightConfig }],
  });
  const { highlights } = await t.chrome.send('Overlay.getGridHighlightObjectsForTest', {
    nodeIds: [await nodeId(t.chrome, '#g')],
  });
  const grid: unknown = Reflect.get(highlights, 'gridHighlights');
  const first: unknown = Array.isArray(grid) ? grid[0] : undefined;
  /** The distinct coordinates of a path's points on an axis (0 for x, 1 for y). */
  const coords = (key: string, axis: number) => {
    const path: unknown = typeof first === 'object' && first !== null ? Reflect.get(first, key) : undefined;
    const numbers = Array.isArray(path) ? path.filter(v => typeof v === 'number') : [];
    return [...new Set(numbers.filter((_, i) => i % 2 === axis))].sort((a, b) => a - b);
  };
  await frames();
  const ourColumns = [...new Set((await shapes('column')).map(([x1]) => x1))].sort((a, b) => (a ?? 0) - (b ?? 0));
  const ourRows = [...new Set((await shapes('row')).map(([, y1]) => y1))].sort((a, b) => (a ?? 0) - (b ?? 0));
  assert.deepEqual(ourColumns, coords('columns', 0));
  assert.deepEqual(ourRows, coords('rows', 1));
  assert.equal((await shapes('column-gap')).length, 1);
  assert.equal((await shapes('row-gap')).length, 1);
  await t.ours.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
  await frames();
  assert.deepEqual(await shapes('column'), []);
});

test('flex, container query and scroll snap overlays follow the box models', async () => {
  const border = { color: { r: 1, g: 2, b: 3 } };
  const id = (s: string) => nodeId(t.ours, s);
  await t.ours.send('Overlay.setShowFlexOverlays', {
    flexNodeHighlightConfigs: [
      { nodeId: await id('#f'), flexContainerHighlightConfig: { containerBorder: border, itemSeparator: border } },
    ],
  });
  await t.ours.send('Overlay.setShowContainerQueryOverlays', {
    containerQueryHighlightConfigs: [
      { nodeId: await id('#c'), containerQueryContainerHighlightConfig: { containerBorder: border } },
    ],
  });
  await t.ours.send('Overlay.setShowScrollSnapOverlays', {
    scrollSnapHighlightConfigs: [
      {
        nodeId: await id('#s'),
        scrollSnapContainerHighlightConfig: { snapportBorder: border, snapAreaBorder: border },
      },
    ],
  });
  await frames();
  const model = async (s: string) => (await t.ours.send('DOM.getBoxModel', { nodeId: await id(s) })).model;
  assert.deepEqual(await shapes('flex-container'), [quadRect((await model('#f')).content)]);
  assert.deepEqual(await shapes('flex-item'), [
    quadRect((await model('#f b')).margin),
    quadRect((await model('#f b + b')).margin),
  ]);
  assert.deepEqual(await shapes('container'), [quadRect((await model('#c')).border)]);
  const [x = 0, y = 0, w = 0, h = 0] = quadRect((await model('#s')).padding);
  assert.deepEqual(await shapes('snapport'), [[x + 4, y + 4, w - 8, h - 8]]);
  assert.deepEqual(await shapes('snap-area'), [quadRect((await model('#s > div')).border)]);
  for (const method of [
    'Overlay.setShowFlexOverlays',
    'Overlay.setShowContainerQueryOverlays',
    'Overlay.setShowScrollSnapOverlays',
  ] as const) {
    const key = {
      'Overlay.setShowFlexOverlays': 'flexNodeHighlightConfigs',
      'Overlay.setShowContainerQueryOverlays': 'containerQueryHighlightConfigs',
      'Overlay.setShowScrollSnapOverlays': 'scrollSnapHighlightConfigs',
    }[method];
    await t.ours.send(method, JSON.parse(`{"${key}":[]}`));
  }
});

test('the hinge and the display cutout are drawn where given', async () => {
  const gray = { r: 38, g: 38, b: 38 };
  await t.ours.send('Overlay.setShowHinge', {
    hingeConfig: { rect: { x: 100, y: 0, width: 20, height: 300 }, contentColor: gray },
  });
  await t.ours.send('Overlay.setShowDisplayCutout', {
    displayCutoutConfig: { rect: { x: 10, y: 0, width: 50, height: 20 }, shape: 'rectangle' },
  });
  await frames();
  assert.deepEqual(await shapes('hinge'), [[100, 0, 20, 300]]);
  assert.deepEqual(await shapes('cutout'), [[10, 0, 50, 20]]);
  await t.ours.send('Overlay.setShowHinge', {});
  await t.ours.send('Overlay.setShowDisplayCutout', {});
  await frames();
  assert.deepEqual(await shapes('hinge'), []);
  assert.equal(await t.page.evaluate(() => document.querySelector('[data-devtools-anywhere="overlay-tools"]')), null);
});

/** The pixels of a full screenshot (Chrome's overlay is not in a clipped one) along a row and a column. */
async function hingePixels() {
  const shot = await t.page.screenshot({ encoding: 'base64' });
  return t.page.evaluate(async data => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const g = canvas.getContext('2d');
    g?.drawImage(img, 0, 0);
    const at = (x: number, y: number) => Array.from(g?.getImageData(x, y, 1, 1).data ?? []).join(',');
    const row = Array.from({ length: 50 }, (_, i) => at(95 + i, 150));
    const column = Array.from({ length: 6 }, (_, i) => at(110, 197 + i));
    const across = Array.from({ length: 6 }, (_, i) => at(150, 97 + i));
    return { row, column, across };
  }, shot);
}

test('the hinge is painted as Chrome paints it', async () => {
  await t.page.evaluate(() => {
    const blank = document.createElement('div');
    blank.id = 'blank';
    blank.style.cssText = 'position:fixed;inset:0;background:#fff;z-index:2147483646';
    document.body.append(blank);
  });
  const red = { r: 255, g: 0, b: 0 };
  const blue = { r: 0, g: 0, b: 255 };
  const configs: [string, Protocol.Overlay.HingeConfig][] = [
    // No contentColor: Chrome fills it dark gray.
    ['default color', { rect: { x: 100, y: 0, width: 40, height: 200 } }],
    ['filled and outlined', { rect: { x: 100, y: 0, width: 40, height: 200 }, contentColor: blue, outlineColor: red }],
    // A fold's crease, as the frontend's foldable devices give it: no width, an outline only.
    ['no width', { rect: { x: 100, y: 0, width: 0, height: 200 }, outlineColor: red }],
    ['no height', { rect: { x: 0, y: 100, width: 300, height: 0 }, outlineColor: red }],
    ['no width, filled', { rect: { x: 100, y: 0, width: 0, height: 200 }, contentColor: blue }],
    // Chrome takes the rectangle in whole pixels.
    ['fractions', { rect: { x: 100.7, y: 0.5, width: 40.7, height: 199.9 }, contentColor: blue }],
  ];
  try {
    for (const [name, hingeConfig] of configs) {
      const seen = [];
      for (const side of [t.chrome, t.ours]) {
        try {
          await side.send('Overlay.setShowHinge', { hingeConfig });
          await frames();
          seen.push(await hingePixels());
        } finally {
          await side.send('Overlay.setShowHinge', {});
          await frames();
        }
      }
      assert.deepEqual(seen[1], seen[0], name);
    }
  } finally {
    await t.page.evaluate(() => document.querySelector('#blank')?.remove());
  }
});

test('a hinge Chrome rejects leaves the other overlays drawn', async () => {
  const errors: string[] = [];
  const onError = (e: unknown) => {
    errors.push(String(e));
  };
  t.page.on('pageerror', onError);
  await t.ours.send('Overlay.setShowDisplayCutout', {
    displayCutoutConfig: { rect: { x: 10, y: 0, width: 50, height: 20 }, shape: 'rectangle' },
  });
  await assert.rejects(t.ours.send('Overlay.setShowHinge', JSON.parse('{"hingeConfig":{}}')));
  await frames();
  await t.ours.send('Overlay.setShowDisplayCutout', {
    displayCutoutConfig: { rect: { x: 20, y: 0, width: 50, height: 20 }, shape: 'rectangle' },
  });
  await frames();
  assert.deepEqual(await shapes('cutout'), [[20, 0, 50, 20]]);
  t.page.off('pageerror', onError);
  assert.deepEqual(errors, []);
  await t.ours.send('Overlay.setShowDisplayCutout', {});
});

test('the window controls overlay ends the highlight, as Chrome does', async () => {
  const wco = { showCSS: true, selectedPlatform: 'Windows', themeColor: '#ff0000' };
  for (const config of [wco, undefined]) {
    await t.ours.send('Overlay.highlightRect', { x: 10, y: 10, width: 50, height: 50, color: { r: 0, g: 255, b: 0 } });
    assert.notDeepEqual(await highlightBoxes(), []);
    await t.ours.send('Overlay.setShowWindowControlsOverlay', config ? { windowControlsOverlayConfig: config } : {});
    assert.deepEqual(await highlightBoxes(), []);
  }
});

test('an isolated element is masked and resized by its handles', async () => {
  await t.ours.send('Overlay.setShowIsolatedElements', {
    isolatedElementHighlightConfigs: [
      {
        nodeId: await nodeId(t.ours, '#iso'),
        isolationModeHighlightConfig: { maskColor: { r: 0, g: 0, b: 0, a: 0.3 }, resizerColor: { r: 9, g: 9, b: 9 } },
      },
    ],
  });
  await frames();
  assert.equal((await shapes('mask')).length, 4);
  const box = await t.page.evaluate(() => document.querySelector('#iso')?.getBoundingClientRect().toJSON());
  const right = (box?.right ?? 0) + 8;
  const middle = (box?.top ?? 0) + 20;
  await t.page.mouse.move(right, middle);
  await t.page.mouse.down();
  await t.page.mouse.move(right + 30, middle, { steps: 3 });
  await t.page.mouse.up();
  assert.equal(await t.page.evaluate(() => document.querySelector<HTMLElement>('#iso')?.style.width), '70px');
  await t.ours.send('Overlay.setShowIsolatedElements', { isolatedElementHighlightConfigs: [] });
});

/** Boxes drawn by highlightNode and highlightFrame. */
const highlightBoxes = () =>
  t.page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-devtools-anywhere="overlay"] > div'), d => {
      const r = d.getBoundingClientRect();
      return [r.left, r.top, r.width, r.height];
    })
  );

test('highlightFrame highlights the content box of the frame owner, the top frame nothing', async () => {
  const { frameTree } = await t.ours.send('Page.getFrameTree');
  const child = frameTree.childFrames?.find(f => f.frame.url === 'about:srcdoc')?.frame.id ?? '';
  await t.ours.send('Overlay.highlightFrame', { frameId: frameTree.frame.id, contentColor: { r: 1, g: 2, b: 3 } });
  assert.deepEqual(await highlightBoxes(), []);
  await t.ours.send('Overlay.highlightFrame', {
    frameId: child,
    contentColor: { r: 1, g: 2, b: 3, a: 0.5 },
    contentOutlineColor: { r: 255, g: 0, b: 0 },
  });
  const { model } = await t.ours.send('DOM.getBoxModel', { nodeId: await nodeId(t.ours, '#fr') });
  const boxes = await highlightBoxes();
  assert.deepEqual(boxes[3], quadRect(model.content));
  // The outline of the content box.
  assert.deepEqual(boxes[4], quadRect(model.content));
  const fills = await t.page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>('[data-devtools-anywhere="overlay"] > div'),
      d => d.style.backgroundColor
    )
  );
  assert.deepEqual(fills.slice(0, 4), [
    'rgba(0, 0, 0, 0)',
    'rgba(0, 0, 0, 0)',
    'rgba(0, 0, 0, 0)',
    'rgba(1, 2, 3, 0.5)',
  ]);
  await t.ours.send('Overlay.hideHighlight');
});

test('disable removes the overlays', async () => {
  await t.ours.send('Overlay.setShowHinge', {
    hingeConfig: { rect: { x: 1, y: 1, width: 2, height: 2 }, contentColor: { r: 0, g: 0, b: 0 } },
  });
  await frames();
  assert.equal((await shapes('hinge')).length, 1);
  await t.ours.send('Overlay.disable');
  assert.equal(await t.page.evaluate(() => document.querySelector('[data-devtools-anywhere="overlay-tools"]')), null);
});
