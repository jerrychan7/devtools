import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { ownerOfId } from '../../core/frames/merged-frames';
import { isElement, isHtmlElement, isSvgElement } from '../../core/realm';
import { CdpError } from '../../core/session';
import { boxModel, resolveNode } from '../dom/dom';
import { LAYER_STYLE, OwnLayer, RANK } from '../../core/top-layer';
import { OverlayDrawing, type DrawCall, type InspectorOverlayLoader } from './drawing';
import { containerQueryHighlight } from './highlights/container-query';
import { flexHighlight } from './highlights/flex';
import { gridHighlight } from './highlights/grid';
import { scrollSnapHighlight } from './highlights/scroll-snap';
import { deserialize, RECT, RGBA as RGBA_SHAPE, type Shape } from './params';
import { cutoutHighlight, hingeHighlight } from './highlights/device';

type RGBA = Protocol.DOM.RGBA;
type Box = { left: number; top: number; right: number; bottom: number };

/** A color as CSS; none, the part is not drawn, as in Chrome, which paints only what is given a color. */
const css = (c: RGBA | undefined) => (c ? `rgba(${c.r},${c.g},${c.b},${c.a ?? 1})` : '');

/** Axis-aligned bounds of a CDP quad. */
function bounds(quad: number[]): Box {
  const xs = quad.filter((_, i) => i % 2 === 0);
  const ys = quad.filter((_, i) => i % 2 === 1);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
}

/**
 * What the tools draw, as SVG elements in viewport coordinates, built one by one rather than
 * parsed from markup, which pages requiring Trusted Types refuse: each shape says what it is
 * (`data-kind`), so that its geometry can be checked.
 */
class Shapes {
  readonly parts: [kind: string, x: number, y: number, width: number, height: number, fill: string][] = [];

  rect(kind: string, b: Box, fill: string) {
    if (fill)
      this.parts.push([kind, b.left, b.top, Math.max(b.right - b.left, 0), Math.max(b.bottom - b.top, 0), fill]);
  }

  /** The shapes, as elements in `svg`. */
  build(svg: SVGSVGElement) {
    for (const [kind, x, y, width, height, fill] of this.parts) {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const attributes = { 'data-kind': kind, x, y, width, height, fill };
      for (const [name, value] of Object.entries(attributes)) rect.setAttribute(name, String(value));
      svg.append(rect);
    }
  }
}

const HINGE: Shape = {
  rect: [RECT],
  contentColor: [RGBA_SHAPE, 'optional'],
  outlineColor: [RGBA_SHAPE, 'optional'],
};

/**
 * Checks a hinge's config as Chrome deserializes and checks it, and returns it with its rectangle
 * in whole pixels, as Chrome takes it. A config kept unchecked would throw on each redraw.
 */
function checkHinge(config: Protocol.Overlay.HingeConfig): Protocol.Overlay.HingeConfig {
  deserialize(config, HINGE, 'hingeConfig');
  const [x, y, width, height] = [config.rect.x, config.rect.y, config.rect.width, config.rect.height].map(Math.trunc);
  if ([x, y, width, height].some(n => n === undefined || n < 0)) throw new CdpError('Invalid hinge rectangle.', -32602);
  return {
    ...config,
    rect: { x: x ?? 0, y: y ?? 0, width: width ?? 0, height: height ?? 0 },
  };
}

const CUTOUT: Shape = {
  rect: [RECT],
  shape: ['string'],
  borderRadius: ['int32', 'optional'],
  upperRadius: ['int32', 'optional'],
  lowerRadius: ['int32', 'optional'],
  cx: ['int32', 'optional'],
  cy: ['int32', 'optional'],
  radius: ['int32', 'optional'],
  contentColor: [RGBA_SHAPE, 'optional'],
};

/** Checks a cutout's config as Chrome deserializes and checks it, in the same order. */
function checkCutout(config: Protocol.Overlay.DisplayCutoutConfig) {
  deserialize(config, CUTOUT, 'displayCutoutConfig');
  const shapes: string[] = ['pill', 'notch', 'circle', 'rectangle'];
  if (!shapes.includes(config.shape)) throw new CdpError('Unsupported display cutout shape.', -32602);
  const { rect } = config;
  const numbers = [rect.x, rect.y, rect.width, rect.height, config.borderRadius, config.upperRadius];
  numbers.push(config.lowerRadius, config.cx, config.cy, config.radius);
  if (numbers.some(n => n !== undefined && Math.trunc(n) < 0))
    throw new CdpError('Invalid display cutout geometry.', -32602);
  if (config.shape === 'pill' && config.borderRadius === undefined)
    throw new CdpError('Pill display cutout requires borderRadius.', -32602);
  if (config.shape === 'notch' && (config.upperRadius === undefined || config.lowerRadius === undefined))
    throw new CdpError('Notch display cutout requires upperRadius and lowerRadius.', -32602);
  if (config.shape === 'circle' && (config.cx === undefined || config.cy === undefined || config.radius === undefined))
    throw new CdpError('Circle display cutout requires cx, cy, and radius.', -32602);
}

const HANDLE = 16;

/** An isolation handle: where it is, which element it resizes, along which axes. */
interface Handle {
  box: Box;
  el: Element;
  dx: boolean;
  dy: boolean;
}

/**
 * Isolation mode: the page masked around the element, with handles on its right, bottom and
 * corner that resize it by its inline `width` and `height`, as Chrome's do. The handles' elements
 * give the cursor; `handles` gets where they are, for {@link dragHandle}.
 */
function isolate(
  layer: HTMLElement,
  s: Shapes,
  el: Element,
  config: Protocol.Overlay.IsolationModeHighlightConfig,
  handles: Handle[]
) {
  const b = bounds(boxModel(el).border);
  const mask = css(config.maskColor);
  s.rect('mask', { left: 0, top: 0, right: innerWidth, bottom: b.top }, mask);
  s.rect('mask', { left: 0, top: b.bottom, right: innerWidth, bottom: innerHeight }, mask);
  s.rect('mask', { left: 0, top: b.top, right: b.left, bottom: b.bottom }, mask);
  s.rect('mask', { left: b.right, top: b.top, right: innerWidth, bottom: b.bottom }, mask);
  const sides: [string, Box, boolean, boolean][] = [
    ['ew-resize', { left: b.right, top: b.top, right: b.right + HANDLE, bottom: b.bottom }, true, false],
    [
      'ns-resize',
      {
        left: b.left,
        top: b.bottom,
        right: b.right,
        bottom: b.bottom + HANDLE,
      },
      false,
      true,
    ],
    [
      'nwse-resize',
      {
        left: b.right,
        top: b.bottom,
        right: b.right + HANDLE,
        bottom: b.bottom + HANDLE,
      },
      true,
      true,
    ],
  ];
  for (const [cursor, box, dx, dy] of sides) {
    s.rect('resizer', box, css(config.resizerColor));
    const handle = document.createElement('div');
    handle.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${box.right - box.left}px;
      height:${box.bottom - box.top}px;pointer-events:auto;cursor:${cursor};touch-action:none`;
    layer.appendChild(handle);
    handles.push({ box, el, dx, dy });
  }
}

/**
 * Starts resizing by the handle under a pointerdown, if any (the last drawn, the corner, first).
 * Found by where it is rather than by the event's target: the handles do not get the page's
 * events while a modal dialog is open (everything but the dialog is inert then), and Chrome's
 * still resize.
 */
function dragHandle(event: PointerEvent, handles: Handle[], onDrag: () => void) {
  const { clientX: x, clientY: y } = event;
  let handle: Handle | undefined;
  for (const h of handles) if (x >= h.box.left && x < h.box.right && y >= h.box.top && y < h.box.bottom) handle = h;
  const target = handle && (isHtmlElement(handle.el) || isSvgElement(handle.el)) ? handle.el : null;
  if (!handle || !target) return;
  event.preventDefault();
  event.stopPropagation();
  const { width, height } = target.getBoundingClientRect();
  const start = { x, y, width, height };
  const stop = new AbortController();
  addEventListener(
    'pointermove',
    move => {
      if (handle.dx) target.style.width = `${Math.max(start.width + move.clientX - start.x, 0)}px`;
      if (handle.dy) target.style.height = `${Math.max(start.height + move.clientY - start.y, 0)}px`;
      onDrag();
    },
    { capture: true, signal: stop.signal }
  );
  for (const end of ['pointerup', 'pointercancel'])
    addEventListener(end, () => stop.abort(), {
      capture: true,
      signal: stop.signal,
    });
}

interface Tools {
  grid: Map<Element, Protocol.Overlay.GridHighlightConfig>;
  flex: Map<Element, Protocol.Overlay.FlexContainerHighlightConfig>;
  container: Map<Element, Protocol.Overlay.ContainerQueryContainerHighlightConfig>;
  snap: Map<Element, Protocol.Overlay.ScrollSnapContainerHighlightConfig>;
  isolated: Map<Element, Protocol.Overlay.IsolationModeHighlightConfig>;
  hinge?: Protocol.Overlay.HingeConfig | undefined;
  cutout?: Protocol.Overlay.DisplayCutoutConfig | undefined;
}

/**
 * The persistent overlays (grid, flex, container query, scroll snap, isolation mode, hinge,
 * display cutout): drawn under highlightNode's, redrawn every frame while any is shown, since
 * Chrome's follow layout, scrolling and resizing alike. Grid, flex, scroll snap and container query
 * overlays are drawn by Chrome's own drawing code (drawing.ts), and so are the hinge and the cutout, in
 * the highlight's overlay over the rest as in Chrome; isolation mode in a click-through SVG layer.
 */
export function registerOverlayTools(ctx: Context, zIndex: number, load: InspectorOverlayLoader | undefined) {
  const tools: Tools = {
    grid: new Map(),
    flex: new Map(),
    container: new Map(),
    snap: new Map(),
    isolated: new Map(),
  };
  const own = new OwnLayer('overlay-tools', RANK.tools, LAYER_STYLE(zIndex));
  let layer: HTMLDivElement | null = null;
  /** The isolation handles drawn, and the listener starting a drag on them while there are any. */
  let handles: Handle[] = [];
  let onPointerDown: AbortController | null = null;
  const listenToHandles = (on: boolean) => {
    if (on && !onPointerDown) {
      onPointerDown = new AbortController();
      addEventListener('pointerdown', e => dragHandle(e, handles, schedule), {
        capture: true,
        signal: onPointerDown.signal,
      });
    } else if (!on) {
      onPointerDown?.abort();
      onPointerDown = null;
      handles = [];
    }
  };
  const drawing = new OverlayDrawing(load, zIndex, 'overlay-drawing', RANK.drawing);
  // The hinge and the cutout, in the highlight's overlay as Chrome draws them, over the rest.
  const device = new OverlayDrawing(load, zIndex, 'overlay-device', RANK.device, 'highlight');
  let frame = 0;
  let drawn = '';

  const active = () =>
    tools.grid.size + tools.flex.size + tools.container.size + tools.snap.size + tools.isolated.size > 0 ||
    !!tools.hinge ||
    !!tools.cutout;

  function draw() {
    frame = 0;
    if (!active()) {
      own.remove();
      listenToHandles(false);
      layer = null;
      drawn = '';
      drawing.draw([]);
      device.draw([]);
      return;
    }
    const calls: DrawCall[] = [];
    const live = <T>(map: Map<Element, T>) => Array.from(map).filter(([el]) => el.isConnected);
    for (const [el, config] of live(tools.grid)) {
      const highlight = gridHighlight(el, config, ctx.declaredValue);
      if (highlight) calls.push(['drawGridHighlight', highlight]);
    }
    for (const [el, config] of live(tools.flex)) {
      const highlight = flexHighlight(el, config);
      if (highlight) calls.push(['drawFlexContainerHighlight', highlight]);
    }
    // After flex, before containers, as in Chrome: its clearing of the paddings and border boxes clears what is under it.
    for (const [el, config] of live(tools.snap)) {
      const highlight = scrollSnapHighlight(el, config);
      if (highlight) calls.push(['drawScrollSnapHighlight', highlight]);
    }
    for (const [el, config] of live(tools.container)) {
      const highlight = containerQueryHighlight(el, config, ctx.containerQueries);
      if (highlight) calls.push(['drawContainerQueryHighlight', highlight]);
    }
    drawing.draw(calls);
    const { hinge, cutout } = tools;
    const deviceCalls: DrawCall[] = [];
    if (hinge) deviceCalls.push(['drawHighlight', hingeHighlight(hinge)]);
    if (cutout) deviceCalls.push(['drawHighlight', cutoutHighlight(cutout)]);
    device.draw(deviceCalls);
    const isolated = live(tools.isolated);
    listenToHandles(isolated.length > 0);
    // Our own layer for isolation mode alone.
    if (!isolated.length) {
      own.remove();
      layer = null;
      drawn = '';
      schedule();
      return;
    }
    if (!own.shown) drawn = '';
    layer = own.show();
    // Rebuilt only when something moved: the isolation handles are rebuilt with the rest.
    const key = JSON.stringify(isolated.map(([el, c]) => [bounds(boxModel(el).border), c]));
    if (key !== drawn) {
      drawn = key;
      layer.replaceChildren();
      const shapes = new Shapes();
      handles = [];
      for (const [el, config] of isolated) isolate(layer, shapes, el, config, handles);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      // Inline, so that the page's own rules for svg do not apply.
      svg.style.cssText = `position:absolute;left:0;top:0;width:100%;height:100%;display:block;overflow:visible;
        margin:0;padding:0;border:0;max-width:none;max-height:none;transform:none;opacity:1;visibility:visible`;
      shapes.build(svg);
      layer.prepend(svg);
    }
    schedule();
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  /** Resolves the nodes of a set* command up front, so that one missing one changes nothing, as in Chrome. */
  function elements<C extends { nodeId: number }>(list: C[]): [Element, C][] {
    const out: [Element, C][] = [];
    for (const config of list) {
      // A merged sandboxed iframe's node: its agent's own document, not drawn here (yet).
      if (ownerOfId(config.nodeId) !== undefined) continue;
      const node = resolveNode(ctx, { nodeId: config.nodeId });
      // A text node or the like is no container: it is left out, as Chrome does.
      if (isElement(node)) out.push([node, config]);
    }
    return out;
  }

  function set<T>(map: Map<Element, T>, entries: [Element, T][]) {
    map.clear();
    for (const [el, config] of entries) map.set(el, config);
    schedule();
  }

  function clear() {
    for (const map of [tools.grid, tools.flex, tools.container, tools.snap, tools.isolated]) map.clear();
    tools.hinge = tools.cutout = undefined;
    cancelAnimationFrame(frame);
    draw();
  }
  ctx.session.onReset(clear);

  return {
    clear,
    commands: {
      setShowGridOverlays: (p: Protocol.Overlay.SetShowGridOverlaysRequest) =>
        set(
          tools.grid,
          elements(p.gridNodeHighlightConfigs).map(([el, c]) => [el, c.gridHighlightConfig])
        ),
      setShowFlexOverlays: (p: Protocol.Overlay.SetShowFlexOverlaysRequest) =>
        set(
          tools.flex,
          elements(p.flexNodeHighlightConfigs).map(([el, c]) => [el, c.flexContainerHighlightConfig])
        ),
      setShowContainerQueryOverlays: (p: Protocol.Overlay.SetShowContainerQueryOverlaysRequest) =>
        set(
          tools.container,
          elements(p.containerQueryHighlightConfigs).map(([el, c]) => [el, c.containerQueryContainerHighlightConfig])
        ),
      setShowScrollSnapOverlays: (p: Protocol.Overlay.SetShowScrollSnapOverlaysRequest) =>
        set(
          tools.snap,
          elements(p.scrollSnapHighlightConfigs).map(([el, c]) => [el, c.scrollSnapContainerHighlightConfig])
        ),
      setShowIsolatedElements: (p: Protocol.Overlay.SetShowIsolatedElementsRequest) =>
        set(
          tools.isolated,
          elements(p.isolatedElementHighlightConfigs).map(([el, c]) => [el, c.isolationModeHighlightConfig])
        ),
      setShowHinge(p: Protocol.Overlay.SetShowHingeRequest) {
        tools.hinge = p.hingeConfig && checkHinge(p.hingeConfig);
        schedule();
      },
      setShowDisplayCutout(p: Protocol.Overlay.SetShowDisplayCutoutRequest) {
        if (p.displayCutoutConfig) checkCutout(p.displayCutoutConfig);
        tools.cutout = p.displayCutoutConfig;
        schedule();
      },
    },
  };
}
