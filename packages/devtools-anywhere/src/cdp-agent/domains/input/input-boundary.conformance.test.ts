import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { frames as framesOf, inputFence } from '../../../../test-support/waits.ts';
import { PAGE_WAIT_LIMIT } from '../../../../test-support/until.ts';

// The page's boundary events (over, out, enter, leave) as the mouse moves between elements, into a
// same-origin iframe and out of the viewport, and where input out of the viewport goes.

let env: Env | undefined;
let t: TestPage;

const RECORDED = [
  'pointerover',
  'pointerenter',
  'pointerout',
  'pointerleave',
  'pointercancel',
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
  modifiers?: number;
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

/** The request a page held in its thread makes, to tell that it is held. */
const HELD = '/held-for-input';

/**
 * Changes the page, then sends mouse commands with no frame of the page before or between them. In a
 * frame there the hover would be taken again at the mouse's last point, for the change: whether one
 * comes depends on how fast the machine is. Ours does it all in one task. Chrome's input comes from
 * another process: the page's thread is held until the input is pending, then changes the page. A page
 * is not told of pending mouse input out of its viewport: a key released after the commands tells it.
 */
const changeThen =
  (change: () => void, ...steps: Step[]): Action =>
  async side => {
    if (side === t.ours) {
      await t.page.evaluate(
        `(${change.toString()})();
        Promise.all(${JSON.stringify(steps)}.map(step => window.__session.call('Input.dispatchMouseEvent', step)))`
      );
      return;
    }
    const session = await t.page.createCDPSession();
    try {
      await session.send('Fetch.enable', { patterns: [{ urlPattern: `*${HELD}` }] });
      // The browser tells of the request, whatever the page's thread is held by.
      const sent = new Promise<unknown>((resolve, reject) =>
        session.once('Fetch.requestPaused', ({ requestId }) => {
          const input = Promise.all([
            ...steps.map(step => side.send('Input.dispatchMouseEvent', step as never)),
            side.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft' }),
          ]);
          session
            .send('Fetch.fulfillRequest', { requestId, responseCode: 200 })
            .then(() => input)
            .then(resolve, reject);
        })
      );
      const changed = t.page.evaluate(
        `(() => {
          const held = new XMLHttpRequest();
          held.open('GET', '${HELD}', false);
          held.send();
          const { scheduling } = navigator;
          for (const start = performance.now(); !scheduling.isInputPending({ includeContinuous: true }); )
            if (performance.now() - start > ${PAGE_WAIT_LIMIT}) throw new Error('timed out waiting for the input to be pending');
          (${change.toString()})();
        })()`
      );
      await Promise.all([changed, sent]);
    } finally {
      await session.detach();
    }
  };

/**
 * Starts each case with the mouse on #box (a page changed by the last case built again), then
 * returns what the page saw of the steps.
 */
async function run(side: Side, steps: (Step | Action)[]) {
  if (changed) await build();
  changed = steps.some(step => typeof step === 'function');
  await side.send('Input.dispatchMouseEvent', move(50, 50) as never);
  await t.page.evaluate(() => {
    // A drag of an earlier case leaves text selected. Chrome takes a press on it, once held for 150 ms,
    // as the start of a drag and drop of that text, which cancels the pointer and keeps the mouse.
    getSelection()?.removeAllRanges();
    if (window.__inputEvents) window.__inputEvents.length = 0;
  });
  for (const step of steps)
    await (typeof step === 'function' ? step(side) : side.send('Input.dispatchMouseEvent', step as never));
  // A wheel reaches the page after Chrome answered it; then the frames an event too many could come in.
  await inputFence(t);
  await framesOf(t.page, 12);
  const events = await t.page.evaluate(() => window.__inputEvents?.slice() ?? []);
  // Off the page, so that this side's hover does not follow the page's changes while the other runs.
  await side.send('Input.dispatchMouseEvent', move(-1, -1) as never);
  return events;
}

let changed = false;

async function same(steps: (Step | Action)[]) {
  const chrome = await run(t.chrome, steps);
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

/**
 * Lets three frames go by: Chrome updates the hover at the start of the frame after the one that
 * lays a change out.
 */
const frames = inPage(
  () =>
    new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    ) as unknown as void
);

const removeInner = () => document.getElementById('inner')?.remove();
const removeFrame = () => document.getElementById('frame')?.remove();

test('a hovered element removed gives way to its ancestor still there', async () => {
  const events = await same([move(150, 150), changeThen(removeInner, move(160, 160)), move(50, 50)]);
  assert.ok(events.includes('mouseover box < box 160,160 0'));
  await same([move(150, 150), changeThen(removeInner, move(300, 300))]);
  await same([
    move(300, 300),
    changeThen(
      () =>
        (document.getElementById('frame') as HTMLIFrameElement).contentDocument
          ?.getElementById('frame-inner')
          ?.remove(),
      move(305, 305)
    ),
  ]);
});

test('a hovered iframe removed takes its document out silently', async () => {
  await same([move(300, 300), changeThen(removeFrame, move(305, 305)), move(50, 50)]);
});

test('a drag goes on to its frame once the pressed element is removed or the frame navigated', async () => {
  // The hover is taken again for the removal before the drag goes on.
  await same([
    move(150, 150),
    press(150, 150),
    inPage(removeInner),
    frames,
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

test('a press or release out of the viewport leaves the page when it had yet to follow a change', async () => {
  const nudge = () => {
    const box = document.getElementById('box');
    if (box) box.style.top = '1px';
  };
  const left = 'mouseleave document < null -10,50 0';
  const heldMove = move(-10, 50, { button: 'left', buttons: 1 });
  for (const change of [removeInner, nudge]) {
    const events = await same([move(150, 150), press(150, 150), changeThen(change, heldMove, release(-10, 50))]);
    assert.equal(events[events.length - 1], left);
  }
  await same([move(150, 150), press(150, 150), changeThen(nudge, move(-10, 50), release(-10, 50))]);
  await same([move(150, 150), changeThen(nudge, press(-10, 50), release(-10, 50))]);
  // Followed before the release, it stays on the root element.
  const settled = await same([move(150, 150), press(150, 150), inPage(nudge), frames, heldMove, release(-10, 50)]);
  assert.ok(!settled.includes(left));
});

test('a drag ends with its frame removed', async () => {
  await same([
    move(300, 300),
    press(300, 300),
    changeThen(removeFrame, move(50, 50, { button: 'left', buttons: 1 })),
    release(50, 50),
  ]);
});

/**
 * Touch emulation switched on or off: Chrome's for real touches, ours for touches from the mouse, as
 * the frontend switches both together.
 */
const emulation =
  (enabled: boolean): Action =>
  async side => {
    await side.send('Emulation.setTouchEmulationEnabled', enabled ? { enabled, maxTouchPoints: 1 } : { enabled });
    if (side === t.ours) await side.send('Emulation.setEmitTouchEventsForMouse', { enabled, configuration: 'mobile' });
  };

/**
 * A touch along the points, under touch emulation already on: a real one in Chrome, one emulated
 * from the mouse in ours, as in the screencast (where the mouse stays the mouse while the touch is
 * off, as Chrome's does).
 */
const touchAlong =
  (first: [number, number], ...rest: [number, number][]): Action =>
  async side => {
    const [x, y] = first;
    if (side === t.chrome) {
      await side.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (const [x, y] of rest)
        await side.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
      await side.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
      await side.send('Input.dispatchMouseEvent', press(x, y) as never);
      for (const [x, y] of rest)
        await side.send('Input.dispatchMouseEvent', move(x, y, { button: 'left', buttons: 1 }) as never);
      const [lx, ly] = rest[rest.length - 1] ?? first;
      await side.send('Input.dispatchMouseEvent', release(lx, ly) as never);
      await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });
    }
  };

/** A tap at a point with touch emulation switched on for it. */
const tap =
  (x: number, y: number): Action =>
  async side => {
    await emulation(true)(side);
    await touchAlong([x, y])(side);
    await emulation(false)(side);
  };

test('the fields of pointer events of a tap and its mouse events', async () => {
  // Only the fields, each once.
  const only = (events: string[]) => [...new Set(events.filter(e => e.startsWith('fields ')))].sort();
  const steps: Action[] = [
    inPage(() => {
      const stop = new AbortController();
      (window as unknown as { __stopFields: AbortController }).__stopFields = stop;
      for (const type of [
        'pointerdown',
        'pointerup',
        'pointerover',
        'pointerout',
        'pointerenter',
        'pointerleave',
        'mouseover',
        'mousemove',
        'mousedown',
        'mouseup',
        'click',
      ])
        window.addEventListener(
          type,
          e => {
            const m = e as PointerEvent;
            window.__inputEvents?.push(
              `fields ${type} ${m.button} ${'pressure' in m ? `${m.pressure} ${m.pointerType}` : '-'} ${m.detail}`
            );
          },
          { capture: true, signal: stop.signal }
        );
    }),
    tap(150, 150),
    inPage(() => (window as unknown as { __stopFields: AbortController }).__stopFields.abort()),
  ];
  const chrome = only(await run(t.chrome, steps));
  assert.deepEqual(only(await run(t.ours, steps)), chrome);
  assert.ok(chrome.length);
});

test("a tap's mouse events move the mouse's hover, not the pointer's", async () => {
  await same([tap(300, 300)]);
  await same([press(50, 50), tap(150, 150), move(60, 60, { button: 'left', buttons: 1 }), release(60, 60)]);
});

// The mouse's hover a tap's mouse events gave an iframe's document gets no leave unless a move went
// in after.
test('the mouse leaving an iframe a tap went into', async () => {
  await same([tap(300, 300), move(50, 50)]);
  await same([tap(300, 300), move(305, 305), move(50, 50)]);
});

// Each touch is a new pointer: its over comes from nothing and it enters from the document down,
// whatever the last touch touched (measured in Chrome 159: in another document, removed since, or
// taken over by a scroll).
test('each touch starts its pointer over', async () => {
  await same([tap(150, 150), tap(50, 50)]);
  await same([tap(300, 300), tap(50, 50)]);
  await same([tap(50, 50), tap(300, 300), tap(260, 260)]);
  const scrolled = await same([
    emulation(true),
    touchAlong([150, 150], [150, 100], [150, 50]),
    touchAlong([50, 50]),
    emulation(false),
  ]);
  assert.ok(scrolled.some(e => e.startsWith('pointercancel inner < null 0,0 0')));
  await same([tap(150, 150), inPage(removeInner), frames, tap(160, 160)]);
});

test('each touch is a new pointer, with an id of its own', async () => {
  const ids = (events: string[]) => {
    const all = events.filter(e => e.startsWith('id ')).map(e => e.split(' '));
    const first = Number(all[0]?.[2]);
    return all.map(([, type, id, kind]) => `${type} ${kind} ${kind === 'touch' ? Number(id) - first : id}`);
  };
  const steps: (Step | Action)[] = [
    inPage(() => {
      const stop = new AbortController();
      (window as unknown as { __stopFields: AbortController }).__stopFields = stop;
      for (const type of ['pointerover', 'pointerdown', 'pointerup', 'click'])
        window.addEventListener(
          type,
          e =>
            window.__inputEvents?.push(
              `id ${type} ${(e as PointerEvent).pointerId} ${(e as PointerEvent).pointerType}`
            ),
          { capture: true, signal: stop.signal }
        );
    }),
    tap(150, 150),
    tap(300, 300),
    press(60, 60),
    release(60, 60),
    tap(50, 50),
    inPage(() => (window as unknown as { __stopFields: AbortController }).__stopFields.abort()),
  ];
  const chrome = ids(await run(t.chrome, steps));
  assert.deepEqual(ids(await run(t.ours, steps)), chrome);
  assert.ok(chrome.includes('click touch 2'));
});

const style = (id: string, css: Partial<CSSStyleDeclaration>) =>
  t.page.evaluate(
    (id, css) => Object.assign((document.getElementById(id) as HTMLElement).style, css),
    id,
    css as never
  );
/** #inner moved off the point 150,150, or onto 50,50. */
const innerAway: Action = () => style('inner', { left: '300px' });
const innerUnder: Action = () => style('inner', { left: '0px', top: '0px' });
/** Runs a function in the iframe's document. */
const inFrame =
  (fn: (doc: Document) => void): Action =>
  () =>
    t.page.evaluate(`(${fn.toString()})(document.getElementById('frame').contentDocument)`);

/** Marks where the change starts, for `follows`. */
const mark = inPage(() => void window.__inputEvents?.push('--'));

/**
 * Like `same`, and the hover was taken again between `mark`, put before the change, and the end of
 * the wait after it: so that no case passes with no events of the change on either side.
 */
async function follows(steps: (Step | Action)[]) {
  const at = steps.indexOf(mark);
  // Up to the wait after the change: a mouse command after it has events of its own.
  const waited = steps.indexOf(frames, at) + 1;
  assert.ok(at >= 0 && waited > 0);
  const end = inPage(() => void window.__inputEvents?.push('=='));
  const events = await same([...steps.slice(0, waited), end, ...steps.slice(waited)]);
  const taken = events.slice(events.indexOf('--'), events.indexOf('=='));
  assert.ok(
    taken.some(e => /^mouse(over|out|leave) /.test(e)),
    events.join('\n')
  );
}

// Measured in Chrome 159: once the page changed under a still mouse, a layout (not a change of style
// alone, such as pointer-events or visibility), a removal or a scroll, Chrome hit-tests again at the
// last point of the mouse's commands (not a wheel's, nor a tap's), at the start of the frame after the
// one that laid the change out: boundary events only, without modifiers, with the buttons held.
test('the hover follows the page changing under a still mouse', async () => {
  await follows([move(150, 150), mark, innerAway, frames, move(50, 50)]);
  await follows([mark, innerUnder, frames]);
  await follows([move(150, 150), mark, inPage(removeInner), frames]);
  await follows([
    move(150, 150),
    mark,
    inPage(() => {
      const wrapper = document.createElement('div');
      wrapper.id = 'wrapper';
      document.body.prepend(wrapper);
      wrapper.append(document.getElementById('box') ?? '');
    }),
    frames,
  ]);
  await follows([
    mark,
    inPage(() => {
      const cover = document.createElement('div');
      cover.id = 'cover';
      cover.style.cssText = 'position: absolute; left: 0; top: 0; width: 100px; height: 100px';
      document.getElementById('box')?.append(cover);
    }),
    frames,
  ]);
  await follows([move(150, 150), mark, () => style('inner', { display: 'none' }), frames]);
  await follows([move(150, 150, { modifiers: 8 }), mark, innerAway, frames]);
});

test('the hover follows a still mouse into, inside and out of a same-origin iframe', async () => {
  await follows([
    move(300, 300),
    mark,
    inFrame(doc => ((doc.getElementById('frame-inner') as HTMLElement).style.marginTop = '200px')),
    frames,
  ]);
  await follows([move(300, 300), mark, inFrame(doc => doc.defaultView?.scrollTo(0, 100)), frames]);
  await follows([move(300, 300), mark, () => style('frame', { left: '500px' }), frames, move(50, 50)]);
  await follows([move(450, 300), mark, () => style('frame', { left: '400px' }), frames, move(50, 50)]);
});

test('the hover follows the page changing under a still mouse with a button held', async () => {
  await follows([move(150, 150), press(150, 150), mark, innerAway, frames, release(150, 150)]);
  await follows([
    move(300, 300),
    press(300, 300),
    mark,
    () => style('frame', { left: '500px' }),
    frames,
    release(300, 300),
  ]);
  // Out of the viewport the press holds the root element; once released, the page is left.
  await follows([press(-10, 50), innerUnder, frames, release(-10, 50), mark, innerAway, frames]);
});

test('the hover after a change is at the last point of the mouse, not of a wheel or a tap', async () => {
  // Chrome's wheel comes later: waited for before the change.
  await follows([{ type: 'mouseWheel', x: 150, y: 150, deltaX: 0, deltaY: 0 }, frames, mark, innerUnder, frames]);
  await follows([tap(150, 150), frames, mark, innerAway, frames]);
  await follows([emulation(true), touchAlong([150, 150]), frames, mark, innerAway, frames, emulation(false)]);
  await follows([emulation(true), mark, innerUnder, frames, emulation(false)]);
});

// Chrome takes the hover before it sends the scroll event; ours, in the scroll's first listeners.
test('the hover follows a scroll of the page under a still mouse', async () => {
  await follows([
    move(150, 150),
    mark,
    inPage(() => {
      const box = document.getElementById('box') as HTMLElement;
      box.style.position = 'absolute';
      document.body.style.height = '3000px';
      const stop = new AbortController();
      (window as unknown as { __stopScroll: AbortController }).__stopScroll = stop;
      addEventListener('scroll', () => window.__inputEvents?.push('scroll'), { signal: stop.signal });
      scrollTo(0, 120);
    }),
    frames,
    inPage(() => {
      (window as unknown as { __stopScroll: AbortController }).__stopScroll.abort();
      document.body.style.height = '';
      scrollTo(0, 0);
    }),
  ]);
});

// Measured in Chrome 159: mostly after the frame callbacks of the frame that lays the change out, and
// before those of the next; at times (the first case after others) already in the first.
test('the hover is updated in the frame after the one that lays the change out', async () => {
  const steps = [
    move(150, 150),
    inPage(() => {
      (document.getElementById('inner') as HTMLElement).style.left = '300px';
      const events = window.__inputEvents ?? [];
      requestAnimationFrame(() => {
        events.push('frame 1');
        requestAnimationFrame(() => requestAnimationFrame(() => events.push('frame 3')));
      });
    }),
    frames,
    frames,
  ];
  const marks = /^frame /;
  const chrome = (await run(t.chrome, steps)).filter(e => !marks.test(e));
  const ours = await run(t.ours, steps);
  assert.deepEqual(
    ours.filter(e => !marks.test(e)),
    chrome
  );
  const over = ours.indexOf('mouseover box < inner 150,150 0');
  assert.ok(ours.indexOf('frame 1') < over && over < ours.indexOf('frame 3'), ours.join('\n'));
});

// Measured in Chrome 159: switching touch emulation on starts the mouse's hover over, without
// events (its pointer events' hover stays); a touch does not.
test("switching touch emulation on starts the mouse's hover over, a touch does not", async () => {
  await same([move(150, 150), emulation(true), emulation(false), move(160, 160)]);
  await same([emulation(true), touchAlong([150, 150]), touchAlong([50, 50]), emulation(false)]);
  // Switched on again while on, it starts over again.
  await same([emulation(true), touchAlong([150, 150]), emulation(true), touchAlong([50, 50]), emulation(false)]);
  await same([emulation(true), touchAlong([150, 150], [155, 150]), touchAlong([50, 50]), emulation(false)]);
  await same([emulation(true), touchAlong([300, 300]), touchAlong([50, 50]), emulation(false)]);
  await same([move(300, 300), emulation(true), touchAlong([260, 260]), emulation(false), move(50, 50)]);
});

// Chrome keeps this touch going into the next one (work/input-touch-pointer-memory.md, a held
// touch): compared taps go before this case.
// Touch emulation switched off mid-touch: the mouse's hover started over as it was switched on, and the
// release clicks nothing, as the touch's press is no mouse press.
test('a mouse drag after a touch left held', async () => {
  const start: Action = async side => {
    if (side === t.chrome) {
      await side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await side.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 150, y: 150 }] });
      await side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    } else {
      await emulation(true)(side);
      await side.send('Input.dispatchMouseEvent', press(150, 150) as never);
      await emulation(false)(side);
    }
  };
  await same([start, move(-10, 50, { button: 'left', buttons: 1 }), release(-10, 50), move(50, 50)]);
});

test('a hovered element moved elsewhere counts as removed', async () => {
  await same([
    move(150, 150),
    changeThen(
      () => {
        const inner = document.getElementById('inner');
        if (inner) document.body.append(inner);
      },
      move(160, 160)
    ),
    move(50, 50),
  ]);
});

test('a hovered element put back in its place, still under the mouse', async () => {
  await same([
    move(150, 150),
    changeThen(
      () => {
        const inner = document.getElementById('inner');
        inner?.parentNode?.append(inner);
      },
      move(160, 160)
    ),
    move(50, 50),
  ]);
});

test("a hovered element's ancestor moved elsewhere", async () => {
  await same([
    move(150, 150),
    changeThen(
      () => {
        const box = document.getElementById('box');
        const wrapper = document.createElement('div');
        wrapper.id = 'wrapper';
        document.body.prepend(wrapper);
        if (box) wrapper.append(box);
      },
      move(160, 160)
    ),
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
const removeShadowed = () => (window as unknown as { __shadowed: Element }).__shadowed.remove();

test('input in a shadow tree goes to its element', async () => {
  for (const mode of ['open', 'closed'] as const)
    await same([shadowHost(mode), move(550, 100), press(510, 55), release(510, 55), move(50, 50)]);
});

test('the hover follows an element of a shadow tree elsewhere moved under a still mouse', async () => {
  for (const mode of ['open', 'closed'] as const)
    await follows([
      shadowHost(mode),
      move(60, 100),
      mark,
      inPage(() => ((window as unknown as { __shadowed: HTMLElement }).__shadowed.style.marginLeft = '-480px')),
      frames,
    ]);
});

test('a hovered element removed in a shadow tree gives way to its host', async () => {
  for (const mode of ['open', 'closed'] as const)
    await same([shadowHost(mode), move(550, 100), changeThen(removeShadowed, move(555, 105)), move(50, 50)]);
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
    changeThen(() => document.getElementById('host')?.remove(), move(555, 105)),
  ]);
});

// Found by the review of 2026-12-01.

test('a hovered element removed by the over of a first entry into an iframe or a shadow tree', async () => {
  await same([
    inPage(() => {
      const inner = (document.getElementById('frame') as HTMLIFrameElement).contentDocument;
      inner?.addEventListener(
        'pointerover',
        e => (e.target as Element).id === 'frame-inner' && (e.target as Element).remove()
      );
    }),
    move(300, 300),
    // At the same point: Chrome may already have updated the hover at the last one after the change.
    move(300, 300),
  ]);
  await same([
    shadowHost('open'),
    inPage(() => {
      const shadowed = (window as unknown as { __shadowed: Element }).__shadowed;
      shadowed.addEventListener('pointerover', () => shadowed.remove());
    }),
    move(550, 100),
    // At the same point: Chrome may already have updated the hover at the last one after the change.
    move(550, 100),
  ]);
});

test('a hovered element and its ancestor removed in one task', async () => {
  // Its ancestor removed, then it moved out of it: what took its place is where the ancestor was.
  await same([
    move(150, 150),
    inPage(() => {
      document.getElementById('box')?.remove();
      document.body.append(document.getElementById('inner') ?? '');
    }),
    // At the same point: Chrome may already have updated the hover at the last one after the change.
    move(150, 150),
  ]);
  // Removed from its shadow tree, then the tree's host removed.
  await same([
    shadowHost('open'),
    move(550, 100),
    inPage(() => {
      (window as unknown as { __shadowed: Element }).__shadowed.remove();
      document.getElementById('host')?.remove();
    }),
    move(550, 100),
  ]);
});

test('a hovered element removed by the listener of an earlier boundary event', async () => {
  await same([
    move(150, 150),
    inPage(() => document.getElementById('inner')?.addEventListener('pointerout', e => (e.target as Element).remove())),
    move(50, 50),
    move(60, 60),
  ]);
  await same([
    move(150, 150),
    inPage(() =>
      document.getElementById('inner')?.addEventListener('pointerleave', () => document.getElementById('box')?.remove())
    ),
    move(50, 50),
    // At the same point: Chrome may already have updated the hover at the last one after the change.
    move(50, 50),
  ]);
  await same([
    inPage(() =>
      document.getElementById('inner')?.addEventListener('pointerover', e => (e.target as Element).remove())
    ),
    move(150, 150),
    // At the same point: Chrome may already have updated the hover at the last one after the change.
    move(150, 150),
  ]);
});

/**
 * Puts #flat-host at 500,200 whose shadow tree has #wrap (focusable, 20px of padding below) slotting
 * #light, then #span; the shadow root records its events as `shadow:`.
 */
const flatHost = inPage(() => {
  const host = document.createElement('div');
  host.id = 'flat-host';
  host.style.cssText = 'position: absolute; left: 500px; top: 200px; width: 100px; height: 100px';
  host.innerHTML = '<div id="light" style="height: 50px"></div>';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML =
    '<div id="wrap" tabindex="0" style="padding-bottom: 20px"><slot id="slot"></slot></div><span id="span">span</span>';
  const name = (n: EventTarget | null) =>
    n && 'nodeType' in n ? (n as Element).id || (n as Node).nodeName : String(n);
  for (const type of ['pointerenter', 'pointerleave', 'mouseenter', 'mouseleave', 'click'])
    root.addEventListener(type, e => window.__inputEvents?.push(`shadow:${type} ${name(e.target)}`), true);
  document.getElementById('box')?.append(host);
});

test('enter, leave and click along the flat tree of a slotted element', async () => {
  await same([flatHost, move(510, 210), move(510, 260), move(510, 290), move(50, 50)]);
  await same([flatHost, focused, press(510, 210), release(510, 260), focused]);
});

test('the button, pressure and detail of pointer and mouse events', async () => {
  const types = [
    'contextmenu',
    'auxclick',
    'pointerover',
    'pointerenter',
    'pointermove',
    'pointerdown',
    'pointerup',
    'pointerout',
    'pointerleave',
    'mouseover',
    'mouseenter',
    'mousemove',
    'mousedown',
    'mouseup',
    'mouseout',
    'mouseleave',
    'click',
  ];
  await same([
    () =>
      t.page.evaluate(types => {
        const stop = new AbortController();
        (window as unknown as { __stopFields: AbortController }).__stopFields = stop;
        for (const type of types)
          window.addEventListener(
            type,
            e => {
              const m = e as PointerEvent;
              window.__inputEvents?.push(
                `fields ${type} ${m.button} ${'pressure' in m ? `${m.pressure} ${m.pointerId} ${m.pointerType}` : '-'} ${m.detail}`
              );
            },
            { capture: true, signal: stop.signal }
          );
      }, types),
    move(150, 150),
    press(150, 150),
    move(160, 160, { button: 'left', buttons: 1 }),
    release(160, 160),
    move(50, 50),
    press(150, 150, 'right'),
    release(150, 150, 'right'),
    inPage(() => (window as unknown as { __stopFields: AbortController }).__stopFields.abort()),
  ]);
});

// Chrome does not always take a touch lifted out of the viewport for a tap (measured: 2 runs in 3).
// When it does, its mouse events go to what is under a point in the viewport (3 lifted at -5 taps at
// 2, 8 at -1 at 4), through the documents holding it, the iframe's left as the mouse moves on with
// no events in it: checked on our side alone, with the x left out.
test('a tap in an iframe at the edge lifted out of the viewport', async () => {
  await build();
  changed = true;
  await t.page.evaluate(() => ((document.getElementById('frame') as HTMLElement).style.left = '0px'));
  await t.ours.send('Input.dispatchMouseEvent', move(60, 60) as never);
  await t.page.evaluate(() => {
    if (window.__inputEvents) window.__inputEvents.length = 0;
  });
  await t.ours.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
  await t.ours.send('Input.dispatchMouseEvent', press(3, 300) as never);
  await t.ours.send('Input.dispatchMouseEvent', move(-5, 300, { button: 'left', buttons: 1 }) as never);
  await t.ours.send('Input.dispatchMouseEvent', release(-5, 300) as never);
  await t.ours.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });
  await t.ours.send('Input.dispatchMouseEvent', move(50, 50) as never);
  const recorded = await t.page.evaluate(() => window.__inputEvents?.slice() ?? []);
  await t.ours.send('Input.dispatchMouseEvent', move(-1, -1) as never);
  const events = recorded.filter(e => !/^(pointer|touch)/.test(e)).map(e => e.replace(/ -?\d+,(-?\d+) /, ' x,$1 '));
  assert.deepEqual(events, [
    // From the mouse's hover, as only setEmitTouchEventsForMouse was switched, which keeps it (as
    // measured in Chrome, where touch emulation left on keeps it the same way).
    'mouseout box < frame x,300 0',
    'mouseover frame < box x,300 0',
    'mouseenter frame < box x,300 0',
    'mouseover frame:html < null x,50 0',
    'mouseenter frame:document < null x,50 0',
    'mouseenter frame:html < null x,50 0',
    'mousemove frame:html < null x,50 0',
    'mousedown frame:html < null x,50 1',
    'mouseup frame:html < null x,50 0',
    'click frame:html < null x,50 0',
    'mouseout frame < box x,50 0',
    'mouseleave frame < box x,50 0',
    'mouseover box < frame x,50 0',
    'mousemove box < null x,50 0',
  ]);
});

// Last: Chrome's touch emulation takes no tap after it.
// Chrome keeps capturing to the iframe, into its new document; the first event right after the
// change may go to what is under the mouse instead, before the new document is laid out.
test('a drag goes on into an iframe removed and put back', async () => {
  await same([
    move(300, 300),
    press(300, 300),
    inPage(() => {
      const frame = document.getElementById('frame') as HTMLIFrameElement;
      frame.parentNode?.append(frame);
      void frame.contentDocument?.documentElement.offsetWidth;
    }),
    move(300, 300, { button: 'left', buttons: 1 }),
    move(50, 50, { button: 'left', buttons: 1 }),
    move(60, 60, { button: 'left', buttons: 1 }),
    release(60, 60),
  ]);
});
