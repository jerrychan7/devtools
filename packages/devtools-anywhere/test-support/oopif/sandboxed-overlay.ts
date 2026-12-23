// Helpers shared by the sandboxed iframe overlay conformance tests (src/cdp-agent/domains/overlay/sandboxed/overlay-sandboxed*.conformance.test.ts).
import { setUpAndTearDown } from '../conformance.ts';
import assert from 'node:assert/strict';
import type { Env } from '../../../../tests/support/browser.ts';
import { launchOopif } from './oopif.ts';
import { chromeSide, get, type MergedOptions, type MergedSide, oursSide } from './merged-sides.ts';
import { WAIT_LIMIT } from '../until.ts';

let env: Env | undefined;

/** Launches the OOPIF browser around a test file's tests; call once at the top of each file. */
export function useOopif(): void {
  setUpAndTearDown(
    async () => {
      env = await launchOopif();
    },
    () => env?.close()
  );
}

export const DRAWN = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';
/** The drawHighlight calls our highlight's drawing layer drew last, in the page (the test bundle's hook). */
export const HIGHLIGHTS = "window.__devtoolsAnywhereTest.overlay.drawnCalls().filter(c => c[0] === 'drawHighlight')";
/**
 * Whether our highlight is shown: its drawing layer holds its iframe, taken out once hidden. (The
 * test hook tells only the calls of the layer that drew last, which a persistent overlay's can be.)
 */
export const HIGHLIGHT_SHOWN =
  'document.querySelectorAll(\'[data-devtools-anywhere="overlay-highlight-drawing"]\').length';

/** HIGHLIGHT_SHOWN once drawn, or 0 if never (inspector-overlay.js loads first, the iframe's agent answers). */
export async function oursHighlightShown(side: MergedSide): Promise<unknown> {
  let shown: unknown = 0;
  for (const start = Date.now(); !shown && Date.now() - start < WAIT_LIMIT;)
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
export async function oursHighlight(side: MergedSide): Promise<Record<string, unknown>> {
  for (const start = Date.now(); Date.now() - start < WAIT_LIMIT;) {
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
export const pathQuads = (data: unknown): number[][] => {
  const paths = get(data, 'paths');
  return (Array.isArray(paths) ? paths : [])
    .map(p => {
      const path = get(p, 'path');
      return (Array.isArray(path) ? path : []).filter((v): v is number => typeof v === 'number');
    })
    .reverse();
};

/** The sandboxed frame's latest execution context id. */
export async function childContext(side: MergedSide): Promise<unknown> {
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
export async function run<T>(
  open: (env: Env) => Promise<MergedSide>,
  act: (side: MergedSide) => Promise<T>
): Promise<T> {
  assert.ok(env);
  const side = await open(env);
  try {
    return await act(side);
  } finally {
    await side.close();
  }
}

export const ours = oursSide;

/** The object of the iframe's #target, in its context. */
export async function targetObject(side: MergedSide): Promise<string> {
  const contextId = await childContext(side);
  const reply = await side.send('Runtime.evaluate', {
    expression: "document.getElementById('target')",
    contextId,
  });
  const objectId = get(get(reply, 'result'), 'objectId');
  assert.equal(typeof objectId, 'string', String(reply));
  return String(objectId);
}

export const round = (q: unknown) => (Array.isArray(q) ? q.map(n => Math.round(Number(n))) : q);

/** The page with a container of each persistent overlay in its sandboxed iframe (sandboxed-overlays.html). */
export const OVERLAYS: MergedOptions = {
  child: 'sandboxed-overlays.html',
  viewport: { width: 800, height: 500 },
};
export const chromeOverlays = (e: Env) => chromeSide(e, OVERLAYS);
export const oursOverlays = (e: Env) => oursSide(e, OVERLAYS);

/** Node ids of the iframe's elements, by their id attributes, from one DOM.getDocument (a later one renumbers). */
export async function childNodeIds(side: MergedSide, ...ids: string[]): Promise<Record<string, number>> {
  await side.send('DOM.getDocument', { depth: -1, pierce: true });
  const contextId = await childContext(side);
  const out: Record<string, number> = {};
  for (const id of ids) {
    const object = await side.send('Runtime.evaluate', {
      expression: `document.getElementById('${id}')`,
      contextId,
    });
    const node = await side.send('DOM.requestNode', {
      objectId: get(get(object, 'result'), 'objectId'),
    });
    const nodeId = get(node, 'nodeId');
    assert.equal(typeof nodeId, 'number', `${id}: ${String(node)}`);
    out[id] = Number(nodeId);
  }
  return out;
}

export const opaque = (r: number, g: number, b: number) => ({ r, g, b, a: 1 });
export const RED = opaque(255, 0, 0);
export const GREEN = opaque(0, 160, 0);
export const BLUE = opaque(0, 0, 255);
export const MAGENTA = opaque(255, 0, 255);
export const CYAN = opaque(0, 180, 180);
export const NONE = { r: 0, g: 0, b: 0, a: 0 };

export const settle = (side: MergedSide) =>
  side.send('Runtime.evaluate', {
    expression: `${DRAWN}.then(() => ${DRAWN})`,
    awaitPromise: true,
  });
