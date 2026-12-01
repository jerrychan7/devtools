import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

// The page's boundary events (over, out, enter, leave) as the mouse moves between elements, into a
// same-origin iframe and out of the viewport, and where input out of the viewport goes.

let env: Env | undefined;
let t: TestPage;

const RECORDED = [
  'pointerover',
  'pointerenter',
  'pointerout',
  'pointerleave',
  'pointermove',
  'pointerdown',
  'pointerup',
  'mouseover',
  'mouseenter',
  'mouseout',
  'mouseleave',
  'mousemove',
  'mousedown',
  'mouseup',
  'click',
  'auxclick',
  'contextmenu',
  'wheel',
  'touchstart',
  'touchend',
];

/**
 * Puts #box, #inner and the same-origin #frame (with #frame-box and #frame-inner) at the top of
 * the page, in place of any earlier ones, recording the events of the page and of the iframe's.
 */
const build = () =>
  t.page.evaluate(RECORDED => {
    document.getElementById('box')?.remove();
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<div id="box" style="position: fixed; inset: 0; z-index: 1">
        <div id="inner" style="position: absolute; left: 100px; top: 100px; width: 100px; height: 100px"></div>
        <iframe id="frame" style="position: absolute; left: 250px; top: 250px; width: 200px; height: 200px; border: 0"></iframe>
      </div>`
    );
    const events = (window.__inputEvents ??= []);
    /** `#id`, the tag name, `document` or `null`; `frame:` before what is in the iframe. */
    const name = (node: EventTarget | null) => {
      if (!node || !('nodeType' in node)) return String(node);
      const n = node as Node;
      const own = n.nodeType === 9 ? 'document' : (n as Element).id || n.nodeName.toLowerCase();
      return (n.ownerDocument ?? n) === document ? own : `frame:${own}`;
    };
    // Enter and leave on the document: Chrome sends them only to a document with listeners for
    // them, which listeners on its window are not.
    const record = (win: Window) => {
      for (const type of RECORDED)
        (/enter|leave/.test(type) ? win.document : win).addEventListener(
          type,
          e => {
            const m = e as MouseEvent;
            events.push(`${type} ${name(e.target)} < ${name(m.relatedTarget)} ${m.clientX},${m.clientY} ${m.buttons}`);
          },
          true
        );
    };
    const top = window as Window & { __recording?: boolean };
    if (!top.__recording) record(window);
    top.__recording = true;
    const frame = document.getElementById('frame') as HTMLIFrameElement;
    const inner = frame.contentDocument;
    if (inner?.defaultView) {
      inner.body.innerHTML =
        '<div id="frame-box" style="height: 300px"><div id="frame-inner" style="margin: 40px; height: 50px"></div></div>';
      record(inner.defaultView);
    }
  }, RECORDED);

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, []);
    await t.page.setViewport({ width: 800, height: 600 });
    await build();
  },
  () => env?.close()
);

type Step = {
  type: string;
  x: number;
  y: number;
  button?: string;
  buttons?: number;
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
};
const move = (x: number, y: number, extra: Partial<Step> = {}): Step => ({ type: 'mouseMoved', x, y, ...extra });
const press = (x: number, y: number, button = 'left'): Step => ({ type: 'mousePressed', x, y, button, clickCount: 1 });
const release = (x: number, y: number, button = 'left'): Step => ({
  type: 'mouseReleased',
  x,
  y,
  button,
  clickCount: 1,
});

/** A step that is not a mouse command: run on the side, such as a change to the page. */
type Action = (side: Side) => Promise<unknown>;
/** Runs a function in the page. */
const inPage =
  (fn: () => void): Action =>
  () =>
    t.page.evaluate(fn);

/**
 * Starts each case with the mouse on #box (a page changed by the last case built again), then
 * returns what the page saw of the steps.
 */
async function run(side: Side, steps: (Step | Action)[]) {
  if (changed) await build();
  changed = steps.some(step => typeof step === 'function');
  await side.send('Input.dispatchMouseEvent', move(50, 50) as never);
  await t.page.evaluate(() => {
    if (window.__inputEvents) window.__inputEvents.length = 0;
  });
  for (const step of steps)
    await (typeof step === 'function' ? step(side) : side.send('Input.dispatchMouseEvent', step as never));
  // Give an asynchronous wheel time to arrive.
  await new Promise(r => setTimeout(r, 200));
  return t.page.evaluate(() => window.__inputEvents?.slice() ?? []);
}

let changed = false;

async function same(steps: (Step | Action)[]) {
  const chrome = await run(t.chrome, steps);
  // Chrome's own hover would follow the page's changes on our side: park it off the page.
  await t.chrome.send('Input.dispatchMouseEvent', move(-1, -1) as never);
  const ours = await run(t.ours, steps);
  assert.deepEqual(ours, chrome);
  return ours;
}

test('moving between elements enters and leaves them', async () => {
  const events = await same([move(150, 150), move(50, 50)]);
  assert.ok(events.includes('mouseenter inner < box 150,150 0'));
});

test('a move out of the viewport only leaves the page, by any side', async () => {
  for (const [x, y, x2, y2] of [
    [-10, 50, -20, 60],
    [900, 50, 950, 60],
    [50, 700, 60, 750],
    [50, -1, 60, -20],
  ] as const) {
    const events = await same([move(x, y), move(x2, y2)]);
    assert.ok(events.includes(`mouseleave document < null ${x},${y} 0`));
    assert.ok(!events.some(e => e.startsWith('mousemove')));
  }
});

test('coming back into the viewport enters from the document down', async () => {
  await same([move(-10, 50), move(50, 50)]);
  await same([move(-10, 300), move(300, 300)]);
});

test('a move out of the viewport with a button but no press leaves the page', async () => {
  await same([move(-10, 50, { button: 'left' })]);
  await same([move(-10, 50, { buttons: 1 })]);
});

test('a drag out of the viewport goes on to the root element', async () => {
  const events = await same([
    press(50, 50),
    move(-10, 50, { button: 'left', buttons: 1 }),
    move(-20, 50, { button: 'left', buttons: 1 }),
    release(-20, 50),
    move(50, 50),
  ]);
  assert.ok(events.includes('click html < null -20,50 0'));
});

test('a drag out of the viewport without the button in the moves leaves the page', async () => {
  await same([press(50, 50), move(-10, 50), release(-10, 50)]);
  await same([press(50, 50), move(-10, 50, { buttons: 1 }), release(-10, 50)]);
  // The buttons of a move follow its button when it has no buttons.
  await same([press(50, 50), move(300, 50), release(300, 50)]);
});

test('a press out of the viewport goes to the root element', async () => {
  await same([press(-10, 50), release(-10, 50)]);
  await same([press(-10, 50, 'right'), release(-10, 50, 'right')]);
  await same([move(-10, 50), press(-10, 50), release(-10, 50)]);
});

test('a wheel out of the viewport reaches no page', async () => {
  await same([move(-10, 50), { type: 'mouseWheel', x: -10, y: 50, deltaX: 0, deltaY: 10 }]);
});

test('leaving the viewport from a same-origin iframe', async () => {
  await same([move(300, 300), move(-10, 300)]);
  await same([move(300, 300), move(-10, 300, { buttons: 1 })]);
  await same([move(300, 300), press(300, 300), move(-10, 300, { button: 'left', buttons: 1 }), release(-10, 300)]);
});

test('moving into, inside and out of a same-origin iframe', async () => {
  await same([move(300, 300), move(260, 260), move(300, 300), move(300, 520)]);
});

test('a drag from a same-origin iframe over its parent page', async () => {
  await same([move(300, 300), press(300, 300), move(50, 50, { button: 'left', buttons: 1 }), release(50, 50)]);
});

test('a drag from the page over a same-origin iframe', async () => {
  await same([press(50, 50), move(300, 300, { button: 'left', buttons: 1 }), release(300, 300)]);
  await same([press(50, 50), move(300, 300, { buttons: 1 }), release(300, 300)]);
});

test('a drag inside a same-origin iframe, out of it and back', async () => {
  await same([
    move(300, 300),
    press(300, 300),
    move(260, 260, { button: 'left', buttons: 1 }),
    move(50, 50, { button: 'left', buttons: 1 }),
    move(300, 300, { button: 'left', buttons: 1 }),
    release(300, 300),
  ]);
});

const removeInner = inPage(() => document.getElementById('inner')?.remove());
const removeFrame = inPage(() => document.getElementById('frame')?.remove());

test('a hovered element removed gives way to its ancestor still there', async () => {
  const events = await same([move(150, 150), removeInner, move(160, 160), move(50, 50)]);
  assert.ok(events.includes('mouseover box < box 160,160 0'));
  await same([move(150, 150), removeInner, move(300, 300)]);
  await same([
    move(300, 300),
    inPage(() =>
      (document.getElementById('frame') as HTMLIFrameElement).contentDocument?.getElementById('frame-inner')?.remove()
    ),
    move(305, 305),
  ]);
});

test('a hovered iframe removed takes its document out silently', async () => {
  await same([move(300, 300), removeFrame, move(305, 305), move(50, 50)]);
});

test('a drag goes on to its frame once the pressed element is removed or the frame navigated', async () => {
  await same([
    move(150, 150),
    press(150, 150),
    removeInner,
    move(-10, 50, { button: 'left', buttons: 1 }),
    release(-10, 50),
  ]);
  // Neither the old document nor the top one gets the drag: the new document, which records nothing.
  const events = await same([
    move(300, 300),
    press(300, 300),
    inPage(
      () =>
        new Promise<void>(resolve => {
          const frame = document.getElementById('frame') as HTMLIFrameElement;
          frame.onload = () => resolve();
          frame.srcdoc = '<p>new</p>';
        }) as unknown as void
    ),
    move(50, 50, { button: 'left', buttons: 1 }),
    release(50, 50),
  ]);
  assert.ok(events[events.length - 1]?.startsWith('mousedown frame:frame-inner'));
});

test('a drag ends with its frame removed', async () => {
  await same([
    move(300, 300),
    press(300, 300),
    removeFrame,
    move(50, 50, { button: 'left', buttons: 1 }),
    release(50, 50),
  ]);
});

/** A tap at a point: a real one in Chrome, an emulated one from the mouse in ours, as in the screencast. */
const tap =
  (x: number, y: number): Action =>
  async side => {
    if (side === t.chrome) {
      await side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await side.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await side.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    } else {
      await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
      await side.send('Input.dispatchMouseEvent', press(x, y) as never);
      await side.send('Input.dispatchMouseEvent', release(x, y) as never);
      await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });
    }
  };

test("a tap's mouse events move the mouse's hover, not the pointer's", async () => {
  await same([tap(300, 300)]);
  await same([press(50, 50), tap(150, 150), move(60, 60, { button: 'left', buttons: 1 }), release(60, 60)]);
});

// Touch emulation switched off mid-touch: the mouse's hover starts over, and the release clicks
// nothing, as the touch's press is no mouse press.
test('a mouse drag after a touch left held', async () => {
  const start: Action = async side => {
    if (side === t.chrome) {
      await side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await side.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 150, y: 150 }] });
      await side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    } else {
      await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
      await side.send('Input.dispatchMouseEvent', press(150, 150) as never);
      await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });
    }
  };
  await same([start, move(-10, 50, { button: 'left', buttons: 1 }), release(-10, 50), move(50, 50)]);
});

test('a hovered element moved elsewhere counts as removed', async () => {
  await same([
    move(150, 150),
    inPage(() => {
      const inner = document.getElementById('inner');
      if (inner) document.body.append(inner);
    }),
    move(160, 160),
    move(50, 50),
  ]);
});

test('a hovered element put back in its place, still under the mouse', async () => {
  await same([
    move(150, 150),
    inPage(() => {
      const inner = document.getElementById('inner');
      inner?.parentNode?.append(inner);
    }),
    move(160, 160),
    move(50, 50),
  ]);
});

test("a hovered element's ancestor moved elsewhere", async () => {
  await same([
    move(150, 150),
    inPage(() => {
      const box = document.getElementById('box');
      const wrapper = document.createElement('div');
      wrapper.id = 'wrapper';
      document.body.prepend(wrapper);
      if (box) wrapper.append(box);
    }),
    move(160, 160),
    move(50, 50),
  ]);
});

/**
 * Puts #host at 500,50 with a shadow tree, open or closed, holding #shadowed (and #button in it),
 * whose events the shadow root records too, before the window's, as `shadow:` and their own target.
 */
const shadowHost =
  (mode: 'open' | 'closed'): Action =>
  () =>
    t.page.evaluate(
      `(RECORDED => {
        const host = document.createElement('div');
        host.id = 'host';
        host.style.cssText = 'position: absolute; left: 500px; top: 50px; width: 100px; height: 100px';
        const root = host.attachShadow({ mode: '${mode}' });
        root.innerHTML = '<div id="shadowed" style="width: 100px; height: 100px"><button id="button">b</button></div>';
        window.__shadowed = root.firstChild;
        const name = n => (n ? n.id || n.localName : null);
        for (const type of RECORDED)
          root.addEventListener(type, e => window.__inputEvents.push('shadow:' + type + ' ' + name(e.target) + ' < ' + name(e.relatedTarget)), true);
        document.getElementById('box').append(host);
      })(${JSON.stringify(RECORDED)})`
    );
const removeShadowed = inPage(() => (window as unknown as { __shadowed: Element }).__shadowed.remove());

test('input in a shadow tree goes to its element', async () => {
  for (const mode of ['open', 'closed'] as const)
    await same([shadowHost(mode), move(550, 100), press(510, 55), release(510, 55), move(50, 50)]);
});

test('a hovered element removed in a shadow tree gives way to its host', async () => {
  for (const mode of ['open', 'closed'] as const)
    await same([shadowHost(mode), move(550, 100), removeShadowed, move(555, 105), move(50, 50)]);
});

/** Puts #slot-host at 500,200, focusable, whose shadow tree slots #light and holds #span. */
const slotHost = inPage(() => {
  const host = document.createElement('div');
  host.id = 'slot-host';
  host.tabIndex = 0;
  host.style.cssText = 'position: absolute; left: 500px; top: 200px; width: 100px; height: 100px';
  host.innerHTML = '<div id="light" style="height: 50px"></div>';
  host
    .attachShadow({ mode: 'open' })
    .append(
      Object.assign(document.createElement('div'), { id: 'wrap', innerHTML: '<slot></slot>' }),
      Object.assign(document.createElement('span'), { id: 'span', textContent: 'span' })
    );
  document.getElementById('box')?.append(host);
});
const focused = inPage(() => window.__inputEvents?.push(`focus ${document.activeElement?.id ?? ''}`));

test('input over an element slotted into a shadow tree goes to it', async () => {
  await same([slotHost, move(510, 210), press(510, 210), release(510, 210), move(50, 50)]);
});

test('a press on an unfocusable element in a shadow tree focuses its host', async () => {
  await same([slotHost, focused, press(505, 255), release(505, 255), focused]);
});

test('a shadow host removed while its shadow tree is hovered', async () => {
  await same([
    shadowHost('open'),
    move(550, 100),
    inPage(() => document.getElementById('host')?.remove()),
    move(555, 105),
  ]);
});
