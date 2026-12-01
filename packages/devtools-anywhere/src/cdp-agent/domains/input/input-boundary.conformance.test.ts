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
];

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, []);
    await t.page.setViewport({ width: 800, height: 600 });
    await t.page.evaluate(RECORDED => {
      document.body.insertAdjacentHTML(
        'afterbegin',
        `<div id="box" style="position: fixed; inset: 0; z-index: 1">
          <div id="inner" style="position: absolute; left: 100px; top: 100px; width: 100px; height: 100px"></div>
          <iframe id="frame" style="position: absolute; left: 250px; top: 250px; width: 200px; height: 200px; border: 0"></iframe>
        </div>`
      );
      const events: string[] = [];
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
              events.push(
                `${type} ${name(e.target)} < ${name(m.relatedTarget)} ${m.clientX},${m.clientY} ${m.buttons}`
              );
            },
            true
          );
      };
      record(window);
      const frame = document.getElementById('frame') as HTMLIFrameElement;
      const inner = frame.contentDocument;
      if (inner?.defaultView) {
        inner.body.innerHTML =
          '<div id="frame-box" style="height: 300px"><div id="frame-inner" style="margin: 40px; height: 50px"></div></div>';
        record(inner.defaultView);
      }
      window.__inputEvents = events;
    }, RECORDED);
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

/** Starts each case with the mouse on #box, then returns what the page saw of the steps. */
async function run(side: Side, steps: Step[]) {
  await side.send('Input.dispatchMouseEvent', move(50, 50) as never);
  await t.page.evaluate(() => {
    if (window.__inputEvents) window.__inputEvents.length = 0;
  });
  for (const step of steps) await side.send('Input.dispatchMouseEvent', step as never);
  // Give an asynchronous wheel time to arrive.
  await new Promise(r => setTimeout(r, 200));
  return t.page.evaluate(() => window.__inputEvents?.slice() ?? []);
}

async function same(steps: Step[]) {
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
