// Isolation mode (Overlay.setShowIsolatedElements), against Chrome's: the mask and the three
// resizers, which Blink hands Chrome's overlay as drawIsolatedElementHighlight's data
// (inspector_highlight.cc, BuildIsolatedElementInfo) and the overlay paints, pixel for pixel; and
// dragging the resizers through Input.dispatchMouseEvent and the browser's own input: the inline
// size written, and what the page sees of the drag. The page loads the tests' bundle by its URL,
// so that the overlay loads inspector-overlay.js from next to it, as on a real page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { decodePng, mismatches, type Pixels } from '../../../../test-support/png-pixels.ts';

let env: Env | undefined;
let t: TestPage;

/** Each element's inline style, put back after each test. */
const ELEMENTS: Record<string, string> = {
  // content-box, with a padding and a border: the size Chrome starts from is the content's.
  cb: 'left:60px;top:40px;width:80px;height:50px;padding:10px;border:5px solid #888',
  // border-box: the hole Chrome clears is its size from the content box's corner, past the content.
  bb: 'left:260px;top:40px;width:100px;height:70px;padding:10px;border:5px solid #888;box-sizing:border-box',
  // Rotated: the resizers turn with it, the hole does not.
  rot: 'left:80px;top:220px;width:90px;height:60px;padding:4px;border:3px solid #888;transform:rotate(20deg)',
  // Fractional sizes and places.
  frac: 'left:330.3px;top:230.6px;width:80.5px;height:50.25px;padding:2.5px;border:1.5px solid #888',
  // Classic scrollbars: the content box Blink takes ends at them.
  scroller: 'left:460px;top:150px;width:90px;height:70px;padding:6px;border:2px solid #888;overflow:scroll',
  // A scrollbar gutter kept without scrolling: the content box ends at it too.
  gutter:
    'left:200px;top:140px;width:70px;height:40px;padding:3px;border:2px solid #888;overflow:hidden;scrollbar-gutter:stable',
  // Scrollable but showing no scrollbar, with fractional sizes: rounding is no scrollbar.
  autofrac: 'left:470.4px;top:280.3px;width:60.6px;height:40.4px;border:1.3px solid #888;overflow:auto',
};

/** An element whose height resizer is over the page's iframe below it. */
const OVER = 'left:30px;top:290px;width:100px;height:30px';

// #scroller's and #gutter's scrollbars styled, so that they take room on every platform (the Mac's overlay ones do not).
const PAGE = `<style>body { margin: 0 } .b { position: absolute; background: #ddd }
#scroller::-webkit-scrollbar, #gutter::-webkit-scrollbar { width: 15px; height: 15px; background: #aaa }</style>
<div id=bg style="position:absolute;left:450px;top:20px;width:120px;height:100px;display:grid;grid-template-columns:1fr 1fr;gap:10px;background:#cfc"><i>a</i><i>b</i></div>
${Object.entries(ELEMENTS)
  .map(([id, style]) => `<div id=${id} class=b style="${style}"></div>`)
  .join('\n')}
<span id=inline style="font-size:30px;padding:4px">inline text</span>
<svg style="position:absolute;left:200px;top:300px" width=120 height=80><rect id=svgrect x=10 y=10 width=80 height=50 fill=#ccc /></svg>
<div id=over class=b style="${OVER}"></div>
<iframe id=frame srcdoc="frame" style="position:absolute;left:20px;top:325px;width:160px;height:60px;border:0"></iframe>`;

setUpAndTearDown(
  async () => {
    // With scrollbars, as on a real page: #scroller's take room.
    env = await launch([], { ignoreDefaultArgs: ['--hide-scrollbars'] });
    t = await openPage(env, [], undefined, { testBundle: true });
    await t.page.setViewport({ width: 600, height: 400, deviceScaleFactor: 1 });
    await t.page.evaluate(html => {
      document.body.insertAdjacentHTML('beforeend', html);
      document.documentElement.style.background = '#fff';
    }, PAGE);
    await t.chrome.send('DOM.enable');
    await t.chrome.send('Overlay.enable');
    await t.ours.send('Overlay.enable');
  },
  () => env?.close()
);

/** Waits for the next frames. */
const frames = () => t.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

const shot = async (): Promise<Pixels> => decodePng(new Uint8Array(await t.page.screenshot({ type: 'png' })));

/**
 * Waits for our overlay to draw `count` isolated elements (inspector-overlay.js loads first), or for
 * a while when another layer (highlightNode's) drew last.
 */
async function drawn(count: number) {
  for (let i = 0; i < 100; i++) {
    await frames();
    const calls = await t.page.evaluate(() => window.__devtoolsAnywhereTest.overlay.drawnCalls());
    if (calls.filter(c => c[0] === 'drawIsolatedElementHighlight').length === count) return;
  }
}

async function nodeId(side: Side, id: string): Promise<number> {
  const { root } = await side.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` });
  return nodeId;
}

const CONFIG: Protocol.Overlay.IsolationModeHighlightConfig = {
  maskColor: { r: 0, g: 0, b: 120, a: 0.5 },
  resizerColor: { r: 255, g: 0, b: 0, a: 1 },
};

const isolate = async (side: Side, ids: string[]) =>
  side.send('Overlay.setShowIsolatedElements', {
    isolatedElementHighlightConfigs: await Promise.all(
      ids.map(async id => ({ nodeId: await nodeId(side, id), isolationModeHighlightConfig: CONFIG }))
    ),
  });

/** Shows the isolation of `ids` on `side`, and waits till it is drawn and its resizers can be dragged. */
async function show(side: Side, ids: string[], also?: (side: Side) => Promise<unknown>) {
  await isolate(side, ids);
  // After: Chrome takes a highlight away when a persistent overlay is set after it.
  await also?.(side);
  // Chrome's overlay takes its resizers' paths when it draws, a frame after the command.
  if (side === t.chrome) await frames();
  else await drawn(ids.length);
  await frames();
}

async function hide(side: Side) {
  await side.send('Overlay.setShowIsolatedElements', { isolatedElementHighlightConfigs: [] });
  await side.send('Overlay.setShowGridOverlays', { gridNodeHighlightConfigs: [] });
  await side.send('Overlay.hideHighlight');
  await t.page.evaluate(elements => {
    for (const [id, style] of Object.entries(elements)) document.getElementById(id)?.setAttribute('style', style);
  }, ELEMENTS);
  await frames();
}

/**
 * How far a pixel of ours may be from Chrome's, per channel: the translucent mask blended over the
 * page is a unit off here and there, and the rotated element's edges are antialiased a little
 * differently. Measured: a unit or two but on the rotated element's edges, of which some 70
 * pixels are more than 32 off; a resizer 1px off makes 150 or more past that, one 16px wide
 * instead of 20 some 600.
 */
const TOLERANCE = 32;
const MAX_MISSED = 100;

/** How many pixels Chrome's overlay covers, and how many of them ours draws otherwise. */
async function compare(ids: string[], also?: (side: Side) => Promise<unknown>) {
  await frames();
  const none = await shot();
  await show(t.chrome, ids, also);
  const chrome = await shot();
  await hide(t.chrome);
  await show(t.ours, ids, also);
  const ours = await shot();
  await hide(t.ours);
  const all = { x: 0, y: 0, width: chrome.width, height: chrome.height };
  return { covered: mismatches(chrome, none, all), missed: mismatches(chrome, ours, all, TOLERANCE) };
}

for (const id of Object.keys(ELEMENTS))
  test(`#${id} isolated is painted as Chrome paints it`, async () => {
    const { covered, missed } = await compare([id]);
    assert.ok(covered > 10000, `Chrome's covers ${covered} pixels`);
    assert.ok(missed < MAX_MISSED, `${missed} of the ${covered} pixels differ`);
  });

test('an element laid out as no box of its own is not isolated, as in Chrome', async () => {
  // An inline box and an SVG shape have no LayoutBox, of which Blink makes the data: nothing drawn.
  for (const id of ['inline', 'svgrect']) {
    await frames();
    const none = await shot();
    const painted = async (side: Side) => {
      await isolate(side, [id]);
      for (let i = 0; i < 5; i++) await frames();
      const pixels = await shot();
      await hide(side);
      return mismatches(pixels, none, { x: 0, y: 0, width: none.width, height: none.height });
    };
    assert.equal(await painted(t.chrome), 0, `Chrome's, #${id}`);
    assert.equal(await painted(t.ours), 0, `ours, #${id}`);
  }
});

test('an element isolated on a scrolled page is painted as Chrome paints it', async () => {
  await t.page.evaluate(() => {
    const spacer = document.createElement('div');
    spacer.id = 'spacer';
    spacer.style.cssText = 'position:absolute;top:0;left:0;width:1px;height:2000px';
    document.body.append(spacer);
    // Without the viewport's scrollbar, which our overlay cannot cover (docs/limitations.md).
    document.documentElement.style.overflow = 'hidden';
    scrollTo(0, 25);
  });
  try {
    const { covered, missed } = await compare(['cb']);
    assert.ok(covered > 10000, `Chrome's covers ${covered} pixels`);
    assert.ok(missed < MAX_MISSED, `${missed} of the ${covered} pixels differ`);
  } finally {
    await t.page.evaluate(() => {
      document.getElementById('spacer')?.remove();
      document.documentElement.style.overflow = '';
      scrollTo(0, 0);
    });
  }
});

test("the mask covers the other persistent overlays and highlightNode's, as Chrome's", async () => {
  const grid = async (side: Side) => {
    await side.send('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [
        {
          nodeId: await nodeId(side, 'bg'),
          gridHighlightConfig: { gridBorderColor: { r: 0, g: 160, b: 0 }, columnGapColor: { r: 0, g: 200, b: 0 } },
        },
      ],
    });
    await side.send('Overlay.highlightNode', {
      nodeId: await nodeId(side, 'bb'),
      highlightConfig: { contentColor: { r: 250, g: 200, b: 0 }, paddingColor: { r: 0, g: 200, b: 200 } },
    });
  };
  const { covered, missed } = await compare(['cb'], grid);
  assert.ok(covered > 10000, `Chrome's covers ${covered} pixels`);
  assert.ok(missed < MAX_MISSED, `${missed} of the ${covered} pixels differ`);
});

test("the hole clears highlightNode's highlight under it, as Chrome's", async () => {
  // Chrome draws the highlight and the persistent overlays on one canvas, the highlight first: the
  // hole's clearRect clears it. #cb's content in the hole, its padding and border under the mask;
  // #bb's hole, its border-box size from its content's corner, part of its padding too; and a grid
  // highlight's parts, which the highlight's drawing code draws.
  for (const [id, highlighted] of [
    ['cb', 'cb'],
    ['bb', 'bb'],
    ['bg', 'bg'],
  ])
    await (async () => {
      const highlight = async (side: Side) =>
        side.send('Overlay.highlightNode', {
          nodeId: await nodeId(side, highlighted ?? ''),
          highlightConfig: {
            contentColor: { r: 250, g: 200, b: 0 },
            paddingColor: { r: 0, g: 200, b: 200 },
            borderColor: { r: 200, g: 0, b: 200 },
            gridHighlightConfig: { columnGapColor: { r: 0, g: 200, b: 0 }, gridBorderColor: { r: 0, g: 100, b: 0 } },
          },
        });
      const { covered, missed } = await compare([id ?? ''], highlight);
      assert.ok(covered > 10000, `${id}, ${highlighted}: Chrome's covers ${covered} pixels`);
      assert.ok(missed < MAX_MISSED, `${id}, ${highlighted}: ${missed} of the ${covered} pixels differ`);
    })();
});

/** A point of `id`'s content box, at local coordinates from its top left (past its edges for a resizer). */
async function contentPoint(id: string, at: (width: number, height: number) => [number, number]) {
  const { model } = await t.chrome.send('DOM.getBoxModel', { nodeId: await nodeId(t.chrome, id) });
  const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, , , x4 = 0, y4 = 0] = model.content;
  const width = Math.hypot(x2 - x1, y2 - y1);
  const height = Math.hypot(x4 - x1, y4 - y1);
  const [u, v] = at(width, height);
  return {
    x: x1 + ((x2 - x1) * u) / width + ((x4 - x1) * v) / height,
    y: y1 + ((y2 - y1) * u) / width + ((y4 - y1) * v) / height,
  };
}

const RESIZERS = {
  width: (w: number, h: number): [number, number] => [w + 10, h / 2],
  height: (w: number, h: number): [number, number] => [w / 2, h + 10],
  bidirection: (w: number, h: number): [number, number] => [w + 10, h + 10],
};

type Move = [dx: number, dy: number];

/** The page's pointer and mouse events, as their types, from when `record` is called. */
const EVENTS = [
  'pointerover',
  'pointerout',
  'pointerdown',
  'pointermove',
  'pointerup',
  'mouseover',
  'mouseout',
  'mousedown',
  'mousemove',
  'mouseup',
  'click',
  'contextmenu',
];
const record = () =>
  t.page.evaluate(types => {
    const w = window as unknown as { __log?: string[]; __logging?: boolean };
    w.__log = [];
    if (w.__logging) return;
    w.__logging = true;
    // With the target: an element of ours would be no page element.
    for (const type of types)
      document.addEventListener(
        type,
        e => w.__log?.push(`${e.type} ${(e.target as Element).localName}#${(e.target as Element).id}`),
        true
      );
  }, EVENTS);
const recorded = () => t.page.evaluate(() => (window as unknown as { __log: string[] }).__log.splice(0));

/**
 * Drags `id`'s resizer on `side` by Input.dispatchMouseEvent: a move onto it, a press, `moves` from
 * there, a release where the last left off. The element's inline style after, and the page's events
 * from the press to the release. The moves say the left button is held (`button`) when `held`, as
 * the browser's own input does: Chrome's overlay then has them all; else the page gets them too.
 * Frames go by after each step: the hover is taken again in the frame after the one that lays the new
 * size out, and whether that came before the next step would depend on how fast the machine is.
 */
async function drag(side: Side, id: string, resizer: keyof typeof RESIZERS, moves: Move[], held = false) {
  await show(side, [id]);
  const start = await contentPoint(id, RESIZERS[resizer]);
  const mouse = async (type: string, x: number, y: number, buttons: number) => {
    await side.send('Input.dispatchMouseEvent', {
      type: type as 'mouseMoved',
      x,
      y,
      button: type === 'mouseMoved' && (!held || !buttons) ? 'none' : 'left',
      buttons,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await frames();
    await frames();
  };
  await mouse('mouseMoved', start.x, start.y, 0);
  await record();
  await mouse('mousePressed', start.x, start.y, 1);
  let at = start;
  for (const [dx, dy] of moves) {
    at = { x: start.x + dx, y: start.y + dy };
    await mouse('mouseMoved', at.x, at.y, 1);
  }
  await mouse('mouseReleased', at.x, at.y, 0);
  const events = await recorded();
  const style = await t.page.evaluate(id => document.getElementById(id)?.style.cssText, id);
  await hide(side);
  // Off the element, so that the next drag starts from the same hover.
  await mouse('mouseMoved', 1, 399, 0);
  return { style, events };
}

const both = async (run: (side: Side) => Promise<unknown>) => {
  const chrome = await run(t.chrome);
  const ours = await run(t.ours);
  assert.deepEqual(ours, chrome);
  return chrome;
};

for (const id of Object.keys(ELEMENTS))
  for (const resizer of Object.keys(RESIZERS) as (keyof typeof RESIZERS)[])
    test(`dragging #${id}'s ${resizer} resizer by (30, 20) writes what Chrome writes`, async () => {
      const result = await both(side =>
        drag(side, id, resizer, [
          [10, 5],
          [30, 20],
        ])
      );
      assert.match(String((result as { style: string }).style), /!important/);
    });

test('a drag by fractions of a pixel is rounded as in Chrome', async () => {
  for (const resizer of Object.keys(RESIZERS) as (keyof typeof RESIZERS)[])
    await both(side =>
      drag(side, 'frac', resizer, [
        [0.4, 0.6],
        [30.6, 20.4],
        [-0.5, 7.5],
      ])
    );
});

test('a drag below zero leaves the size as Chrome leaves it', async () => {
  for (const resizer of Object.keys(RESIZERS) as (keyof typeof RESIZERS)[])
    await both(side =>
      drag(side, 'cb', resizer, [
        [20, 20],
        // Each resizer's point stays in the viewport.
        [-100, -70],
      ])
    );
});

test('a drag out of the window ends as in Chrome', async () => {
  for (const held of [false, true])
    await both(side =>
      drag(
        side,
        'bb',
        'bidirection',
        [
          [20, 10],
          [400, 400],
          [40, 30],
        ],
        held
      )
    );
  // Out by the left, released there.
  await both(side =>
    drag(side, 'cb', 'width', [
      [20, 20],
      [-200, 0],
    ])
  );
});

test('the page sees no event of a drag, as in Chrome', async () => {
  const result = await both(side =>
    drag(
      side,
      'cb',
      'width',
      [
        [10, 0],
        [30, 0],
      ],
      true
    )
  );
  assert.deepEqual((result as { events: string[] }).events, []);
  // Moves without a held button go to the page too.
  await both(side =>
    drag(side, 'cb', 'width', [
      [10, 0],
      [30, 0],
    ])
  );
});

test("a press off the resizers goes to the page, as Chrome's", async () => {
  // The hole and the mask alike: the page under them gets the press.
  for (const [dx, dy] of [
    [-40, 0],
    [-60, 100],
  ] as Move[])
    await both(async side => {
      await show(side, ['cb']);
      const at = await contentPoint('cb', (w, h) => [w / 2 + dx, h / 2 + dy]);
      await record();
      for (const type of ['mousePressed', 'mouseReleased'] as const)
        await side.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
      const events = await recorded();
      await hide(side);
      return events.filter(e => !/^\w+(over|out|move) /.test(e));
    });
});

test("the browser's own mouse drags a resizer as Chrome's, the page seeing nothing from press to release", async () => {
  await both(async side => {
    await show(side, ['rot']);
    const start = await contentPoint('rot', RESIZERS.bidirection);
    await t.page.mouse.move(start.x, start.y);
    await record();
    await t.page.mouse.down();
    await t.page.mouse.move(start.x + 15, start.y + 5);
    await t.page.mouse.move(start.x + 30, start.y + 20);
    await t.page.mouse.up();
    // Without the boundary events: the element grows under the pointer, and the page's hover
    // follows it when the browser next hit-tests after the layout changed, in Chrome as in ours,
    // whenever that is (before the release or after). Their target differs: the page's element
    // under the resizer in Chrome, ours over it in ours (docs/limitations.md, layout-overlays).
    const events = (await recorded()).filter(e => !/^\w+(over|out|enter|leave) /.test(e));
    const style = await t.page.evaluate(() => document.getElementById('rot')?.style.cssText);
    await hide(side);
    await t.page.mouse.move(1, 399);
    return { events, style };
  });
});

test("the browser's own mouse dragging a resizer over an iframe of the page keeps it as Chrome's", async () => {
  // The resizers move as the element grows, redrawn between the moves; over the iframe, the moves
  // and the release are still the overlay's, and the next press is the page's again. #cb's width
  // resizer dragged onto the iframe, and #over's height resizer, over the iframe from the press.
  for (const [id, resizer, moves] of [
    [
      'cb',
      'width',
      [
        [5, 100],
        [10, 270],
        [20, 280],
      ],
    ],
    [
      'over',
      'height',
      [
        [3, 5],
        [6, 15],
        [10, 30],
      ],
    ],
  ] as const)
    await both(async side => {
      await show(side, [id]);
      const start = await contentPoint(id, RESIZERS[resizer]);
      await t.page.mouse.move(start.x, start.y);
      await t.page.mouse.down();
      for (const [dx, dy] of moves) {
        await t.page.mouse.move(start.x + dx, start.y + dy);
        await frames();
      }
      await t.page.mouse.up();
      await frames();
      const style = await t.page.evaluate(id => document.getElementById(id)?.style.cssText, id);
      await hide(side);
      await t.page.evaluate(style => document.getElementById('over')?.setAttribute('style', style), OVER);
      await record();
      await t.page.mouse.click(400, 380);
      const events = (await recorded()).filter(e => /^(mousedown|mouseup|click) /.test(e));
      await t.page.mouse.move(1, 399);
      return { style, events };
    });
});

test("a touch dragging a resizer resizes nothing and leaves no drag going, as Chrome's", async () => {
  // Chrome's overlay listens to mouse events, and a touch drag makes none (only a tap does, after
  // it): the touch's pointer events reach it but do not resize. A pen's do, as a mouse's.
  const cdp = await t.page.createCDPSession();
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  try {
    await both(async side => {
      await show(side, ['rot']);
      const start = await contentPoint('rot', RESIZERS.bidirection);
      await touch('touchStart', start.x, start.y);
      await touch('touchMove', start.x + 15, start.y + 5);
      await touch('touchMove', start.x + 30, start.y + 20);
      await touch('touchEnd');
      await frames();
      // A click after it, off the resizers: the page's, with no resize to where it is.
      await record();
      await t.page.mouse.click(5, 395);
      await frames();
      const events = (await recorded()).filter(e => /^(mousedown|mouseup|click) /.test(e));
      const style = await t.page.evaluate(() => document.getElementById('rot')?.style.cssText);
      await hide(side);
      return { events, style };
    });
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp.detach();
  }
});
