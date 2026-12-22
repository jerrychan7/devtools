// The Rendering panel's "Scrolling performance issues": InspectorOverlayAgent::
// setShowScrollBottleneckRects turns on five kinds of the compositor's debug rects
// (cc/debug/debug_rect_history.cc, drawn by HeadsUpDisplayLayerImpl::DrawDebugRects):
// - the touch action region, which blocking touchstart/touchmove listeners (NONE) and the CSS
//   touch-action of elements make, labelled with the touch action allowed there, in yellow;
// - the region of blocking wheel/mousewheel listeners, in green;
// - the scrollers that scroll on the main thread, the main thread scroll hit test region and the
//   raster-inducing scrollers, which the compositor decides (none drawn in Chrome 159 for plain
//   scrollers, nor one with a fixed background, measured).
// The first two come from the page's own listeners and styles, which are drawn here: each listener
// region covers its element's boxes and those of everything in it (an absolutely positioned child
// outside it too, not clipped by a scroller, measured), but not where visibility is hidden; a
// listener of the window or the document covers the whole document. The compositor gets them from
// its hit test of the painted layers: the boxes here are those the elements report, enclosing ones
// for a transformed element as Chrome's (measured). The kinds the compositor decides are not drawn.
import type { Context } from '../../../core/context';
import { frames } from '../../../core/frames/frames';
import { ownerContentToTop } from '../../../core/frames/geometry';
import { isOwn } from '../../../core/nodes/nodes';
import { contentDocumentOf, isFrameOwner } from '../../../core/realm';
import { LAYER_STYLE, OwnLayer, RANK } from '../../../core/top-layer';
import { disconnect, listenNative, newObserver, nextFrame, observe, unlistenNative } from '../../../core/natives';

// DebugColors: the stroke (2 px) and its fill at 30/255 alpha.
const TOUCH = '239,229,60';
const WHEEL = '189,209,57';
const FILL_ALPHA = 30 / 255;
// DrawDebugRect's label: a 12 px font, 3 px padding, dark grey text.
const FONT = 12;
const PADDING = 3;
const TEXT = 'rgb(50,50,50)';
/** How often the regions are taken again without a scroll, a resize or a change to the DOM, in ms. */
const REFRESH = 500;

/** cc::TouchAction's bits; auto has them all. */
const AUTO = 63;
const TOUCH_ACTIONS: Record<string, number> = {
  none: 0,
  'pan-left': 1,
  'pan-right': 2,
  'pan-x': 3,
  'pan-up': 4,
  'pan-down': 8,
  'pan-y': 12,
  'pinch-zoom': 16,
  manipulation: 31,
};

/** The touch action of a computed `touch-action`. */
function touchActionOf(value: string): number {
  if (!value || value === 'auto') return AUTO;
  let bits = 0;
  for (const token of value.split(/\s+/)) bits |= TOUCH_ACTIONS[token] ?? 0;
  return bits;
}

/** cc's TouchActionToString. */
export function touchActionName(bits: number): string {
  if (bits === 0) return 'NONE';
  if (bits === AUTO) return 'AUTO';
  if (bits === 31) return 'MANIPULATION';
  const parts: string[] = [];
  const x = bits & 3;
  if (x) parts.push(x === 3 ? 'PAN_X' : x === 1 ? 'PAN_LEFT' : 'PAN_RIGHT');
  const y = bits & 12;
  if (y) parts.push(y === 12 ? 'PAN_Y' : y === 4 ? 'PAN_UP' : 'PAN_DOWN');
  if (bits & 16) parts.push('PINCH_ZOOM');
  if (bits & 32) parts.push('DOUBLE_TAP_ZOOM');
  return parts.join('_');
}

type Rect = [left: number, top: number, right: number, bottom: number];

/**
 * A region's rects as cc::Region (SkRegion) lists them: bands from the top, each band's spans
 * from the left, touching spans joined, and a band joined with the one above when their spans are
 * the same.
 */
export function regionRects(rects: readonly Rect[]): Rect[] {
  const ys = [...new Set(rects.flatMap(r => [r[1], r[3]]))].sort((a, b) => a - b);
  const out: Rect[] = [];
  let above: { spans: number[][]; rects: Rect[] } | null = null;
  for (let i = 0; i + 1 < ys.length; i++) {
    const top = ys[i] as number;
    const bottom = ys[i + 1] as number;
    const spans: number[][] = [];
    for (const [l, , r] of rects.filter(r => r[1] <= top && r[3] >= bottom).sort((a, b) => a[0] - b[0])) {
      const last = spans[spans.length - 1];
      if (last && l <= (last[1] as number)) last[1] = Math.max(last[1] as number, r);
      else spans.push([l, r]);
    }
    if (!spans.length) {
      above = null;
      continue;
    }
    if (
      above &&
      above.spans.length === spans.length &&
      above.spans.every((s, j) => s[0] === spans[j]?.[0] && s[1] === spans[j]?.[1])
    ) {
      for (const r of above.rects) r[3] = bottom;
      continue;
    }
    const band = spans.map(([l, r]) => [l, top, r, bottom] as Rect);
    out.push(...band);
    above = { spans, rects: band };
  }
  return out;
}

const WHEEL_TYPES = ['wheel', 'mousewheel'];
const TOUCH_TYPES = ['touchstart', 'touchmove'];

/** The touch and wheel regions of the page's blocking listeners and touch-action, in the top viewport. */
function collect(ctx: Context) {
  const touch = new Map<number, Rect[]>();
  const wheel: Rect[] = [];
  const hosts = new Map<Element, ShadowRoot>();
  for (const root of ctx.shadowRoots.roots()) hosts.set(root.host, root);

  /** Whether `target` has a listener of `types` that is not passive. */
  const blocks = (target: EventTarget, types: string[]) => {
    if ((ctx.probe.listeners.get(target) ?? []).some(r => types.includes(r.type) && !r.passive && !r.signal?.aborted))
      return true;
    // A handler attribute or property is a listener as well, passive where the DOM makes it so.
    const own = target as unknown as Record<string, unknown>;
    return types.some(type => typeof own[`on${type}`] === 'function') && !documentLevel(target);
  };

  const add = (rect: Rect, wheels: boolean, action: number) => {
    if (rect[2] <= rect[0] || rect[3] <= rect[1]) return;
    if (wheels) wheel.push(rect);
    if (action !== AUTO) {
      let list = touch.get(action);
      if (!list) touch.set(action, (list = []));
      list.push(rect);
    }
  };

  const visit = (doc: Document, toTop: DOMMatrixReadOnly | null) => {
    const win = doc.defaultView;
    if (!win) return;
    const enclose = (r: DOMRectReadOnly): Rect => {
      let { left, top, right, bottom } = r;
      if (toTop) {
        const ps = [
          [left, top],
          [right, top],
          [right, bottom],
          [left, bottom],
        ].map(([x, y]) => toTop.transformPoint(new DOMPoint(x, y)));
        left = Math.min(...ps.map(p => p.x));
        right = Math.max(...ps.map(p => p.x));
        top = Math.min(...ps.map(p => p.y));
        bottom = Math.max(...ps.map(p => p.y));
      }
      return [Math.floor(left), Math.floor(top), Math.ceil(right), Math.ceil(bottom)];
    };
    // The window's and the document's listeners cover the whole document.
    const docWheel = blocks(win, WHEEL_TYPES) || blocks(doc, WHEEL_TYPES);
    const docTouch = blocks(win, TOUCH_TYPES) || blocks(doc, TOUCH_TYPES);
    const docAction = docTouch ? 0 : AUTO;
    if (docWheel || docTouch) {
      const root = doc.documentElement;
      const width = Math.max(win.innerWidth, root?.scrollWidth ?? 0);
      const height = Math.max(win.innerHeight, root?.scrollHeight ?? 0);
      add(enclose(new DOMRect(-win.scrollX, -win.scrollY, width, height)), docWheel, docAction);
    }
    const walk = (el: Element, wheels: boolean, action: number) => {
      if (isOwn(el)) return;
      const style = win.getComputedStyle(el);
      wheels ||= blocks(el, WHEEL_TYPES);
      action = blocks(el, TOUCH_TYPES) ? 0 : action & touchActionOf(style.touchAction);
      if (style.visibility !== 'hidden' && (wheels || action !== AUTO))
        for (const r of el.getClientRects()) add(enclose(r), wheels, action);
      const shadow = hosts.get(el) ?? el.shadowRoot;
      if (shadow) for (const child of shadow.children) walk(child, wheels, action);
      for (const child of el.children) walk(child, wheels, action);
      if (isFrameOwner(el)) {
        const inner = contentDocumentOf(el);
        if (inner) visit(inner, ownerContentToTop(el));
      }
    };
    // What is in the document is in its listeners' region too.
    if (doc.documentElement) walk(doc.documentElement, docWheel, docAction);
  };
  visit(frames.top.document, null);
  return { touch, wheel };
}

/** Whether `target` is the window, a document, its root or body: their touch and wheel handlers are passive. */
function documentLevel(target: EventTarget): boolean {
  const node = target as Node;
  const doc = node.ownerDocument;
  return (
    target === (target as Window).window ||
    node.nodeType === 9 ||
    (!!doc && (node === doc.documentElement || node === doc.body))
  );
}

/** Shows and hides the scrolling performance issues, over the page in a layer of ours. */
export function scrollBottleneckRects(ctx: Context, zIndex: number) {
  const layer = new OwnLayer('overlay-scroll-bottlenecks', RANK.scrollBottlenecks, LAYER_STYLE(zIndex));
  let canvas: HTMLCanvasElement | null = null;
  /** Cancels the next frame's draw, while the regions are shown. */
  let cancelDraw: (() => void) | null = null;
  let dirty = true;
  let takenAt = -Infinity;
  /** How long the last walk took, in ms. */
  let cost = 0;
  let stop: (() => void) | null = null;

  const draw = (now: number) => {
    // By the browser's own requestAnimationFrame: the page's wrappers (zone.js) do not see the loop.
    cancelDraw = nextFrame(draw);
    if (!dirty && now - takenAt < REFRESH && canvas?.isConnected) return;
    // On a page that keeps changing, the walk over its elements takes at most a fifth of the time.
    if (dirty && now - takenAt < cost * 4 && canvas?.isConnected) return;
    dirty = false;
    takenAt = now;
    const root = layer.show();
    const doc = root.ownerDocument;
    if (!canvas) {
      canvas = doc.createElement('canvas');
      canvas.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%');
    }
    if (canvas.parentNode !== root) root.append(canvas);
    const win = frames.top.window;
    const ratio = win.devicePixelRatio || 1;
    const width = win.innerWidth;
    const height = win.innerHeight;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio))
      Object.assign(canvas, { width: Math.round(width * ratio), height: Math.round(height * ratio) });
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    const started = performance.now();
    const { touch, wheel } = collect(ctx);
    cost = performance.now() - started;
    // Touch first, then wheel, as DebugRectHistory saves them.
    for (const [action, rects] of touch)
      for (const r of regionRects(rects))
        rect(g, r, TOUCH, `touch event listener: ${touchActionName(action)}`, width, height);
    for (const r of regionRects(wheel)) rect(g, r, WHEEL, 'mousewheel event listener', width, height);
  };

  const hide = () => {
    cancelDraw?.();
    cancelDraw = null;
    stop?.();
    stop = null;
    canvas = null;
    layer.remove();
  };

  return (show: boolean) => {
    if (!show) return hide();
    if (cancelDraw) return;
    const win = frames.top.window as Window & typeof globalThis;
    const releaseRoots = ctx.shadowRoots.acquire();
    const mark = () => {
      dirty = true;
    };
    const observer = newObserver(records => {
      if (records.some(r => !isOwn(r.target))) mark();
    });
    observe(observer, win.document, { subtree: true, childList: true, attributes: true, characterData: true });
    listenNative(win, 'scroll', mark, { capture: true, passive: true });
    listenNative(win, 'resize', mark);
    stop = () => {
      disconnect(observer);
      unlistenNative(win, 'scroll', mark, { capture: true });
      unlistenNative(win, 'resize', mark);
      releaseRoots();
    };
    dirty = true;
    cancelDraw = nextFrame(draw);
  };
}

/** DrawDebugRect: the fill, the stroke astride the edge, and the label in the corner left in view. */
function rect(
  g: CanvasRenderingContext2D,
  [l, t, r, b]: Rect,
  color: string,
  label: string,
  width: number,
  height: number
) {
  g.fillStyle = `rgba(${color},${FILL_ALPHA})`;
  g.fillRect(l, t, r - l, b - t);
  g.strokeStyle = `rgb(${color})`;
  g.lineWidth = 2;
  g.strokeRect(l, t, r - l, b - t);
  const cl = Math.max(l, 0);
  const ct = Math.max(t, 0);
  const cr = Math.min(r, width);
  const cb = Math.min(b, height);
  if (cr <= cl || cb <= ct) return;
  g.save();
  g.beginPath();
  g.rect(cl, ct, cr - cl, cb - ct);
  g.clip();
  g.font = `${FONT}px sans-serif`;
  g.fillStyle = `rgb(${color})`;
  g.fillRect(cl, ct, g.measureText(label).width + 2 * PADDING, FONT + 2 * PADDING);
  g.fillStyle = TEXT;
  g.textAlign = 'left';
  g.fillText(label, cl + PADDING, ct + FONT * 0.8 + PADDING);
  g.restore();
}
