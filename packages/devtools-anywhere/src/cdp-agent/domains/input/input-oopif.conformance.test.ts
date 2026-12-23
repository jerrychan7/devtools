// Input, the overlay and hit testing over a linked cross-origin iframe, end to end against Chrome:
// the same commands on the same pages (test-support/oopif/oopif-sides.ts), what the parent and the
// iframe's page get compared. In Chrome the iframe is out of process and the browser routes input
// to it; our parent's agent forwards it over the link to the iframe's.
import { test } from 'node:test';
import { setUpAndTearDown } from '../../../../test-support/conformance.ts';
import assert from 'node:assert/strict';
import type { Env } from '../../../../test-support/conformance.ts';
import { launchOopif } from '../../../../test-support/oopif/oopif.ts';
import { chromeSide, get, oursSide, type Side } from '../../../../test-support/oopif/oopif-sides.ts';
import { until } from '../../../../test-support/waits.ts';
import { PAGE_WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launchOopif();
  },
  () => env?.close()
);

/**
 * Records the page's input events, named by their targets, on the document: Chrome's inspect
 * mode takes them before the page, ours from the window's capture.
 */
const RECORD = `(() => {
  window.rec = [];
  const name = t => (t === document ? 'document' : t === window ? 'window' : t.id || t.localName);
  for (const type of ['pointerover', 'pointerout', 'mouseover', 'mouseout', 'pointerdown', 'pointerup', 'mousedown',
    'mouseup', 'click', 'wheel', 'keydown', 'keyup', 'touchstart', 'touchend'])
    document.addEventListener(type, e => rec.push([type, name(e.target), e.relatedTarget ? name(e.relatedTarget) : null,
      Math.round(e.clientX ?? e.changedTouches?.[0]?.clientX ?? -1), Math.round(e.clientY ?? e.changedTouches?.[0]?.clientY ?? -1)]), true);
  document.addEventListener('focus', e => rec.push(['focus', e.target.id || e.target.localName]), true);
  document.getElementById('target').insertAdjacentHTML('afterend', '<input id="field">');
})()`;

/** Waits for two frames: Chrome routes input to an iframe by hit-test data it has once drawn. */
const DRAWN = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';

const evaluate = (side: Side, expression: string, sessionId = ''): Promise<unknown> =>
  side.run(expression, sessionId !== '');

/** Lets the input settle in both pages. */
async function drawn(side: Side) {
  await evaluate(side, DRAWN, side.child);
  await evaluate(side, DRAWN);
}

/** Takes what each page recorded since the last call. */
async function take(side: Side) {
  const read = 'JSON.stringify(rec.splice(0))';
  return {
    root: JSON.parse(String(await evaluate(side, read))),
    child: JSON.parse(String(await evaluate(side, read, side.child))),
  };
}

/** Where the iframe's content is in the parent's viewport, and where an element of the iframe is. */
async function places(side: Side) {
  const rect = async (expression: string, sessionId = '') =>
    JSON.parse(String(await evaluate(side, `JSON.stringify(${expression}.getBoundingClientRect())`, sessionId)));
  const frame = await rect("document.getElementById('child')");
  const at = async (id: string) => {
    const r = await rect(`document.getElementById('${id}')`, side.child);
    return {
      x: Math.round(frame.left + r.left + 5),
      y: Math.round(frame.top + r.top + 5),
    };
  };
  return {
    parent: await rect("document.getElementById('parent')"),
    target: await at('target'),
    field: await at('field'),
  };
}

async function setUp(side: Side) {
  await evaluate(
    side,
    RECORD.replace("document.getElementById('target').insertAdjacentHTML('afterend', '<input id=\"field\">');", '')
  );
  await evaluate(side, RECORD, side.child);
  await drawn(side);
}

async function mouse(side: Side, type: string, x: number, y: number, extra: object = {}) {
  const reply = await side.send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    ...extra,
  });
  assert.equal(typeof reply, 'object', String(reply));
  await drawn(side);
}

/** Moves, presses and types over the iframe; what each page got at each step. */
async function drive(side: Side) {
  await setUp(side);
  const { parent, target, field } = await places(side);
  const left = { button: 'left', clickCount: 1 };
  const steps: Record<string, unknown> = {};
  await mouse(side, 'mouseMoved', parent.left + 5, parent.top + 5);
  steps['over the parent'] = await take(side);
  await mouse(side, 'mouseMoved', target.x, target.y);
  steps['into the iframe'] = await take(side);
  await mouse(side, 'mouseMoved', parent.left + 5, parent.top + 5);
  steps['back to the parent'] = await take(side);
  await mouse(side, 'mouseMoved', parent.left + 5, parent.bottom + 5);
  steps['on to the parent body'] = await take(side);
  await mouse(side, 'mousePressed', field.x, field.y, left);
  await mouse(side, 'mouseReleased', field.x, field.y, left);
  steps['a click in the iframe'] = await take(side);
  steps['focus'] = [
    await evaluate(side, 'document.activeElement.id'),
    await evaluate(side, 'document.activeElement.id', side.child),
  ];
  for (const [type, extra] of [
    ['keyDown', { text: 'a' }],
    ['keyUp', {}],
  ] as const) {
    assert.equal(
      typeof (await side.send('Input.dispatchKeyEvent', {
        type,
        key: 'a',
        code: 'KeyA',
        ...extra,
      })),
      'object'
    );
  }
  assert.equal(typeof (await side.send('Input.insertText', { text: 'bc' })), 'object');
  steps['keys'] = await take(side);
  steps['typed'] = await evaluate(side, "document.getElementById('field').value", side.child);
  await mouse(side, 'mousePressed', parent.left + 5, parent.top + 5, left);
  await mouse(side, 'mouseMoved', target.x, target.y, { button: 'left', buttons: 1 });
  await mouse(side, 'mouseReleased', target.x, target.y, left);
  steps['pressed in the parent, released in the iframe'] = await take(side);
  await mouse(side, 'mousePressed', target.x, target.y, left);
  await mouse(side, 'mouseMoved', parent.left + 5, parent.bottom + 5, {
    button: 'left',
    buttons: 1,
  });
  await mouse(side, 'mouseReleased', parent.left + 5, parent.bottom + 5, left);
  steps['pressed in the iframe, released in the parent'] = await take(side);
  // Last: the wheel scrolls the iframe's page, which moves what is under the points above.
  await mouse(side, 'mouseWheel', target.x, target.y, {
    deltaX: 0,
    deltaY: 30,
  });
  steps['wheel'] = await take(side);
  steps['scrolled'] = await evaluate(side, 'scrollY', side.child);
  return steps;
}

/**
 * Runs `act` on one side, closed after: one at a time, as a page in a background tab draws no
 * frames, which Chrome's routing of input to the iframe waits for.
 */
async function run<T>(open: (env: Env) => Promise<Side>, act: (side: Side) => Promise<T>): Promise<T> {
  assert.ok(env);
  const side = await open(env);
  try {
    return await act(side);
  } finally {
    await side.close();
  }
}

test('ours: mouse and keys over a cross-origin iframe go to its page as in Chrome', async () => {
  assert.ok(env);
  const expected = await run(chromeSide, drive);
  const actual = await run(oursSide, drive);
  {
    assert.deepEqual(actual, expected);
    // As measured: the parent's document gets nothing of the input over the iframe, not even an
    // over or out, and the iframe's gets none once the mouse has left it; the iframe's page gets
    // it at the point in its own viewport.
    assert.deepEqual(get(expected['into the iframe'], 'root'), []);
    assert.deepEqual(get(expected['back to the parent'], 'child'), []);
    assert.equal(expected['typed'], 'abc');
    // Each process has its press: the release in the iframe's page gets no click there, and the
    // parent's press stays, so the next release over the parent clicks what holds both.
    const across = get(expected['pressed in the parent, released in the iframe'], 'child');
    assert.ok(Array.isArray(across) && across.some(e => e[0] === 'mouseup'));
    assert.ok(!across.some(e => e[0] === 'click'));
    const back = get(expected['pressed in the iframe, released in the parent'], 'root');
    assert.ok(Array.isArray(back) && back.some(e => e[0] === 'click' && e[1] === 'body'));
  }
});

/**
 * Wheels over the iframe scrolled to its end, then to its start: where each page is then. With
 * `touch`, the wheels are sent as Chrome's touch emulation for the mouse sends them.
 */
async function chain(side: Side, touch = false) {
  await setUp(side);
  if (touch) await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: true });
  await evaluate(side, "document.body.style.height = '3000px'; scrollTo(0, 0)");
  await evaluate(side, "document.body.style.height = '1000px'; scrollTo(0, 99999)", side.child);
  await drawn(side);
  const frame = JSON.parse(
    String(await evaluate(side, "JSON.stringify(document.getElementById('child').getBoundingClientRect())"))
  );
  const wheel = () =>
    mouse(side, 'mouseWheel', Math.round(frame.left + 50), Math.round(frame.top + 50), { deltaX: 0, deltaY: 120 });
  const where = async () => [await evaluate(side, 'scrollY'), await evaluate(side, 'scrollY', side.child)];
  const before = await where();
  await wheel();
  const atEnd = await where();
  await evaluate(side, 'scrollTo(0, 0)', side.child);
  await drawn(side);
  await wheel();
  return { before, atEnd, atStart: await where() };
}

test('ours: a wheel over a cross-origin iframe that cannot scroll further scrolls its parent, as in Chrome', async () => {
  const expected = await run(chromeSide, chain);
  const actual = await run(oursSide, chain);
  assert.deepEqual(actual, expected);
  // As measured: at its end the iframe passes the scroll to the parent, at its start it scrolls itself.
  assert.equal(expected.atEnd[0], 120);
  assert.deepEqual(expected.atStart, [120, 120]);
});

test('ours: under touch emulation, a wheel over a cross-origin iframe chains to its parent as the mouse wheel does', async () => {
  // Not compared with Chrome: headless Chrome does not answer touch emulated on the parent over an iframe.
  const mouseWheel = await run(oursSide, side => chain(side));
  const touchWheel = await run(oursSide, side => chain(side, true));
  assert.deepEqual(touchWheel, mouseWheel);
  assert.equal(touchWheel.atEnd[0], 120);
  assert.deepEqual(touchWheel.atStart, [120, 120]);
});

/** Hit testing over the iframe, a highlight in it and inspect mode across both pages. */
async function overlay(side: Side) {
  await setUp(side);
  const { target } = await places(side);
  const nameOf = async (params: object, sessionId: string) => {
    const node = get(await side.send('DOM.describeNode', params, sessionId), 'node');
    return get(node, 'localName');
  };
  for (const sessionId of ['', side.child]) {
    await side.send('DOM.getDocument', {}, sessionId);
    await side.send('Overlay.enable', {}, sessionId);
  }
  // On the parent, the point over the iframe finds the <iframe> element itself.
  const hit = await side.send('DOM.getNodeForLocation', {
    x: target.x,
    y: target.y,
  });
  const found = await nameOf({ backendNodeId: get(hit, 'backendNodeId') }, '');
  // On the iframe's session, its own geometry: the box model is in its viewport.
  const doc = get(await side.send('DOM.getDocument', {}, side.child), 'root');
  const nodeId = get(
    await side.send('DOM.querySelector', { nodeId: get(doc, 'nodeId'), selector: '#target' }, side.child),
    'nodeId'
  );
  const box = get(await side.send('DOM.getBoxModel', { nodeId }, side.child), 'model');
  const highlight = await side.send(
    'Overlay.highlightNode',
    { nodeId, highlightConfig: { contentColor: { r: 1, g: 2, b: 3, a: 0.5 } } },
    side.child
  );
  // Ours draws it in the iframe's page (Chrome's overlay is not in the page): the content box, the
  // first path of its drawHighlight call, once inspector-overlay.js has loaded.
  const drawnAt = await evaluate(
    side,
    `(async () => {
      const content = () => window.__devtoolsAnywhereTest?.overlay.drawnCalls().find(c => c[0] === 'drawHighlight')?.[1]?.paths?.[0]?.path;
      for (const start = Date.now(); !content() && Date.now() - start < ${PAGE_WAIT_LIMIT};) await new Promise(r => setTimeout(r, 50));
      const q = content()?.filter(v => typeof v === 'number');
      return q && [q[0], q[1], q[4], q[5]].map(Math.round); })()`,
    side.child
  );
  // Inspect mode on both targets, as the frontend sets it: the node under the mouse is the iframe's.
  const config = {
    mode: 'searchForNode',
    highlightConfig: { contentColor: { r: 255, g: 0, b: 0, a: 0.5 } },
  };
  for (const sessionId of ['', side.child]) await side.send('Overlay.setInspectMode', config, sessionId);
  const from = (await side.events()).length;
  await mouse(side, 'mouseMoved', target.x, target.y);
  await mouse(side, 'mouseMoved', target.x + 1, target.y);
  await mouse(side, 'mousePressed', target.x, target.y, {
    button: 'left',
    clickCount: 1,
  });
  await mouse(side, 'mouseReleased', target.x, target.y, {
    button: 'left',
    clickCount: 1,
  });
  await until(
    async () => (await side.events()).slice(from).map(e => e.method),
    methods => methods.includes('Overlay.inspectNodeRequested'),
    'Overlay.inspectNodeRequested'
  );
  // Any other of either page is told by the frames after, and before the answer of a command on its session
  // (not DOM.getDocument, which takes back the node ids given, the highlighted node's too).
  for (let i = 0; i < 3; i++) await drawn(side);
  for (const sessionId of ['', side.child]) await side.send('Page.getFrameTree', {}, sessionId);
  const inspected = [];
  for (const e of (await side.events()).slice(from).filter(e => e.method.startsWith('Overlay.'))) {
    const session = e.sessionId === '' ? 'root' : e.sessionId === side.child ? 'child' : e.sessionId;
    inspected.push([session, e.method, await nameOf(e.params, e.sessionId)]);
  }
  for (const sessionId of ['', side.child])
    await side.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} }, sessionId);
  return { found, box, highlight, inspected, page: await take(side), drawnAt };
}

test('ours: hit testing, highlights and inspect mode over a cross-origin iframe as in Chrome', async () => {
  assert.ok(env);
  const { drawnAt: none, ...expected } = await run(chromeSide, overlay);
  const { drawnAt, ...actual } = await run(oursSide, overlay);
  {
    assert.equal(none, undefined);
    assert.deepEqual(actual, expected);
    assert.equal(expected.found, 'iframe');
    assert.deepEqual(expected.inspected, [
      ['child', 'Overlay.nodeHighlightRequested', 'p'],
      ['child', 'Overlay.inspectNodeRequested', 'p'],
    ]);
    // What we draw in the iframe's page is where Chrome's box model has the node.
    const content = get(expected.box, 'content');
    assert.ok(Array.isArray(content));
    assert.deepEqual(drawnAt, [content[0], content[1], content[4], content[5]].map(Math.round));
  }
});

test('ours: a touch that starts over a cross-origin iframe stays with its page till it ends', async () => {
  // Not compared: headless Chrome does not answer touch emulated on the parent over an iframe.
  const steps = await run(oursSide, async side => {
    await setUp(side);
    const { parent, target } = await places(side);
    for (const [type, x, y] of [
      ['mousePressed', target.x, target.y],
      ['mouseMoved', parent.left + 5, parent.bottom + 5],
      ['mouseReleased', parent.left + 5, parent.bottom + 5],
    ] as const) {
      const reply = await side.send('Input.emulateTouchFromMouseEvent', { type, x, y, button: 'left' });
      assert.equal(typeof reply, 'object', String(reply));
    }
    // The iframe's content box in the parent's viewport, past its border.
    const content = JSON.parse(
      String(
        await evaluate(
          side,
          "(f => { const r = f.getBoundingClientRect(); return JSON.stringify({ left: r.left + f.clientLeft, top: r.top + f.clientTop }); })(document.getElementById('child'))"
        )
      )
    );
    return { ...(await take(side)), target, parent, content };
  });
  assert.deepEqual(steps.root, []);
  const touches = steps.child.filter((e: unknown[]) => String(e[0]).startsWith('touch'));
  // At the points in the iframe's viewport, the release too, off the iframe.
  const { target, parent, content } = steps;
  const inner = (x: number, y: number) => [Math.round(x - content.left), Math.round(y - content.top)];
  assert.deepEqual(
    touches.map((e: unknown[]) => [e[0], e[3], e[4]]),
    [
      ['touchstart', ...inner(target.x, target.y)],
      ['touchend', ...inner(parent.left + 5, parent.bottom + 5)],
    ]
  );
  assert.equal(touches[0][1], 'target');
});

// A cross-origin <object> or <embed> is a frame like an iframe in Chrome: a press over it gives
// its frame the focus too, so that the field pressed in it takes the keys typed next.
for (const owner of ['object', 'embed'] as const) {
  test(`ours: mouse and keys over a cross-origin ${owner} go to its page as in Chrome`, async () => {
    const expected = await run(e => chromeSide(e, { owner }), drive);
    const actual = await run(e => oursSide(e, { owner }), drive);
    assert.deepEqual(actual, expected);
    assert.deepEqual(expected['focus'], ['child', 'field']);
    assert.equal(expected['typed'], 'abc');
  });
}

/** Presses the field in the frame and types: where the focus is, and what the field got. */
async function pressAndType(side: Side) {
  await setUp(side);
  const rect = async (expression: string, sessionId = '') =>
    JSON.parse(String(await evaluate(side, `JSON.stringify(${expression}.getBoundingClientRect())`, sessionId)));
  const frame = await rect("document.getElementById('child')");
  const field = await rect("document.getElementById('field')", side.child);
  const x = Math.round(frame.left + field.left + 5);
  const y = Math.round(frame.top + field.top + 5);
  const left = { button: 'left', clickCount: 1 };
  await mouse(side, 'mousePressed', x, y, left);
  await mouse(side, 'mouseReleased', x, y, left);
  const focus = [
    await evaluate(side, 'document.activeElement.id'),
    await evaluate(side, 'document.activeElement.id', side.child),
    await evaluate(side, 'document.hasFocus()', side.child),
  ];
  assert.equal(typeof (await side.send('Input.insertText', { text: 'abc' })), 'object');
  return { focus, typed: await evaluate(side, "document.getElementById('field').value", side.child) };
}

test('ours: a press in a cross-origin <frame> of a frameset focuses its field, which takes the keys, as in Chrome', async () => {
  const expected = await run(e => chromeSide(e, { owner: 'frame' }), pressAndType);
  const actual = await run(e => oursSide(e, { owner: 'frame' }), pressAndType);
  assert.deepEqual(actual, expected);
  assert.deepEqual(expected, { focus: ['child', 'field', true], typed: 'abc' });
});

/**
 * A tap in the iframe, then a mouse move over the parent: a real tap in Chrome, one emulated from
 * the mouse in ours, as the screencast sends it; what each page got of the tap and of the move.
 */
async function tapIn(side: Side, chrome: boolean) {
  await setUp(side);
  const { parent, target } = await places(side);
  await mouse(side, 'mouseMoved', parent.left + 5, parent.top + 5);
  await take(side);
  if (chrome) {
    await side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await side.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: target.x, y: target.y }] });
    await side.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  } else {
    // Both, as the frontend switches touch on.
    await side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
    for (const type of ['mousePressed', 'mouseReleased'])
      await side.send('Input.dispatchMouseEvent', { type, x: target.x, y: target.y, button: 'left', clickCount: 1 });
    await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });
    await side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  await drawn(side);
  const tapped = await take(side);
  await mouse(side, 'mouseMoved', parent.left + 6, parent.top + 6);
  return { tapped, after: await take(side) };
}

test("ours: switching touch on for a tap in a cross-origin iframe starts the parent's mouse hover over, as in Chrome", async () => {
  const expected = await run(chromeSide, side => tapIn(side, true));
  const actual = await run(oursSide, side => tapIn(side, false));
  assert.deepEqual(actual, expected);
  // As measured: the parent's element under the mouse gets a mouseover again, from nothing.
  assert.deepEqual(get(expected.after, 'root'), [['mouseover', 'parent', null, 6, 22]]);
});

/**
 * A tap that starts in the parent, 4px above the iframe, and is lifted 4px into it (`into`), or the
 * other way; then a mouse move over the parent. A real touch in Chrome, one emulated from the mouse
 * in ours.
 */
async function tapAcross(side: Side, chrome: boolean, into: boolean) {
  await setUp(side);
  const frame = JSON.parse(
    String(await evaluate(side, "JSON.stringify(document.getElementById('child').getBoundingClientRect())"))
  );
  const [from, to] = into ? [-4, 4] : [4, -4];
  const x = 50;
  const y = Math.round(frame.top);
  await mouse(side, 'mouseMoved', 300, 20);
  await take(side);
  await side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  if (chrome) {
    await side.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y + from }] });
    await side.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + to }] });
    await side.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
    const left = { button: 'left' as const, clickCount: 1 };
    await side.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: y + from, ...left });
    await side.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y + to, button: 'left', buttons: 1 });
    await side.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: y + to, ...left });
    await side.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });
  }
  await side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await drawn(side);
  const tapped = await take(side);
  await mouse(side, 'mouseMoved', 300, 22);
  return { tapped, after: await take(side) };
}

// Measured in Chrome 159: the tap's mouse events go where the touch is lifted, as the touch's own
// events stay with where it started: lifted over the iframe, to its element in the parent, which the
// mouse then leaves; lifted out of it, into the iframe's page (in its viewport).
test('ours: a tap started next to a cross-origin iframe and lifted across its edge, as in Chrome', async () => {
  for (const into of [true, false]) {
    const expected = await run(chromeSide, side => tapAcross(side, true, into));
    const actual = await run(oursSide, side => tapAcross(side, false, into));
    // Lifted out of the iframe's viewport, where in it the tap's mouse events go follows Chrome's
    // gesture detection (work/final-review/input/review-input.md): their y left out.
    const where = (r: typeof expected) =>
      into ? r : JSON.parse(JSON.stringify(r).replace(/("(?:mouse\w+|click)","html",null,-?\d+,)-?\d+/g, '$1"y"'));
    assert.deepEqual(where(actual), where(expected));
  }
});

/**
 * The iframe's page changing under a still mouse: while the mouse is over it, and once it has left
 * for the parent (whose page the iframe's is not told of).
 */
async function changes(side: Side) {
  await setUp(side);
  const { parent, target } = await places(side);
  const steps: Record<string, unknown> = {};
  const push = (margin: string) =>
    evaluate(side, `document.getElementById('target').style.marginTop = '${margin}'`, side.child);
  await mouse(side, 'mouseMoved', target.x, target.y);
  await take(side);
  await push('200px');
  await drawn(side);
  steps['moved away in the iframe'] = await take(side);
  await push('');
  await drawn(side);
  steps['moved back in the iframe'] = await take(side);
  await mouse(side, 'mouseMoved', parent.left + 5, parent.top + 5);
  await take(side);
  await push('200px');
  await drawn(side);
  steps['moved away in the iframe, the mouse out of it'] = await take(side);
  return steps;
}

test('ours: the hover in a cross-origin iframe follows its page changing under a still mouse, as in Chrome', async () => {
  const expected = await run(chromeSide, changes);
  assert.deepEqual(await run(oursSide, changes), expected);
  assert.notDeepEqual(get(expected['moved away in the iframe'], 'child'), []);
});
