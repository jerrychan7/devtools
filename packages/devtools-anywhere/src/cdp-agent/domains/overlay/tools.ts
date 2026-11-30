import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { ownerOfId } from '../../core/frames/merged-frames';
import { isElement, isHtmlElement, isSvgElement, realmOf } from '../../core/realm';
import { CdpError } from '../../core/session';
import { boxModel, resolveNode } from '../dom/dom';
import { LAYER_STYLE, OwnLayer, RANK } from '../../core/top-layer';
import { OverlayDrawing, type DrawCall, type InspectorOverlayLoader } from './drawing';
import { flexHighlight } from './highlights/flex';
import { gridHighlight } from './highlights/grid';

type RGBA = Protocol.DOM.RGBA;
type LineStyle = Protocol.Overlay.LineStyle;
type Box = { left: number; top: number; right: number; bottom: number };

/** A color as CSS; none, the part is not drawn, as in Chrome, which paints only what is given a color. */
const css = (c: RGBA | undefined) => (c ? `rgba(${c.r},${c.g},${c.b},${c.a ?? 1})` : '');

/** Axis-aligned bounds of a CDP quad. */
function bounds(quad: number[]): Box {
  const xs = quad.filter((_, i) => i % 2 === 0);
  const ys = quad.filter((_, i) => i % 2 === 1);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

/** An element's computed style, in its own realm. */
const styleOf = (el: Element) => realmOf(el).getComputedStyle(el);

/** A CSS length in px, 0 for `normal`, `auto` and the like. */
const px = (value: string) => parseFloat(value) || 0;

/**
 * What the tools draw, as SVG markup in viewport coordinates: each shape says what it is
 * (`data-kind`), so that its geometry can be checked.
 */
class Shapes {
  readonly parts: string[] = [];

  rect(kind: string, b: Box, fill: string, stroke = '', dash = false) {
    if (!fill && !stroke) return;
    this.parts.push(
      `<rect data-kind="${kind}" x="${b.left}" y="${b.top}" width="${Math.max(b.right - b.left, 0)}" height="${Math.max(b.bottom - b.top, 0)}" fill="${fill || 'none'}" stroke="${stroke || 'none'}"${dash ? ' stroke-dasharray="3 3"' : ''}/>`
    );
  }

  line(kind: string, x1: number, y1: number, x2: number, y2: number, stroke: string, dash = false) {
    if (!stroke) return;
    this.parts.push(
      `<line data-kind="${kind}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}"${dash ? ' stroke-dasharray="3 3"' : ''}/>`
    );
  }

  path(kind: string, d: string, fill: string) {
    if (fill) this.parts.push(`<path data-kind="${kind}" d="${d}" fill="${fill}"/>`);
  }

  /** A path stroked `width` px wide, centered on it; unlike a rect's, drawn when it encloses nothing. */
  stroke(kind: string, d: string, stroke: string, width: number) {
    if (stroke)
      this.parts.push(`<path data-kind="${kind}" d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}"/>`);
  }

  /** A box outlined in a line style, dashed when its pattern is. */
  outline(kind: string, b: Box, style: LineStyle | undefined) {
    this.rect(kind, b, '', css(style?.color), style?.pattern === 'dashed' || style?.pattern === 'dotted');
  }
}

/**
 * A box in the top viewport scaled from the element's own px: a same-origin iframe's content may
 * be zoomed or scaled, as its box model maps it.
 */
function scaleOf(el: Element, model: Protocol.DOM.BoxModel) {
  const border = bounds(model.border);
  const { width, height } = el.getBoundingClientRect();
  return { x: width ? (border.right - border.left) / width : 1, y: height ? (border.bottom - border.top) / height : 1 };
}

/** The container's border box; its descendants that query it are not found, so not drawn. */
function drawContainer(s: Shapes, el: Element, config: Protocol.Overlay.ContainerQueryContainerHighlightConfig) {
  const type = styleOf(el).containerType;
  if (!type || type === 'normal') return;
  s.outline('container', bounds(boxModel(el).border), config.containerBorder);
}

/** The snapport (padding box less `scroll-padding`) and the snap areas (border boxes plus `scroll-margin`). */
function drawScrollSnap(s: Shapes, el: Element, config: Protocol.Overlay.ScrollSnapContainerHighlightConfig) {
  const style = styleOf(el);
  if (!style.scrollSnapType || style.scrollSnapType === 'none') return;
  const model = boxModel(el);
  const k = scaleOf(el, model);
  const pad = bounds(model.padding);
  const port = {
    left: pad.left + px(style.scrollPaddingLeft) * k.x,
    top: pad.top + px(style.scrollPaddingTop) * k.y,
    right: pad.right - px(style.scrollPaddingRight) * k.x,
    bottom: pad.bottom - px(style.scrollPaddingBottom) * k.y,
  };
  const paddingColor = css(config.scrollPaddingColor);
  if (paddingColor)
    s.path(
      'scroll-padding',
      `M${pad.left} ${pad.top}H${pad.right}V${pad.bottom}H${pad.left}Z M${port.left} ${port.top}V${port.bottom}H${port.right}V${port.top}Z`,
      paddingColor
    );
  s.outline('snapport', port, config.snapportBorder);
  for (const area of Array.from(el.querySelectorAll('*'))) {
    const a = styleOf(area);
    if (!a.scrollSnapAlign || a.scrollSnapAlign === 'none') continue;
    const border = bounds(boxModel(area).border);
    const margin = {
      left: border.left - px(a.scrollMarginLeft) * k.x,
      top: border.top - px(a.scrollMarginTop) * k.y,
      right: border.right + px(a.scrollMarginRight) * k.x,
      bottom: border.bottom + px(a.scrollMarginBottom) * k.y,
    };
    s.rect('scroll-margin', margin, css(config.scrollMarginColor));
    s.outline('snap-area', border, config.snapAreaBorder);
  }
}

/** Draws a display cutout, in viewport coordinates, as `Overlay.setShowDisplayCutout` gives it. */
function drawCutout(s: Shapes, config: Protocol.Overlay.DisplayCutoutConfig) {
  const { x, y, width: w, height: h } = config.rect;
  const fill = config.contentColor ? css(config.contentColor) : 'rgba(0,0,0,1)';
  const box = { left: x, top: y, right: x + w, bottom: y + h };
  if (config.shape === 'rectangle') s.rect('cutout', box, fill);
  else if (config.shape === 'pill') {
    const r = Math.min(config.borderRadius ?? 0, w / 2, h / 2);
    s.path(
      'cutout',
      `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`,
      fill
    );
  } else if (config.shape === 'circle') {
    const r = config.radius ?? 0;
    const cx = config.cx ?? 0;
    const cy = config.cy ?? 0;
    s.path('cutout', `M${cx - r} ${cy}A${r} ${r} 0 1 0 ${cx + r} ${cy}A${r} ${r} 0 1 0 ${cx - r} ${cy}Z`, fill);
  } else {
    // A notch: shoulders curving out of the top edge, rounded lower corners.
    const u = Math.min(config.upperRadius ?? 0, w / 4);
    const l = Math.min(config.lowerRadius ?? 0, w / 4, h);
    s.path(
      'cutout',
      `M${x - u} ${y}H${x + w + u}A${u} ${u} 0 0 0 ${x + w} ${y + u}V${y + h - l}A${l} ${l} 0 0 1 ${x + w - l} ${y + h}H${x + l}A${l} ${l} 0 0 1 ${x} ${y + h - l}V${y + u}A${u} ${u} 0 0 0 ${x - u} ${y}Z`,
      fill
    );
  }
}

/**
 * The hinge as Chrome paints it: filled dark gray unless given a color, outlined 2px centered on
 * its edges, which is all there is of a fold with no width (the frontend's foldable devices).
 */
function drawHinge(s: Shapes, hinge: Protocol.Overlay.HingeConfig) {
  const { x, y, width, height } = hinge.rect;
  s.rect('hinge', { left: x, top: y, right: x + width, bottom: y + height }, css(hinge.contentColor) || HINGE_COLOR);
  s.stroke('hinge-outline', `M${x} ${y}H${x + width}V${y + height}H${x}Z`, css(hinge.outlineColor), 2);
}

const HINGE_COLOR = 'rgba(38,38,38,1)';

/**
 * Checks a hinge's config as Chrome deserializes and checks it, and returns it with its rectangle
 * in whole pixels, as Chrome takes it. A config kept unchecked would throw on each redraw.
 */
function checkHinge(config: Protocol.Overlay.HingeConfig): Protocol.Overlay.HingeConfig {
  const bad = (name: string, why: string): never => {
    throw new CdpError('Invalid parameters', -32602, `Failed to deserialize params.hingeConfig.${name} - ${why}`);
  };
  const rect: unknown = config.rect;
  if (rect === undefined) bad('rect', 'BINDINGS: mandatory field missing');
  if (typeof rect !== 'object' || rect === null || Array.isArray(rect)) return bad('rect', 'CBOR: map start expected');
  const fields = new Map(Object.entries(rect));
  const keys = ['height', 'width', 'x', 'y'] as const;
  for (const key of keys) {
    const value: unknown = fields.get(key);
    if (value !== undefined && typeof value !== 'number') bad(`rect.${key}`, 'BINDINGS: double value expected');
  }
  for (const key of keys) if (fields.get(key) === undefined) bad(`rect.${key}`, 'BINDINGS: mandatory field missing');
  const [x, y, width, height] = [config.rect.x, config.rect.y, config.rect.width, config.rect.height].map(Math.trunc);
  if ([x, y, width, height].some(n => n === undefined || n < 0)) throw new CdpError('Invalid hinge rectangle.', -32602);
  return { ...config, rect: { x: x ?? 0, y: y ?? 0, width: width ?? 0, height: height ?? 0 } };
}

/** Checks a cutout's config as Chrome does, in the same order. */
function checkCutout(config: Protocol.Overlay.DisplayCutoutConfig) {
  const { rect } = config;
  const numbers = [rect.x, rect.y, rect.width, rect.height, config.borderRadius, config.upperRadius];
  numbers.push(config.lowerRadius, config.cx, config.cy, config.radius);
  if (numbers.some(n => n !== undefined && n < 0)) throw new CdpError('Invalid display cutout geometry.', -32602);
  const shapes: string[] = ['pill', 'notch', 'circle', 'rectangle'];
  if (!shapes.includes(config.shape)) throw new CdpError('Unsupported display cutout shape.', -32602);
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
    ['ns-resize', { left: b.left, top: b.bottom, right: b.right, bottom: b.bottom + HANDLE }, false, true],
    ['nwse-resize', { left: b.right, top: b.bottom, right: b.right + HANDLE, bottom: b.bottom + HANDLE }, true, true],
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
    addEventListener(end, () => stop.abort(), { capture: true, signal: stop.signal });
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
 * Chrome's follow layout, scrolling and resizing alike. Grid and flex are drawn by Chrome's own
 * drawing code (drawing.ts), the others in a click-through SVG layer.
 */
export function registerOverlayTools(ctx: Context, zIndex: number, load: InspectorOverlayLoader | undefined) {
  const tools: Tools = { grid: new Map(), flex: new Map(), container: new Map(), snap: new Map(), isolated: new Map() };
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
    drawing.draw(calls);
    const s = new Shapes();
    for (const [el, config] of live(tools.container)) drawContainer(s, el, config);
    for (const [el, config] of live(tools.snap)) drawScrollSnap(s, el, config);
    const isolated = live(tools.isolated);
    listenToHandles(isolated.length > 0);
    const { hinge, cutout } = tools;
    if (hinge) drawHinge(s, hinge);
    if (cutout) drawCutout(s, cutout);
    // No layer for grid and flex alone, which the drawing layer draws: its SVG markup is what pages
    // requiring Trusted Types refuse.
    if (!s.parts.length && !isolated.length) {
      own.remove();
      layer = null;
      drawn = '';
      schedule();
      return;
    }
    if (!own.shown) drawn = '';
    layer = own.show();
    // Rebuilt only when something moved: the isolation handles are rebuilt with the rest.
    const key = s.parts.join('') + JSON.stringify(isolated.map(([el, c]) => [bounds(boxModel(el).border), c]));
    if (key !== drawn) {
      drawn = key;
      layer.replaceChildren();
      const shapes = new Shapes();
      shapes.parts.push(...s.parts);
      handles = [];
      for (const [el, config] of isolated) isolate(layer, shapes, el, config, handles);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      // Inline, so that the page's own rules for svg do not apply.
      svg.style.cssText = `position:absolute;left:0;top:0;width:100%;height:100%;display:block;overflow:visible;
        margin:0;padding:0;border:0;max-width:none;max-height:none;transform:none;opacity:1;visibility:visible`;
      svg.innerHTML = shapes.parts.join('');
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
