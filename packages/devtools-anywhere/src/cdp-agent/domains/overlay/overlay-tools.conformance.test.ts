import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';
import { WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.evaluate(() => {
      document.body.insertAdjacentHTML(
        'beforeend',
        `<div id=c style="container-type:inline-size;width:100px;height:10px"></div>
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

/** Waits for the next frames, when the tools draw. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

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
      s =>
        s.send('Overlay.setShowHinge', {
          hingeConfig: { rect: { x: -1, y: 0, width: 5, height: 5 } },
        }),
    ],
    [
      'hinge empty',
      s =>
        s.send('Overlay.setShowHinge', {
          hingeConfig: { rect: { x: 1, y: 0, width: 0, height: 5 } },
        }),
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
    // The persistent overlays' lists, checked as Chrome deserializes them before any node is looked
    // up: the list, each item's nodeId and config, and the config's fields (each item named by
    // the list's path). Node 1 is the document.
    ...(
      [
        ['setShowGridOverlays', 'gridNodeHighlightConfigs', 'gridHighlightConfig', '{"rowLineColor":{"r":1}}'],
        [
          'setShowFlexOverlays',
          'flexNodeHighlightConfigs',
          'flexContainerHighlightConfig',
          '{"containerBorder":{"pattern":5}}',
        ],
        [
          'setShowContainerQueryOverlays',
          'containerQueryHighlightConfigs',
          'containerQueryContainerHighlightConfig',
          '{"containerBorder":{"color":"red"}}',
        ],
        [
          'setShowScrollSnapOverlays',
          'scrollSnapHighlightConfigs',
          'scrollSnapContainerHighlightConfig',
          '{"snapAreaBorder":5}',
        ],
        [
          'setShowIsolatedElements',
          'isolatedElementHighlightConfigs',
          'isolationModeHighlightConfig',
          '{"maskColor":"x"}',
        ],
      ] as const
    ).flatMap(([command, list, config, badConfig]) =>
      [
        '{}',
        `{"${list}":"x"}`,
        `{"${list}":[5]}`,
        `{"${list}":[{}]}`,
        `{"${list}":[{"nodeId":"a","${config}":{}}]}`,
        `{"${list}":[{"nodeId":1}]}`,
        `{"${list}":[{"${config}":5,"nodeId":"a"}]}`,
        `{"${list}":[{"nodeId":99999,"${config}":{}},{"nodeId":1,"${config}":[]}]}`,
        `{"${list}":[{"nodeId":1,"${config}":${badConfig}}]}`,
      ].map((params): [string, (side: Side) => Promise<unknown>] => [
        `${command} ${params}`,
        s => s.send(`Overlay.${command}` as 'Overlay.setShowGridOverlays', JSON.parse(params)),
      ])
    ),
    [
      'window controls on',
      s =>
        s.send('Overlay.setShowWindowControlsOverlay', {
          windowControlsOverlayConfig: {
            showCSS: true,
            selectedPlatform: 'Windows',
            themeColor: '#ff0000',
          },
        }),
    ],
    [
      'window controls unknown platform',
      s =>
        s.send('Overlay.setShowWindowControlsOverlay', {
          windowControlsOverlayConfig: {
            showCSS: false,
            selectedPlatform: 'Bogus',
            themeColor: 'zzz',
          },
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
    // Not an object, null included, and the first field of a wrong type in the order given.
    ...['5', 'null', '[]', '{"showCSS":1,"selectedPlatform":5}', '{"selectedPlatform":5,"showCSS":1}'].map(
      (config): [string, (side: Side) => Promise<unknown>] => [
        `window controls ${config}`,
        s => s.send('Overlay.setShowWindowControlsOverlay', JSON.parse(`{"windowControlsOverlayConfig":${config}}`)),
      ]
    ),
    ['window controls off', s => s.send('Overlay.setShowWindowControlsOverlay', {})],
    [
      'frame unknown',
      s =>
        s.send('Overlay.highlightFrame', {
          frameId: 'nope',
          contentColor: red,
        }),
    ],
    ...(
      [
        ['cutout negative', { rect: { x: -1, y: 0, width: 9, height: 9 }, shape: 'pill' }],
        [
          'cutout negative radius',
          {
            rect: { x: 1, y: 0, width: 9, height: 9 },
            shape: 'pill',
            borderRadius: -1,
          },
        ],
        ['cutout shape', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'blob' }],
        ['cutout pill', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'pill' }],
        [
          'cutout notch',
          {
            rect: { x: 1, y: 0, width: 9, height: 9 },
            shape: 'notch',
            upperRadius: 2,
          },
        ],
        ['cutout circle', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'circle', cx: 2 }],
        ['cutout rectangle', { rect: { x: 1, y: 0, width: 9, height: 9 }, shape: 'rectangle' }],
      ] as const
    ).map(([name, config]): [string, (side: Side) => Promise<unknown>] => [
      name,
      // An unknown shape is what is checked, which the types do not allow.
      s => s.send('Overlay.setShowDisplayCutout', JSON.parse(JSON.stringify({ displayCutoutConfig: config }))),
    ]),
    // As Chrome deserializes the config: the radii and the circle's numbers are int32s, the
    // rectangle's doubles; each field checked in the order given.
    ...[
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"notch","upperRadius":2.5,"lowerRadius":1}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"circle","radius":1.5,"cx":"a","cy":1}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"circle","cx":"a","radius":1.5,"cy":1}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"pill","borderRadius":3000000000}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"pill","borderRadius":2.0}',
      '{"shape":"pill","borderRadius":2}',
      '{"rect":{"x":1,"y":0,"height":9},"shape":"pill","borderRadius":2}',
      '{"rect":{"x":"1","y":0,"width":9,"height":9},"shape":"pill","borderRadius":2}',
      '{"rect":[1],"shape":"pill","borderRadius":2}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"borderRadius":2}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":3}',
      '{"upperRadius":0.5,"rect":{"x":1,"y":0,"height":9},"shape":"notch"}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"rectangle","contentColor":{"r":1}}',
      '{"rect":{"x":1,"y":0,"width":9,"height":9},"shape":"rectangle","contentColor":"red"}',
    ].map((config): [string, (side: Side) => Promise<unknown>] => [
      `cutout ${config}`,
      s => s.send('Overlay.setShowDisplayCutout', JSON.parse(`{"displayCutoutConfig":${config}}`)),
    ]),
    ['cutout off', s => s.send('Overlay.setShowDisplayCutout', {})],
    // Mandatory parameters left out, which the types do not allow.
    ['highlightNode without a config', s => s.send('Overlay.highlightNode', JSON.parse('{"nodeId":1}'))],
    ['highlightQuad without a quad', s => s.send('Overlay.highlightQuad', JSON.parse('{"color":{"r":1,"g":2,"b":3}}'))],
    ['highlightQuad with nothing', s => s.send('Overlay.highlightQuad', JSON.parse('{}'))],
    ['setInspectMode none without a config', s => s.send('Overlay.setInspectMode', { mode: 'none' })],
    ['setInspectMode search without a config', s => s.send('Overlay.setInspectMode', { mode: 'searchForNode' })],
    ['setInspectMode none', s => s.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} })],
  ];
  const ours: string[] = [];
  const chrome: string[] = [];
  for (const [name, run] of cases) {
    ours.push(`${name}: ${await failure(() => run(oursWithData))}`);
    chrome.push(`${name}: ${await failure(() => run(t.chrome))}`);
  }
  assert.deepEqual(ours, chrome);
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
      await code(
        window.__session.call('Overlay.setShowHinge', {
          hingeConfig: { rect },
        })
      ),
      await code(
        window.__session.call('Overlay.setShowDisplayCutout', {
          displayCutoutConfig: { rect, shape: 'pill' },
        })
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

// Grid, flex, scroll snap and container query overlays are drawn by Chrome's overlay code:
// overlay-drawing.conformance.test.ts, overlay-scroll-snap.conformance.test.ts,
// overlay-container-query.conformance.test.ts.
// The hinge and the display cutout are drawn by Chrome's overlay code: overlay-device.conformance.test.ts.

test('the window controls overlay ends the highlight, as Chrome does', async () => {
  const wco = {
    showCSS: true,
    selectedPlatform: 'Windows',
    themeColor: '#ff0000',
  };
  for (const config of [wco, undefined]) {
    await t.ours.send('Overlay.highlightRect', {
      x: 10,
      y: 10,
      width: 50,
      height: 50,
      color: { r: 0, g: 255, b: 0 },
    });
    for (const start = Date.now(); !(await highlightBoxes()).length && Date.now() - start < WAIT_LIMIT;) await frames();
    assert.notDeepEqual(await highlightBoxes(), []);
    await t.ours.send('Overlay.setShowWindowControlsOverlay', config ? { windowControlsOverlayConfig: config } : {});
    assert.deepEqual(await highlightBoxes(), []);
  }
});

/**
 * Whether highlightNode's highlight of #iso is still shown on `side` after `run`: the pixel at its
 * middle, in its opaque color or not.
 */
async function highlightLeft(side: Side, run: (side: Side) => Promise<unknown>): Promise<boolean> {
  const color = { r: 250, g: 200, b: 0 };
  await side.send('Overlay.highlightNode', {
    nodeId: await nodeId(side, '#iso'),
    highlightConfig: { contentColor: color },
  });
  const box = await t.page.evaluate(() => document.querySelector('#iso')?.getBoundingClientRect().toJSON());
  const shown = async () => {
    const pixels = decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));
    const at = (Math.round((box?.top ?? 0) + 20) * pixels.width + Math.round((box?.left ?? 0) + 20)) * 4;
    return Array.from(pixels.data.slice(at, at + 3)).join() === '250,200,0';
  };
  // Ours draws once inspector-overlay.js is loaded.
  for (const start = Date.now(); !(await shown()) && Date.now() - start < WAIT_LIMIT;) await frames();
  await run(side);
  await frames();
  const left = await shown();
  await side.send('Overlay.hideHighlight');
  return left;
}

test('the persistent overlays end the highlight, as Chrome does, and the hinge and the like do not', async () => {
  // Chrome's setShow* of a persistent overlay picks its tool anew (PickTheRightTool), empty list or
  // not; the hinge's, the cutout's and the viewport size's commands do not (the label, once shown on
  // a resize, is a tool of its own).
  const persistent = async (side: Side, method: string, key: string, config: string, empty: boolean) => {
    const nodes = empty ? [] : [{ nodeId: await nodeId(side, '#c'), [config]: {} }];
    return side.send(method as 'Overlay.setShowGridOverlays', { [key]: nodes } as never);
  };
  const commands: [string, (side: Side) => Promise<unknown>][] = [];
  for (const empty of [false, true])
    for (const [method, key, config] of [
      ['Overlay.setShowGridOverlays', 'gridNodeHighlightConfigs', 'gridHighlightConfig'],
      ['Overlay.setShowFlexOverlays', 'flexNodeHighlightConfigs', 'flexContainerHighlightConfig'],
      ['Overlay.setShowScrollSnapOverlays', 'scrollSnapHighlightConfigs', 'scrollSnapContainerHighlightConfig'],
      [
        'Overlay.setShowContainerQueryOverlays',
        'containerQueryHighlightConfigs',
        'containerQueryContainerHighlightConfig',
      ],
      ['Overlay.setShowIsolatedElements', 'isolatedElementHighlightConfigs', 'isolationModeHighlightConfig'],
    ] as const)
      commands.push([`${method} ${empty ? '[]' : '[#c]'}`, side => persistent(side, method, key, config, empty)]);
  const rect = { x: 0, y: 300, width: 20, height: 20 };
  commands.push(
    ['setShowHinge', side => side.send('Overlay.setShowHinge', { hingeConfig: { rect } })],
    ['setShowHinge off', side => side.send('Overlay.setShowHinge', {})],
    [
      'setShowDisplayCutout',
      side => side.send('Overlay.setShowDisplayCutout', { displayCutoutConfig: { rect, shape: 'rectangle' } }),
    ],
    ['setShowDisplayCutout off', side => side.send('Overlay.setShowDisplayCutout', {})],
    ['setShowViewportSizeOnResize', side => side.send('Overlay.setShowViewportSizeOnResize', { show: true })],
    ['setShowViewportSizeOnResize off', side => side.send('Overlay.setShowViewportSizeOnResize', { show: false })]
  );
  const results = async (side: Side) => {
    const out: Record<string, boolean> = {};
    for (const [name, run] of commands) out[name] = await highlightLeft(side, run);
    // The persistent overlays off again.
    for (const [name, run] of commands) if (name.endsWith('[]')) await run(side);
    return out;
  };
  const chrome = await results(t.chrome);
  assert.deepEqual(await results(t.ours), chrome);
  assert.equal(chrome['Overlay.setShowGridOverlays []'], false);
  assert.equal(chrome['setShowHinge'], true);
});

/** The highlight's drawHighlight calls drawn. */
const highlightBoxes = async () =>
  (await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls())).filter(
    c => c[0] === 'drawHighlight'
  );

test('disable removes the overlays', async () => {
  await t.ours.send('Overlay.setShowIsolatedElements', {
    isolatedElementHighlightConfigs: [
      {
        nodeId: await nodeId(t.ours, '#iso'),
        isolationModeHighlightConfig: { maskColor: { r: 0, g: 0, b: 0 } },
      },
    ],
  });
  await frames();
  // Its resizers' elements, there whether the drawing code loads or not.
  assert.ok(await t.page.evaluate(() => !!document.querySelector('[data-devtools-anywhere="overlay-tools"]')));
  await t.ours.send('Overlay.disable');
  assert.equal(await t.page.evaluate(() => document.querySelector('[data-devtools-anywhere="overlay-tools"]')), null);
});

test('the tool commands need Overlay.enable, as in Chrome', async () => {
  assert.ok(env);
  const page = await openPage(env, []);
  try {
    await page.page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<iframe srcdoc=hi></iframe>'));
    await page.chrome.send('DOM.enable');
    const red = { r: 255, g: 0, b: 0 };
    const results: string[][] = [];
    for (const side of [page.chrome, page.ours]) {
      const { frameTree } = await side.send('Page.getFrameTree');
      const child = frameTree.childFrames?.[0]?.frame.id ?? '';
      const node = await nodeId(side, 'body');
      const cases: [string, () => Promise<unknown>][] = [
        [
          'highlightNode',
          () =>
            side.send('Overlay.highlightNode', {
              nodeId: node,
              highlightConfig: {},
            }),
        ],
        [
          'highlightRect',
          () =>
            side.send('Overlay.highlightRect', {
              x: 1,
              y: 1,
              width: 5,
              height: 5,
              color: red,
            }),
        ],
        [
          'highlightQuad',
          () =>
            side.send('Overlay.highlightQuad', {
              quad: [1, 1, 9, 1, 9, 9, 1, 9],
              color: red,
            }),
        ],
        [
          'highlightFrame',
          () =>
            side.send('Overlay.highlightFrame', {
              frameId: child,
              contentColor: red,
            }),
        ],
        // The top frame's only picks the tool again, which needs no Overlay.enable
        // (InspectorOverlayAgent::highlightFrame).
        [
          'highlightFrame of the top frame',
          () =>
            side.send('Overlay.highlightFrame', {
              frameId: frameTree.frame.id,
              contentColor: red,
            }),
        ],
        [
          'setInspectMode',
          () =>
            side.send('Overlay.setInspectMode', {
              mode: 'none',
              highlightConfig: {},
            }),
        ],
        [
          'setShowGridOverlays',
          () =>
            side.send('Overlay.setShowGridOverlays', {
              gridNodeHighlightConfigs: [],
            }),
        ],
        ['setShowHinge', () => side.send('Overlay.setShowHinge', {})],
        ['setShowViewportSizeOnResize', () => side.send('Overlay.setShowViewportSizeOnResize', { show: false })],
        ['hideHighlight', () => side.send('Overlay.hideHighlight')],
      ];
      const out: string[] = [];
      for (const [name, run] of cases) out.push(`${name}: ${await failure(run)}`);
      results.push(out);
    }
    assert.deepEqual(results[1], results[0]);
    // Puppeteer drops the code of Chrome's errors: an invalid request in Chrome's source
    // (InspectorOverlayAgent::SetInspectTool).
    const code = await page.page.evaluate(() =>
      window.__session.call('Overlay.highlightRect', { x: 1, y: 1, width: 5, height: 5 }).then(
        () => 0,
        (e: { code?: number }) => e.code
      )
    );
    assert.equal(code, -32600);
  } finally {
    await page.page.close();
  }
});

// highlightFrame, and the highlights of the top frame and of an empty config, each against
// Chrome's own overlay, pixel for pixel, on a page of their own: it loads the tests' bundle by its
// URL, so that the overlay loads inspector-overlay.js and accessibility.js from next to it.
test('highlightFrame and highlightNode draw as Chrome draws them', async () => {
  assert.ok(env);
  const p = await openPage(env, [], undefined, { testBundle: true });
  await p.page.setViewport({ width: 600, height: 400, deviceScaleFactor: 1 });
  await p.page.evaluate(() => {
    document.documentElement.style.background = '#fff';
    document.body.insertAdjacentHTML(
      'beforeend',
      `<div id=box style="width:80px;height:30px;margin:10px;background:#eee"></div>
      <iframe id=f srcdoc="hi" style="display:block;width:200px;height:100px;border:5px solid #888;padding:10px;margin:80px 100px"></iframe>`
    );
  });
  // Our session with accessibility.js, as <devtools-anywhere> gives it, for the label's name and role.
  await p.page.evaluate(base => {
    window.__session = window.DevtoolsAnywhere.createCdpSession({
      loadAccessibility: () => import(base + '/packages/devtools-anywhere/dist/accessibility.js'),
    });
  }, env.baseUrl);
  await p.chrome.send('DOM.enable');
  await p.chrome.send('Overlay.enable');
  await p.ours.send('Overlay.enable');
  const frames = () => p.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await p.page.screenshot({ type: 'png' })));
  const tree = async (side: Side) => (await side.send('Page.getFrameTree')).frameTree;
  const hide = (side: Side) => side.send('Overlay.hideHighlight');
  /** Runs `show` on Chrome, then on ours, each followed by hideHighlight: Chrome's pixels, and those that differ. */
  async function compare(show: (side: Side) => Promise<unknown>) {
    await frames();
    const none = await shot();
    const all = { x: 0, y: 0, width: none.width, height: none.height };
    await show(p.chrome);
    await frames();
    const chrome = await shot();
    await hide(p.chrome);
    await show(p.ours);
    // Ours draws once inspector-overlay.js is loaded.
    let ours = await shot();
    for (const start = Date.now(); mismatches(chrome, ours, all, 64) && Date.now() - start < WAIT_LIMIT;) {
      await frames();
      ours = await shot();
    }
    await hide(p.ours);
    await frames();
    return {
      covered: mismatches(chrome, none, all),
      missed: mismatches(chrome, ours, all, 64),
    };
  }
  // The frontend's colors (OverlayModel's highlightFrame).
  const colors = {
    contentColor: { r: 111, g: 168, b: 220, a: 0.66 },
    contentOutlineColor: { r: 255, g: 229, b: 153, a: 0.66 },
  };
  const child = async (side: Side) => (await tree(side)).childFrames?.[0]?.frame.id ?? '';
  try {
    // The owner's content box, outlined, with the label of its border box.
    const frame = await compare(async side =>
      side.send('Overlay.highlightFrame', {
        frameId: await child(side),
        ...colors,
      })
    );
    assert.ok(frame.covered > 10000, `the frame: Chrome's covers ${frame.covered} pixels`);
    assert.equal(frame.missed, 0, `the frame: ${frame.missed} of the ${frame.covered} pixels differ`);
    // An opaque outline, which shows where it lies on the edge.
    const opaque = await compare(async side =>
      side.send('Overlay.highlightFrame', {
        frameId: await child(side),
        contentColor: { r: 0, g: 0, b: 255, a: 0.3 },
        contentOutlineColor: { r: 255, g: 0, b: 0 },
      })
    );
    assert.equal(opaque.missed, 0, `the opaque outline: ${opaque.missed} of the ${opaque.covered} pixels differ`);
    // An accessible name, an ARIA role, classes and no keyboard focus, in the label.
    await p.page.evaluate(() => {
      const f = document.querySelector('#f');
      f?.setAttribute('title', 'Docs');
      f?.setAttribute('role', 'region');
      f?.setAttribute('class', 'a b a');
      f?.setAttribute('tabindex', '-1');
    });
    const named = await compare(async side =>
      side.send('Overlay.highlightFrame', { frameId: await child(side), ...colors })
    );
    assert.equal(named.missed, 0, `the named frame: ${named.missed} of the ${named.covered} pixels differ`);
    // The label's size is the bounding client rect's, fractions and transforms included.
    for (const style of ['width:200.37px', 'transform:scale(1.25);transform-origin:0 0']) {
      await p.page.evaluate(style => {
        const f = document.querySelector<HTMLElement>('#f');
        if (f) f.style.cssText += `;${style}`;
      }, style);
      const sized = await compare(async side =>
        side.send('Overlay.highlightFrame', { frameId: await child(side), ...colors })
      );
      assert.equal(sized.missed, 0, `${style}: ${sized.missed} of the ${sized.covered} pixels differ`);
    }
    // The top frame's takes the highlight away.
    const top = await compare(async side => {
      await side.send('Overlay.highlightNode', {
        nodeId: await nodeId(side, '#box'),
        highlightConfig: { contentColor: { r: 255, g: 0, b: 0 } },
      });
      await side.send('Overlay.highlightFrame', {
        frameId: (await tree(side)).frame.id,
        ...colors,
      });
    });
    assert.equal(top.covered, 0, `the top frame: Chrome's covers ${top.covered} pixels`);
    assert.equal(top.missed, 0, `the top frame: ${top.missed} pixels differ`);
    // An empty config: no color given, no label.
    const empty = await compare(async side =>
      side.send('Overlay.highlightNode', {
        nodeId: await nodeId(side, '#box'),
        highlightConfig: {},
      })
    );
    assert.equal(empty.covered, 0, `an empty config: Chrome's covers ${empty.covered} pixels`);
    assert.equal(empty.missed, 0, `an empty config: ${empty.missed} pixels differ`);
  } finally {
    await p.page.close();
  }
});

// An overlay whose data cannot be computed (here a page that broke getClientRects on its element)
// is left out of the frame: the others are drawn, and still follow the page on the next frames.
test('a persistent overlay that fails to compute leaves the others drawn, frame after frame', async () => {
  assert.ok(env);
  const page = await openPage(env, [], undefined, { testBundle: true });
  try {
    await page.page.evaluate(() => {
      document.body.insertAdjacentHTML(
        'beforeend',
        `<div id=bad style="container-type:size;width:50px;height:50px"></div>
        <div id=good style="container-type:size;width:60px;height:60px"></div>`
      );
      const bad = document.getElementById('bad');
      if (bad)
        bad.getClientRects = () => {
          throw new Error('broken');
        };
    });
    await page.ours.send('Overlay.enable');
    const { root } = await page.ours.send('DOM.getDocument', { depth: -1 });
    const id = async (selector: string) =>
      (await page.ours.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId;
    const config = { containerBorder: { color: { r: 255, g: 0, b: 0 } } };
    await page.ours.send('Overlay.setShowContainerQueryOverlays', {
      containerQueryHighlightConfigs: [
        { nodeId: await id('#bad'), containerQueryContainerHighlightConfig: config },
        { nodeId: await id('#good'), containerQueryContainerHighlightConfig: config },
      ],
    });
    /** The width of the container drawn, once drawn. */
    const drawnWidth = async () => {
      for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
        const width = await page.page.evaluate(
          () =>
            new Promise<number | undefined>(r =>
              requestAnimationFrame(() => {
                const calls = window.__devtoolsAnywhereTest.overlay.drawnCalls() as [string, unknown][];
                const data = calls[0]?.[1] as { containerBorder?: number[] } | undefined;
                const path = data?.containerBorder;
                r(calls.length === 1 && path ? Number(path[4]) - Number(path[1]) : undefined);
              })
            )
        );
        if (width !== undefined) return width;
      }
      throw new Error('nothing drawn');
    };
    assert.equal(await drawnWidth(), 60);
    await page.page.evaluate(() => document.getElementById('good')?.style.setProperty('width', '90px'));
    for (const start = Date.now(); (await drawnWidth()) !== 90 && Date.now() - start < WAIT_LIMIT;);
    assert.equal(await drawnWidth(), 90);
  } finally {
    await page.page.close();
  }
});
