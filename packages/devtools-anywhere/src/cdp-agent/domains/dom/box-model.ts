// Geometry of DOM.getBoxModel and DOM.getContentQuads: an element's boxes and quads in the top
// viewport, through its transforms, CSS zoom and the iframes holding it, as Chrome reports them.
import type { Protocol } from 'devtools-protocol';
import { documentOf, isElement, isHtmlElement, isSvg, isText, styleOf } from '../../core/realm';
import { inkedLineBoxes } from './text-ink';
import {
  type Box,
  type Quad,
  frameScale,
  flatParent,
  frameToTop,
  hasTransformedAncestor,
  isInlineBox,
  lineContentBoxes,
  localToViewport,
  mapPoints,
  mapQuad,
  svgLayout,
  svgRootLayout,
  unmapRects,
  untransformedBoxes,
  zoomOf,
} from '../../core/frames/geometry';

const quad = (r: { left: number; top: number; right: number; bottom: number }) => [
  r.left,
  r.top,
  r.right,
  r.top,
  r.right,
  r.bottom,
  r.left,
  r.bottom,
];

/**
 * Viewport mapping of an element's untransformed border box, when it or an ancestor is transformed;
 * null for plain layouts, where the bounding rectangle is exact. The box and its size are in the
 * viewport's pixels the element's layout uses (its CSSOM lengths times its zoom).
 */
function transformedLayout(el: Element, rect: DOMRect): { m: DOMMatrix; width: number; height: number } | null {
  if (isSvg(el, 'svg') && hasTransformedAncestor(el)) return svgRootLayout(el);
  if (!isHtmlElement(el) || !hasTransformedAncestor(el)) return null;
  let m = localToViewport(el);
  if (!m || (m.is2D && m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1)) return null;
  const style = styleOf(el);
  const { width, height } = layoutSize(el, style);
  // Trust the mapping only if it lands where the browser put the element.
  const bounds = (mapping: DOMMatrix) => {
    const xs: number[] = [];
    const ys: number[] = [];
    mapQuad(mapping, { left: 0, top: 0, right: width, bottom: height }).forEach((v, i) => (i % 2 ? ys : xs).push(v));
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  };
  let b = bounds(m);
  // The line boxes of an inline element can fall short of its bounds, when transformed.
  const inline = style.display === 'inline';
  // Offsets are whole unzoomed pixels: under zoom, a 2D mapping is put back where the bounds say,
  // which are those of the transformed border box (unzoomed, the mapping is left as it was).
  const z = zoomOf(el);
  const slack = 1 + z;
  if (z !== 1 && !inline && Math.abs(rect.left - b.left) <= slack && Math.abs(rect.top - b.top) <= slack) {
    if (m.is2D) {
      m = new DOMMatrix().translate(rect.left - b.left, rect.top - b.top).multiply(m);
      b = bounds(m);
    } else {
      // In 3D the bounds do not move with a shift on screen: the box is moved in its own plane,
      // by Newton steps on how a local pixel moves them.
      for (let i = 0; i < 3; i++) {
        const dx = rect.left - b.left;
        const dy = rect.top - b.top;
        if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) break;
        const bx = bounds(m.translate(1, 0));
        const by = bounds(m.translate(0, 1));
        const [a, c, e, d] = [bx.left - b.left, by.left - b.left, bx.top - b.top, by.top - b.top];
        const det = a * d - c * e;
        if (Math.abs(det) < 1e-6) break;
        m = m.translate((d * dx - c * dy) / det, (a * dy - e * dx) / det);
        b = bounds(m);
      }
    }
  }
  const near = (a: number, c: number, inside: number) => (inline ? (c - a) * inside >= -1 : Math.abs(a - c) <= 1);
  const ok =
    near(b.left, rect.left, 1) &&
    near(b.right, rect.right, -1) &&
    near(b.top, rect.top, 1) &&
    near(b.bottom, rect.bottom, -1);
  return ok ? { m, width, height } : null;
}

/**
 * The untransformed size of an HTML element's border box, in the pixels its layout uses: from its
 * computed size, which is not rounded like offsetWidth (that, times its zoom, is the fallback).
 */
function layoutSize(el: HTMLElement, style: CSSStyleDeclaration): { width: number; height: number } {
  const z = zoomOf(el);
  const width = el.offsetWidth * z;
  const height = el.offsetHeight * z;
  // Unzoomed, offsetWidth is what was always used.
  if (z === 1) return { width, height };
  const px = (name: string) => parseFloat(style.getPropertyValue(name));
  const edges = (a: string, b: string) =>
    style.boxSizing === 'border-box'
      ? 0
      : px(`padding-${a}`) + px(`padding-${b}`) + px(`border-${a}-width`) + px(`border-${b}-width`);
  const w = (px('width') + edges('left', 'right')) * z;
  const h = (px('height') + edges('top', 'bottom')) * z;
  // Off by more than the rounding (inline boxes, scrollbars, …): the computed size is not the box's.
  return {
    width: Math.abs(w - width) <= z ? w : width,
    height: Math.abs(h - height) <= z ? h : height,
  };
}

/**
 * Content, padding, border and margin boxes of an element, in the top viewport: transformed quads
 * like Chrome's, with the untransformed layout size (in its unzoomed pixels) as width and height.
 * Those of a node in an iframe are placed where the iframe shows it: what the overlay draws.
 */
export function boxModel(el: Element): Protocol.DOM.BoxModel {
  return mapModel(boxModelInFrame(el), frameToTop(el.ownerDocument));
}

/**
 * {@link boxModel} as DOM.getBoxModel reports it: like Chrome, the quads of a node in an iframe
 * are divided by the scale the zoom of the iframes holding it gives its document.
 */
export function reportedBoxModel(el: Element): Protocol.DOM.BoxModel {
  return mapModel(boxModelInFrame(el), reportedFrameToTop(el.ownerDocument));
}

function mapModel(model: Protocol.DOM.BoxModel, m: DOMMatrix | null): Protocol.DOM.BoxModel {
  if (!m) return model;
  const { content, padding, border, margin } = model;
  return {
    ...model,
    content: mapPoints(m, content),
    padding: mapPoints(m, padding),
    border: mapPoints(m, border),
    margin: mapPoints(m, margin),
  };
}

/**
 * Maps an element's border-box coordinates (origin at its top left, before transforms) to the top
 * viewport, as {@link boxModel} places its boxes, with the untransformed size of its border box:
 * for what is drawn over parts of an element (the overlay's grid tracks, say).
 */
export function borderBoxToTop(el: Element): { m: DOMMatrix; width: number; height: number } {
  const rect = el.getBoundingClientRect();
  // In its unzoomed lengths, like its computed ones: scaled by its CSS zoom.
  const k = zoomOf(el);
  const transformed = transformedLayout(el, rect);
  const layout = transformed
    ? { m: transformed.m.scale(k, k), width: transformed.width / k, height: transformed.height / k }
    : { m: new DOMMatrix().translate(rect.left, rect.top).scale(k, k), width: rect.width / k, height: rect.height / k };
  const frame = frameToTop(el.ownerDocument);
  return frame ? { ...layout, m: frame.multiply(layout.m) } : layout;
}

/** {@link boxModel} in the viewport of the element's own document. */
function boxModelInFrame(el: Element): Protocol.DOM.BoxModel {
  const svg = svgLayout(el);
  if (svg) {
    const { quad: q, width, height } = svg;
    return { content: q, padding: q, border: q, margin: q, width, height };
  }
  const rect = el.getBoundingClientRect();
  const style = styleOf(el);
  // Computed lengths are unzoomed: the layout uses them times the element's zoom.
  const z = zoomOf(el);
  const px = (name: string) => (parseFloat(style.getPropertyValue(name)) || 0) * z;
  const side = (prefix: string, suffix = '') => ({
    top: px(`${prefix}-top${suffix}`),
    right: px(`${prefix}-right${suffix}`),
    bottom: px(`${prefix}-bottom${suffix}`),
    left: px(`${prefix}-left${suffix}`),
  });
  const margin = side('margin');
  // An inline box's top and bottom margins are left out, as Chrome does (BuildNodeQuads).
  if (isInlineBox(el)) margin.top = margin.bottom = 0;
  const border = side('border', '-width');
  const padding = side('padding');
  const layout = transformedLayout(el, rect);
  const borderBox = layout
    ? { left: 0, top: 0, right: layout.width, bottom: layout.height }
    : { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  const paddingBox = {
    left: borderBox.left + border.left,
    top: borderBox.top + border.top,
    right: borderBox.right - border.right,
    bottom: borderBox.bottom - border.bottom,
  };
  const contentBox = {
    left: paddingBox.left + padding.left,
    top: paddingBox.top + padding.top,
    right: paddingBox.right - padding.right,
    bottom: paddingBox.bottom - padding.bottom,
  };
  const marginBox = {
    left: borderBox.left - margin.left,
    top: borderBox.top - margin.top,
    right: borderBox.right + margin.right,
    bottom: borderBox.bottom + margin.bottom,
  };
  const toQuad = layout ? (b: Box) => mapQuad(layout.m, b) : quad;
  return {
    content: toQuad(contentBox),
    padding: toQuad(paddingBox),
    border: toQuad(borderBox),
    margin: toQuad(marginBox),
    // In unzoomed pixels, as Chrome adjusts them for the element's zoom.
    width: Math.round((layout ? layout.width : rect.width) / z),
    height: Math.round((layout ? layout.height : rect.height) / z),
  };
}

/**
 * Quads of a node for DOM.getContentQuads, in the top viewport (through the iframes holding it):
 * an element's border box or line boxes, transformed when it is, or a text node's line boxes.
 */
export function contentQuads(node: Element | Text): Quad[] {
  const quads = ownQuads(node);
  const m = reportedFrameToTop(documentOf(node));
  return m ? quads.map(q => mapPoints(m, q)) : quads;
}

/**
 * A node's quads in its document's viewport; a display: contents element, which has no box, gives
 * those of what it holds (in the flat tree), as Chrome does (measured).
 */
function ownQuads(node: Element | Text): Quad[] {
  if (isText(node)) return textQuads(node);
  if (styleOf(node).display !== 'contents') return elementQuads(node);
  const children =
    node.shadowRoot?.childNodes ??
    (node.localName === 'slot' && 'assignedNodes' in node && (node as HTMLSlotElement).assignedNodes().length
      ? (node as HTMLSlotElement).assignedNodes()
      : node.childNodes);
  return Array.from(children).flatMap(child => (isText(child) || isElement(child) ? ownQuads(child) : []));
}

/**
 * Maps a frame's viewport to the top one as Chrome reports the quads of its nodes: where the
 * iframes show it, divided by the scale their zoom gives it. Null for the top document.
 */
function reportedFrameToTop(doc: Document): DOMMatrix | null {
  const m = frameToTop(doc);
  const k = frameScale(doc);
  return m && k !== 1 ? new DOMMatrix().scale(1 / k, 1 / k).multiply(m) : m;
}

/**
 * Quads of a text node in its document's viewport: its line boxes, transformed with the box they
 * are laid out in when that is. They are mapped from the border box of the nearest ancestor in the
 * flat tree that is neither an inline box (inline boxes take no transform, and their bounds are not
 * one box) nor display: contents.
 */
function textQuads(text: Text, united = false): Quad[] {
  const { boxes, m } = textBoxes(text);
  const all = united && boxes.length ? [unite(boxes)] : boxes;
  return m ? all.map(b => mapQuad(m, b)) : all.map(quad);
}

/**
 * A text node's line boxes as {@link textQuads} finds them: in the coordinates of the box they are
 * laid out in, with `m` mapping those to its document's viewport, when that box is transformed.
 */
function textBoxes(text: Text, ink = false): { boxes: Box[]; m: DOMMatrix | null } {
  const range = documentOf(text).createRange();
  range.selectNodeContents(text);
  const rects = Array.from(range.getClientRects());
  // Up the flat tree, past slots and other display: contents elements, which have no box.
  let box = flatParent(text);
  while (box && (isInlineBox(box) || styleOf(box).display === 'contents')) box = flatParent(box);
  const layout = rects.length && box ? transformedLayout(box, box.getBoundingClientRect()) : null;
  const unmapped = layout ? unmapRects(layout.m, rects) : null;
  const local = layout && box && (unmapped ?? untransformedBoxes(box, () => range.getClientRects()));
  if (!layout || !local) return { boxes: ink ? inkedLineBoxes(text, rects, r => r) : rects, m: null };
  // The ink is measured where client rects map back to the layout (not under 3D transforms).
  const m = layout.m;
  return { boxes: ink && unmapped ? inkedLineBoxes(text, local, r => unmapRects(m, r)) : local, m };
}

/**
 * Where the overlay draws a text node's highlight (Blink's VisualOverflowRect of its LayoutText,
 * measured to be the union of its line boxes and their ink, text-ink.ts): that union in the top
 * viewport as the iframes show it, and its untransformed size; null for text with no line box.
 */
export function textHighlightBox(text: Text): { quad: Quad; width: number; height: number } | null {
  const { boxes, m } = textBoxes(text, true);
  if (!boxes.length) return null;
  const united = unite(boxes);
  const q = m ? mapQuad(m, united) : quad(united);
  const top = frameToTop(documentOf(text));
  return {
    quad: top ? mapPoints(top, q) : q,
    width: united.right - united.left,
    height: united.bottom - united.top,
  };
}

/**
 * The quads Chrome's highlight gives an SVG element that is not an outermost <svg> (BuildSVGQuads):
 * its own, as DOM.getContentQuads has them, but where the iframes show it. None for any other.
 */
export function svgHighlightQuads(el: Element): Quad[] | null {
  if (!svgLayout(el)) return null;
  const top = frameToTop(documentOf(el));
  const quads = ownQuads(el);
  return top ? quads.map(q => mapPoints(top, q)) : quads;
}

const unite = (boxes: Box[]): Box => ({
  left: Math.min(...boxes.map(b => b.left)),
  top: Math.min(...boxes.map(b => b.top)),
  right: Math.max(...boxes.map(b => b.right)),
  bottom: Math.max(...boxes.map(b => b.bottom)),
});

/**
 * A visible text node's box model as Chrome gives it (measured): every box the union of its line
 * boxes, transformed with them, sized by the whole pixels that enclose those line boxes on screen;
 * null for text with no line box.
 */
export function textBoxModel(text: Text): Protocol.DOM.BoxModel | null {
  const [united] = textQuads(text, true);
  if (!united) return null;
  const m = reportedFrameToTop(documentOf(text));
  const q = m ? mapPoints(m, united) : united;
  // The size is that of the line boxes' own bounds on screen.
  const lines = textQuads(text).map(line => (m ? mapPoints(m, line) : line));
  const xs = lines.flatMap(line => line.filter((_, i) => i % 2 === 0));
  const ys = lines.flatMap(line => line.filter((_, i) => i % 2 === 1));
  const width = Math.ceil(Math.max(...xs)) - Math.floor(Math.min(...xs));
  const height = Math.ceil(Math.max(...ys)) - Math.floor(Math.min(...ys));
  return { content: q, padding: q, border: q, margin: q, width, height };
}

/** Quads of an element in its document's viewport: its border box, or its line boxes; transformed when it is. */
function elementQuads(el: Element): Quad[] {
  const svg = svgLayout(el);
  if (svg) return [svg.quad];
  const rects = Array.from(el.getClientRects());
  const inline = isInlineBox(el);
  let boxes: Box[] = rects.map(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
  let m: DOMMatrix | null = null;
  if (rects.length === 1 && rects[0] && !inline) {
    const layout = transformedLayout(el, rects[0]);
    if (layout) {
      m = layout.m;
      boxes = [{ left: 0, top: 0, right: layout.width, bottom: layout.height }];
    }
  } else if (rects.length) {
    const layout = transformedLayout(el, el.getBoundingClientRect());
    // When the bounds do not tell the line boxes apart, they are measured untransformed.
    const local = layout && (unmapRects(layout.m, rects) ?? (inline ? untransformedBoxes(el) : null));
    if (layout && local) {
      m = layout.m;
      boxes = local;
    }
  }
  if (inline) boxes = lineContentBoxes(el, boxes);
  return boxes.map(b => (m ? mapQuad(m, b) : quad(b)));
}
