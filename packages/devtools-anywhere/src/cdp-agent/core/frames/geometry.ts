import {
  contentDocumentOf,
  isFrameOwner,
  isHtmlElement,
  isShadowRoot,
  isSvg,
  isSvgElement,
  realmOf,
  styleOf,
} from '../realm';
import { frames } from './frames';

/** A CDP quad: x1 y1 … x4 y4, clockwise from the top left. */
export type Quad = number[];

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const rectQuad = (r: Box): Quad => [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom];

/** The quad of `box` (in an element's local, untransformed coordinates) mapped through `m`. */
export const mapQuad = (m: DOMMatrixReadOnly, box: Box): Quad => mapPoints(m, rectQuad(box));

/** An SVG element with a bounding box and screen CTM (`SVGGraphicsElement`), of any realm. */
const isSvgGraphics = (el: Element): el is SVGGraphicsElement => isSvgElement(el) && 'getBBox' in el;

/** An SVG shape (`SVGGeometryElement`), of any realm. */
const isSvgGeometry = (el: Element): el is SVGGeometryElement => isSvgGraphics(el) && 'getTotalLength' in el;

/**
 * An element's CSS zoom, its ancestors' included (`currentCSSZoom`): the factor from the lengths
 * the CSSOM gives for it (offsets, client and scroll positions, computed lengths and transforms,
 * all unzoomed) to the viewport's pixels its layout uses.
 */
export function zoomOf(el: Element): number {
  const zoom = Reflect.get(el, 'currentCSSZoom');
  return typeof zoom === 'number' && zoom > 0 ? zoom : 1;
}

/** `m`, given in an element's unzoomed lengths, in the viewport's pixels its layout uses. */
const zoomed = (m: DOMMatrix, z: number) => {
  if (z === 1) return m;
  // A 2D one stays 2D (is2D), as callers rely on.
  const [s, r] = m.is2D
    ? [new DOMMatrix().scale(z, z), new DOMMatrix().scale(1 / z, 1 / z)]
    : [new DOMMatrix().scale(z, z, z), new DOMMatrix().scale(1 / z, 1 / z, 1 / z)];
  return s.multiply(m).multiply(r);
};

const isTransformed = (style: CSSStyleDeclaration) =>
  style.transform !== 'none' ||
  ['translate', 'rotate', 'scale'].some(p => {
    const v = style.getPropertyValue(p);
    return v !== '' && v !== 'none';
  });

/**
 * Whether an element with this style is the containing block of its fixed descendants. A container
 * query's container-type, size or inline-size, does not make one (measured).
 */
const containsFixed = (style: CSSStyleDeclaration) =>
  isTransformed(style) ||
  style.perspective !== 'none' ||
  style.filter !== 'none' ||
  style.backdropFilter !== 'none' ||
  /\b(paint|layout|strict|content)\b/.test(style.contain) ||
  /\b(transform|perspective|filter|translate|rotate|scale|contain)\b/.test(style.willChange) ||
  style.getPropertyValue('content-visibility') === 'auto' ||
  style.transformStyle === 'preserve-3d' ||
  !['', 'none'].includes(style.getPropertyValue('offset-path'));

/** Whether an element with this style is the containing block of its absolutely positioned descendants. */
const containsAbsolute = (style: CSSStyleDeclaration) => style.position !== 'static' || containsFixed(style);

/**
 * The containing block of a fixed or absolute element, up the flat tree (past display: contents
 * elements, which have no box): null when it is the viewport or the initial containing block,
 * undefined when it is one this mapping cannot follow (an SVG element's).
 */
function containingBlock(el: Element, fixed: boolean): HTMLElement | null | undefined {
  for (let a = flatParent(el); a; a = flatParent(a)) {
    const style = styleOf(a);
    if (style.display === 'contents') continue;
    if (fixed ? containsFixed(style) : containsAbsolute(style)) return isHtmlElement(a) ? a : undefined;
  }
  return null;
}

/**
 * Whether the element or an ancestor (up the flat tree, out of shadow trees) is transformed: a
 * cheap check before following the layout.
 */
export function hasTransformedAncestor(el: Element): boolean {
  for (let a: Element | null = el; a; a = flatParent(a)) if (isTransformed(styleOf(a))) return true;
  return false;
}

/** A translate length; percentages are relative to the element's own border box, like CSS. */
const length = (v: string, size: number) => {
  // A computed calc() is a sum of lengths and percentages, e.g. calc(50% + 10px).
  const inner = v.startsWith('calc(') && v.endsWith(')') ? v.slice(5, -1) : v;
  let total = 0;
  for (const term of inner.replace(/\s+([+-])\s+/g, ' $1').split(' ')) {
    const n = parseFloat(term) || 0;
    total += term.endsWith('%') ? (n / 100) * size : n;
  }
  return total;
};

/** A computed value's parts, split at the spaces outside parentheses. */
function parts(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let part = '';
  for (const ch of v) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ' ' && !depth) {
      if (part) out.push(part);
      part = '';
    } else part += ch;
  }
  if (part) out.push(part);
  return out;
}

/**
 * An element's translate, rotate and scale composed, in its computed (unzoomed) lengths, before its
 * transform origin is applied.
 */
function individualTransforms(el: Element, style: CSSStyleDeclaration): DOMMatrix {
  let m = new DOMMatrix();
  const translate = style.getPropertyValue('translate');
  if (translate && translate !== 'none') {
    const [x = '0', y = '0', z = '0'] = parts(translate);
    const w = isHtmlElement(el) ? el.offsetWidth : 0;
    const h = isHtmlElement(el) ? el.offsetHeight : 0;
    m = m.translate(length(x, w), length(y, h), parseFloat(z) || 0);
  }
  const rotate = style.getPropertyValue('rotate');
  if (rotate && rotate !== 'none') {
    // An angle, or an axis (x, y, z or three numbers) then an angle.
    const r = parts(rotate);
    const angle = parseFloat(r.pop() ?? '') || 0;
    const [x = 'z', y = '0', z = '1'] = r;
    const axis = x === 'x' ? [1, 0, 0] : x === 'y' ? [0, 1, 0] : x === 'z' ? [0, 0, 1] : [x, y, z].map(Number);
    m = m.rotateAxisAngle(axis[0], axis[1], axis[2], angle);
  }
  const scale = style.getPropertyValue('scale');
  if (scale && scale !== 'none') {
    const [x = '1', y = x, z = '1'] = scale.split(' ');
    m = m.scale(parseFloat(x), parseFloat(y), parseFloat(z));
  }
  return m;
}

/**
 * The element's own transform, about its transform origin, or null without one; in the viewport's
 * pixels its layout uses (its computed transform is in unzoomed lengths).
 */
function ownTransform(el: Element, style = styleOf(el)): DOMMatrix | null {
  const hasTransform = style.transform !== 'none';
  if (!isTransformed(style)) return null;
  // Composes translate, rotate, scale and transform in the order CSS applies them.
  let m = individualTransforms(el, style);
  if (hasTransform) m = m.multiply(new DOMMatrix(style.transform));
  const [ox = 0, oy = 0, oz = 0] = style.transformOrigin.split(' ').map(v => parseFloat(v) || 0);
  return zoomed(new DOMMatrix().translate(ox, oy, oz).multiply(m).translate(-ox, -oy, -oz), zoomOf(el));
}

/** The perspective an element gives its children, about its perspective origin, in its zoomed pixels. */
function perspectiveOf(style: CSSStyleDeclaration, z: number): DOMMatrix | null {
  const distance = parseFloat(style.perspective);
  if (!(distance > 0)) return null;
  const [ox = 0, oy = 0] = style.perspectiveOrigin.split(' ').map(v => parseFloat(v) || 0);
  const p = new DOMMatrix();
  p.m34 = -1 / distance;
  return zoomed(new DOMMatrix().translate(ox, oy).multiply(p).translate(-ox, -oy), z);
}

/** Drops the z row and column, as where a 3D rendering context ends (Blink's FlattenTo2d). */
function flatten(m: DOMMatrix): DOMMatrix {
  const f = DOMMatrix.fromMatrix(m);
  f.m13 = 0;
  f.m23 = 0;
  f.m43 = 0;
  f.m31 = 0;
  f.m32 = 0;
  f.m34 = 0;
  f.m33 = 1;
  return f;
}

/**
 * Where the border box of the body or root element is in the document, before its transform
 * (their offsetLeft and offsetTop are always 0).
 */
function documentPosition(el: HTMLElement): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  let dx = 0;
  let dy = 0;
  const own = ownTransform(el);
  if (own) {
    const z = zoomOf(el);
    const q = mapQuad(own, { left: 0, top: 0, right: el.offsetWidth * z, bottom: el.offsetHeight * z });
    dx = Math.min(...q.filter((_, i) => i % 2 === 0));
    dy = Math.min(...q.filter((_, i) => i % 2 === 1));
  }
  const win = realmOf(el);
  return { x: rect.left - dx + win.scrollX, y: rect.top - dy + win.scrollY };
}

/**
 * Maps the element's border-box coordinates (origin at its top left, before transforms, in the
 * viewport's pixels its layout uses: its CSSOM lengths times {@link zoomOf}) to the viewport, from container to container (offsetParent, which in Chrome includes transformed and
 * perspective elements): their transforms and perspectives, the scrolling in between, and 3D
 * rendering contexts flattened where they end. Null when the layout cannot be followed that way
 * (SVG, …): callers fall back to the bounding rectangle.
 */
export function localToViewport(el: Element): DOMMatrix | null {
  if (!isHtmlElement(el)) return null;
  const doc = el.ownerDocument;
  const win = realmOf(el);
  const scrolling = doc.scrollingElement;
  let m = new DOMMatrix();
  // Each element's computed style is read once, as the node and then as the container.
  for (let node: HTMLElement = el, style = styleOf(el); ;) {
    const own = ownTransform(node, style);
    if (own) m = own.multiply(m);
    let container = node.offsetParent;
    const position = style.position;
    // A zoomed fixed or absolute element's offsetParent can be a positioned or plain ancestor that is
    // not its containing block, while its offsets are from that block (Chrome 159, measured).
    if (
      (position === 'fixed' || position === 'absolute') &&
      isHtmlElement(container) &&
      // Table parts and the body are offsetParents of their own, positioned or not.
      !/^(td|th|table|body)$/.test(container.localName) &&
      !(position === 'fixed' ? containsFixed : containsAbsolute)(styleOf(container))
    ) {
      const block = containingBlock(node, position === 'fixed');
      if (block === undefined) return null;
      if (block || position === 'fixed') container = block;
    }
    // Each element's CSSOM lengths are unzoomed by its own zoom.
    const z = zoomOf(node);
    let x = node.offsetLeft * z;
    let y = node.offsetTop * z;
    // Offsets ignore the scroll containers in between, which move the node unless it is positioned
    // out of them: up the flat tree (a slotted node scrolls with its slot's ancestors), and only
    // when that reaches the container (else they are not in between).
    if (position !== 'absolute' && position !== 'fixed') {
      let [sx, sy] = [0, 0];
      let a = flatParent(node);
      for (; a && a !== container; a = flatParent(a))
        if (a !== scrolling) {
          const k = zoomOf(a);
          sx += a.scrollLeft * k;
          sy += a.scrollTop * k;
        }
      if (a || !container) {
        x -= sx;
        y -= sy;
      }
    }
    if (!isHtmlElement(container)) {
      // The viewport, or the document for the root elements.
      if (position === 'fixed') return flatten(new DOMMatrix().translate(x, y).multiply(m));
      if (node === doc.body || node === doc.documentElement) {
        const origin = documentPosition(node);
        return flatten(new DOMMatrix().translate(origin.x - win.scrollX, origin.y - win.scrollY).multiply(m));
      }
      return null;
    }
    const containerStyle = styleOf(container);
    const k = zoomOf(container);
    if (container === doc.body || container === doc.documentElement) {
      // Offsets from a static body are relative to the document, from a positioned one to its
      // border box (Chrome).
      if (containerStyle.position === 'static') {
        const origin = documentPosition(container);
        x -= origin.x;
        y -= origin.y;
      }
      if (container !== scrolling) {
        x -= container.scrollLeft * k;
        y -= container.scrollTop * k;
      }
    } else {
      // Relative to the container's padding edge.
      x += (container.clientLeft - container.scrollLeft) * k;
      y += (container.clientTop - container.scrollTop) * k;
    }
    m = new DOMMatrix().translate(x, y).multiply(m);
    // A perspective is its children's: through elements in between only when they keep 3D
    // (preserve-3d); another one flattens what it holds first (measured).
    const perspective = perspectiveOf(containerStyle, k);
    if (perspective && reachesInThreeD(node, container)) m = perspective.multiply(m);
    if (containerStyle.transformStyle !== 'preserve-3d') m = flatten(m);
    node = container;
    style = containerStyle;
  }
}

/** Whether every element between `node` and its ancestor `container` keeps 3D (preserve-3d). */
function reachesInThreeD(node: Element, container: Element): boolean {
  for (let a = flatParent(node); a && a !== container; a = flatParent(a))
    if (styleOf(a).transformStyle !== 'preserve-3d') return false;
  return true;
}

/** The `<iframe>` or `<frame>` showing a document, if its parent is within reach (same origin). */
function frameElementOf(doc: Document): Element | null {
  try {
    return doc.defaultView?.frameElement ?? null;
  } catch {
    return null;
  }
}

/**
 * Maps the viewport of the document in a frame owner to the owner's viewport: to its content
 * box, where the browser draws the document (already scrolled within it), transformed like the
 * owner, and scaled by the owner's zoom, which the document takes on as its own scale (its
 * `devicePixelRatio`).
 */
function frameContentToViewport(owner: Element): DOMMatrix {
  const style = styleOf(owner);
  const z = zoomOf(owner);
  const px = (name: string) => (parseFloat(style.getPropertyValue(name)) || 0) * z;
  // Under zoom, computed border widths, unlike clientLeft, are not rounded to unzoomed pixels.
  const left = z === 1 ? owner.clientLeft : px('border-left-width');
  const top = z === 1 ? owner.clientTop : px('border-top-width');
  const rect = owner.getBoundingClientRect();
  const placed =
    (hasTransformedAncestor(owner) && localToViewport(owner)) || new DOMMatrix().translate(rect.left, rect.top);
  return placed.translate(left + px('padding-left'), top + px('padding-top')).scale(z, z);
}

/**
 * The scale of a frame's document in the top viewport: the product of the zooms of the frame
 * owners holding it (1 for the top document).
 */
export function frameScale(doc: Document): number {
  let k = 1;
  for (let owner = frameElementOf(doc); owner; owner = frameElementOf(owner.ownerDocument)) k *= zoomOf(owner);
  return k;
}

/**
 * Maps the viewport of a frame's document to the top one, through each `<iframe>` holding it.
 * Null for the top document.
 */
export function frameToTop(doc: Document): DOMMatrix | null {
  let m: DOMMatrix | null = null;
  for (let owner = frameElementOf(doc); owner; owner = frameElementOf(owner.ownerDocument)) {
    const step = frameContentToViewport(owner);
    m = m ? step.multiply(m) : step;
  }
  return m;
}

/**
 * Maps the viewport of the document a frame owner shows to the top viewport, through the owner and
 * the iframes holding it: for a document out of reach, e.g. a merged sandboxed frame's.
 */
export function ownerContentToTop(owner: Element): DOMMatrix {
  const step = frameContentToViewport(owner);
  const m = frameToTop(owner.ownerDocument);
  return m ? m.multiply(step) : step;
}

/** A quad (or any list of x, y pairs) mapped through `m`. */
export function mapPoints(m: DOMMatrixReadOnly, q: Quad): Quad {
  const out: Quad = [];
  for (let i = 0; i + 1 < q.length; i += 2) {
    const p = m.transformPoint(new DOMPoint(q[i], q[i + 1]));
    out.push(p.x / p.w, p.y / p.w);
  }
  return out;
}

/** The point (x, y) mapped through the inverse of `m`. */
function unmapPoint(m: DOMMatrix, x: number, y: number): { x: number; y: number } {
  const [px = NaN, py = NaN] = mapPoints(m.inverse(), [x, y]);
  return { x: px, y: py };
}

/** A point of the top viewport in the viewport of a frame's document. */
export function pointInFrame(doc: Document, x: number, y: number): { x: number; y: number } {
  const m = frameToTop(doc);
  return m ? unmapPoint(m, x, y) : { x, y };
}

/**
 * A point of a frame owner's viewport in the viewport of the document it shows: for a cross-origin
 * iframe, whose document is out of reach, the point its own page sees.
 */
export function pointInOwnerContent(owner: Element, x: number, y: number): { x: number; y: number } {
  return unmapPoint(frameContentToViewport(owner), x, y);
}

/** The document a frame owner (`<iframe>`, `<object>`, …) shows, when within reach (same origin). */
export function frameDocumentOf(el: Element): Document | null {
  return isFrameOwner(el) ? contentDocumentOf(el) : null;
}

/**
 * The topmost elements at a point of `doc`'s viewport that `accept` takes, looking into the
 * documents of same-origin iframes like Chrome's hit testing: the element in `doc`, then, if it is
 * an iframe, the element there in its document at the point mapped into its viewport, and so on.
 * The path ends at an iframe where its document has nothing (its border and padding), and is
 * empty where `doc` has nothing (outside its viewport). Each point is in its element's viewport.
 * With `intoShadows`, each element is the one hit in the shadow trees of the hosts hit, closed
 * ones the probe saw included, as Chrome's input targets it.
 */
export function hitPath(
  doc: Document,
  x: number,
  y: number,
  accept: (el: Element) => boolean = () => true,
  intoShadows = false
): { el: Element; x: number; y: number }[] {
  const path: { el: Element; x: number; y: number }[] = [];
  for (let d: Document | null = doc, p = { x, y }; d;) {
    let el = d.elementsFromPoint(p.x, p.y).find(accept);
    if (!el) break;
    for (let root = intoShadows ? frames.shadowRootOf(el) : null; root; root = frames.shadowRootOf(el)) {
      const shadow = root;
      const inner = shadow.elementsFromPoint(p.x, p.y).find(e => accept(e) && shadow.contains(e));
      if (!inner) break;
      el = inner;
    }
    path.push({ el, ...p });
    d = frameDocumentOf(el);
    if (d) p = unmapPoint(frameContentToViewport(el), p.x, p.y);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) break;
  }
  return path;
}

/** The innermost element of {@link hitPath}: the node Chrome finds at a point. */
export function hitTest(
  doc: Document,
  x: number,
  y: number,
  accept?: (el: Element) => boolean
): { el: Element; x: number; y: number } | null {
  const path = hitPath(doc, x, y, accept);
  return path[path.length - 1] ?? null;
}

/** The document holding the iframe that shows a same-origin frame's document; null for the top one. */
export function parentFrameDocument(doc: Document): Document | null {
  return frameElementOf(doc)?.ownerDocument ?? null;
}

/**
 * How far to scroll along one axis to expose `lo`…`hi` in the visible `vlo`…`vhi`, like Blink's
 * "center if needed": not at all when it is visible (or covers the visible part), to the nearest
 * edge when partly visible, to the center when hidden.
 */
function exposeDelta(lo: number, hi: number, vlo: number, vhi: number): number {
  if ((lo >= vlo && hi <= vhi) || (lo <= vlo && hi >= vhi)) return 0;
  if (hi <= vlo || lo >= vhi) return (lo + hi) / 2 - (vlo + vhi) / 2;
  return lo < vlo ? lo - vlo : hi - vhi;
}

/** Scrolls `scroller` by the amount exposing `rect` in `visible`; returns the box where `rect` is then. */
function expose(scroller: Element | Window, rect: Box, visible: Box): Box {
  const dx = exposeDelta(rect.left, rect.right, visible.left, visible.right);
  const dy = exposeDelta(rect.top, rect.bottom, visible.top, visible.bottom);
  if (!dx && !dy) return rect;
  const position = () =>
    'scrollX' in scroller ? [scroller.scrollX, scroller.scrollY] : [scroller.scrollLeft, scroller.scrollTop];
  const [x0 = 0, y0 = 0] = position();
  scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  const [x1 = 0, y1 = 0] = position();
  return {
    left: rect.left - x1 + x0,
    top: rect.top - y1 + y0,
    right: rect.right - x1 + x0,
    bottom: rect.bottom - y1 + y0,
  };
}

/**
 * The parent of a node in the flat tree: a slotted node's slot, a shadow root's host. The slot of
 * a node slotted into a closed shadow tree is found through the roots the probe keeps.
 */
export function flatParent(el: Element | Text): Element | null {
  const root = el.getRootNode();
  return el.assignedSlot ?? closedSlotOf(el) ?? el.parentElement ?? (isShadowRoot(root) ? root.host : null);
}

function closedSlotOf(node: Element | Text): HTMLSlotElement | null {
  const host = node.parentElement;
  const shadow = host && !host.shadowRoot ? frames.shadowRootOf(host) : null;
  if (!shadow) return null;
  for (const slot of shadow.querySelectorAll('slot')) if (slot.assignedNodes().includes(node)) return slot;
  return null;
}

/**
 * Scrolls an element into view like Chrome's DOM.scrollIntoViewIfNeeded: each scroll container
 * holding it (up the flat tree, out of shadow trees), the viewport of its document and then those
 * of the documents of the iframes holding that one, from the inside out, each by itself "center
 * if needed" ({@link exposeDelta}). `part` is the area to expose, relative to the element's border
 * box; the whole of it by default. Returns the area as it is then in the viewport of the last
 * document reached, and that document: beyond it, a cross-origin parent's to scroll on.
 */
export function scrollIntoViewIfNeeded(
  el: Element,
  part?: { x: number; y: number; width: number; height: number }
): { rect: Box; doc: Document } {
  const r = el.getBoundingClientRect();
  const rect: Box = part
    ? {
        left: r.left + part.x,
        top: r.top + part.y,
        right: r.left + part.x + part.width,
        bottom: r.top + part.y + part.height,
      }
    : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  return exposeFrom(el.ownerDocument, flatParent(el), rect);
}

/**
 * Scrolls on outward from a frame owner the area `rect` of its frame's viewport, which that frame
 * (a cross-origin iframe's agent) exposed in its own document already; as {@link scrollIntoViewIfNeeded}.
 */
export function scrollFrameAreaIntoView(owner: Element, rect: Box): { rect: Box; doc: Document } {
  const mapped = boundsOf(mapPoints(frameContentToViewport(owner), rectQuad(rect)));
  return exposeFrom(owner.ownerDocument, flatParent(owner), mapped);
}

function exposeFrom(doc: Document, from: Element | null, rect: Box): { rect: Box; doc: Document } {
  for (;;) {
    for (let a = from; a && a !== doc.documentElement && a !== doc.body; a = flatParent(a)) {
      const style = styleOf(a);
      const clips = (v: string) => v !== 'visible' && v !== 'clip';
      if (!clips(style.overflowX) && !clips(style.overflowY)) continue;
      const box = a.getBoundingClientRect();
      const left = box.left + a.clientLeft;
      const top = box.top + a.clientTop;
      rect = expose(a, rect, { left, top, right: left + a.clientWidth, bottom: top + a.clientHeight });
    }
    const root = doc.documentElement;
    const win = doc.defaultView;
    if (win) rect = expose(win, rect, { left: 0, top: 0, right: root.clientWidth, bottom: root.clientHeight });
    const owner = frameElementOf(doc);
    if (!owner) return { rect, doc };
    rect = boundsOf(mapPoints(frameContentToViewport(owner), rectQuad(rect)));
    doc = owner.ownerDocument;
    from = flatParent(owner);
  }
}

/** The nearest HTML ancestor of an SVG element, which the SVG layout is placed in. */
function htmlAncestor(el: Element): HTMLElement | null {
  let a: Element | null = el.parentElement;
  while (a && !isHtmlElement(a)) a = a.parentElement;
  return a;
}

/**
 * Maps an SVG element's user space to the viewport. getScreenCTM is only the affine part of that
 * (Blink drops the perspective): composed with the exact mapping of the nearest HTML ancestor,
 * from which the SVG part is solved.
 */
function svgToViewport(
  el: SVGGraphicsElement,
  ancestors = new Map<Element, DOMMatrix | null>()
): { m: DOMMatrix; svg: DOMMatrix } | null {
  const ctm = el.getScreenCTM();
  if (!ctm) return null;
  const screen = DOMMatrix.fromMatrix(ctm);
  const ancestor = htmlAncestor(el);
  // The mapping of the ancestor, shared by the elements of a subtree.
  let a: DOMMatrix | null = null;
  if (ancestor) {
    const known = ancestors.get(ancestor);
    a = known !== undefined ? known : hasTransformedAncestor(ancestor) ? localToViewport(ancestor) : null;
    ancestors.set(ancestor, a);
  }
  const det = a ? a.m11 * a.m22 - a.m21 * a.m12 : 0;
  if (!a || Math.abs(det) < 1e-9) return { m: screen, svg: screen };
  // [x; y] = K [u; v], K = [m11 m21; m12 m22].
  const solve = (x: number, y: number) => [(a.m22 * x - a.m21 * y) / det, (a.m11 * y - a.m12 * x) / det];
  const [na = 0, nb = 0] = solve(screen.a, screen.b);
  const [nc = 0, nd = 0] = solve(screen.c, screen.d);
  const [ne = 0, nf = 0] = solve(screen.e - a.m41, screen.f - a.m42);
  const svg = new DOMMatrix([na, nb, nc, nd, ne, nf]);
  return { m: a.multiply(svg), svg };
}

/**
 * How far the stroke reaches out of the geometry, approximated like Chrome: half the stroke width,
 * times √2 for square caps, or the miter limit for miter joins of paths and polylines.
 */
function strokeOutset(el: SVGGraphicsElement): number {
  if (!isSvgGeometry(el)) return 0;
  const style = styleOf(el);
  const width = parseFloat(style.strokeWidth) || 0;
  if (style.stroke === 'none' || width <= 0) return 0;
  if (isSvg(el, 'rect') || isSvg(el, 'circle') || isSvg(el, 'ellipse')) return width / 2;
  let factor = style.strokeLinecap === 'square' ? Math.SQRT2 : 1;
  if (!isSvg(el, 'line') && style.strokeLinejoin === 'miter')
    factor = Math.max(factor, parseFloat(style.strokeMiterlimit) || 4);
  return (width / 2) * factor;
}

const isContainer = (el: Element) => isSvg(el, 'g') || isSvg(el, 'svg') || isSvg(el, 'a') || isSvg(el, 'switch');

/** The bounds of the quad. */
function boundsOf(q: Quad): Box {
  const xs = q.filter((_, i) => i % 2 === 0);
  const ys = q.filter((_, i) => i % 2 === 1);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

/** An SVG element's stroke bounding box in its user space: a container's covers its children's. */
function strokeBox(el: SVGGraphicsElement, svg: DOMMatrix, ancestors = new Map<Element, DOMMatrix | null>()): Box {
  if (isContainer(el)) {
    let union: Box | null = null;
    const inverse = svg.inverse();
    // A degenerate container (scale(0)) has no inverse: its children add nothing.
    const children = Number.isFinite(inverse.m11) ? Array.from(el.children) : [];
    for (const child of children) {
      if (!isSvgGraphics(child) || styleOf(child).display === 'none') continue;
      const mapping = svgToViewport(child, ancestors);
      // Like Chrome, a child under a non-invertible transform (scale(0)) adds nothing.
      if (!mapping || !Number.isFinite(mapping.svg.inverse().m11)) continue;
      const box = boundsOf(mapQuad(inverse.multiply(mapping.svg), strokeBox(child, mapping.svg, ancestors)));
      union = union
        ? {
            left: Math.min(union.left, box.left),
            top: Math.min(union.top, box.top),
            right: Math.max(union.right, box.right),
            bottom: Math.max(union.bottom, box.bottom),
          }
        : box;
    }
    if (union) return union;
  }
  const b = el.getBBox();
  const grow = strokeOutset(el);
  return { left: b.x - grow, top: b.y - grow, right: b.x + b.width + grow, bottom: b.y + b.height + grow };
}

/**
 * The box Chrome gives an element inside an <svg>: its stroke bounding box mapped to the viewport,
 * the integer bounds of that as the size (for text, the bounding box's right and bottom edges in
 * user space, rounded).
 */
export function svgLayout(el: Element): { quad: Quad; width: number; height: number } | null {
  if (!isSvgGraphics(el) || (isSvg(el, 'svg') && !el.ownerSVGElement)) return null;
  const ancestors = new Map<Element, DOMMatrix | null>();
  const mapping = svgToViewport(el, ancestors);
  if (!mapping) return null;
  const q = mapQuad(mapping.m, strokeBox(el, mapping.svg, ancestors));
  if (isSvg(el, 'text')) {
    const b = el.getBBox();
    return { quad: q, width: Math.round(b.x + b.width), height: Math.round(b.y + b.height) };
  }
  const b = boundsOf(q);
  return {
    quad: q,
    width: Math.ceil(b.right) - Math.floor(b.left),
    height: Math.ceil(b.bottom) - Math.floor(b.top),
  };
}

/** The viewBox transform of an <svg> whose content box is `width` × `height`. */
function viewBoxTransform(svg: SVGSVGElement, width: number, height: number): DOMMatrix {
  const vb = svg.viewBox.baseVal;
  if (!svg.hasAttribute('viewBox') || !vb || vb.width <= 0 || vb.height <= 0) return new DOMMatrix();
  const par = svg.preserveAspectRatio.baseVal;
  let sx = width / vb.width;
  let sy = height / vb.height;
  let tx = 0;
  let ty = 0;
  if (par.align !== SVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_NONE) {
    const scale =
      par.meetOrSlice === SVGPreserveAspectRatio.SVG_MEETORSLICE_SLICE ? Math.max(sx, sy) : Math.min(sx, sy);
    sx = sy = scale;
    // xMinYMin is 2, xMidYMin 3, …, xMaxYMax 10.
    const align = Math.max(par.align - 2, 0);
    tx = ((align % 3) / 2) * (width - vb.width * scale);
    ty = (Math.floor(align / 3) / 2) * (height - vb.height * scale);
  }
  return new DOMMatrix().translate(tx, ty).scale(sx, sy).translate(-vb.x, -vb.y);
}

/**
 * The border box mapping and size of an outermost <svg>, from its user space mapping; in the
 * viewport's pixels its layout uses (its CSSOM lengths times {@link zoomOf}).
 */
export function svgRootLayout(el: Element): { m: DOMMatrix; width: number; height: number } | null {
  if (!isSvg(el, 'svg') || el.ownerSVGElement) return null;
  const mapping = svgToViewport(el);
  if (!mapping) return null;
  const style = styleOf(el);
  const px = (name: string) => parseFloat(style.getPropertyValue(name)) || 0;
  const left = px('border-left-width') + px('padding-left');
  const top = px('border-top-width') + px('padding-top');
  const contentWidth = el.clientWidth - px('padding-left') - px('padding-right');
  const contentHeight = el.clientHeight - px('padding-top') - px('padding-bottom');
  // The box is in the pixels the layout uses: the CSSOM lengths above times the zoom.
  const z = zoomOf(el);
  const m = mapping.m
    .multiply(viewBoxTransform(el, contentWidth, contentHeight).inverse())
    .scale(1 / z, 1 / z)
    .translate(-left * z, -top * z);
  return {
    m,
    width: (el.clientWidth + px('border-left-width') + px('border-right-width')) * z,
    height: (el.clientHeight + px('border-top-width') + px('border-bottom-width')) * z,
  };
}

/**
 * An inline element's line boxes (or other boxes laid out in it, such as a text node's: `rects`)
 * relative to its border box (the union of them), measured with
 * the transforms of it and its ancestors switched off for the moment (2D transforms that do not
 * move anything, so that containing blocks stay), by animations that are gone before anything is
 * drawn and change no attribute. Null when the page's own !important transform wins over the
 * animation, and when a scrolled ancestor (or the document) may owe its scroll position to the
 * transformed boxes, as the smaller overflow could clamp it and fire a scroll event.
 */
export function untransformedBoxes(
  el: Element,
  rects: () => ArrayLike<DOMRect> = () => el.getClientRects()
): Box[] | null {
  const off = { transform: 'translate(0px)', translate: 'none', rotate: 'none', scale: 'none' };
  const animated: Element[] = [];
  for (let a: Element | null = el; a; a = flatParent(a)) {
    // Switching the transforms off can shrink a scroller's scrollable overflow and clamp its
    // position, which queues a scroll event the page would see even if the position is put back.
    if ((a.scrollLeft || a.scrollTop) && !fillsScrollEnd(a, [el, ...animated])) return null;
    if (isTransformed(styleOf(a))) animated.push(a);
  }
  const animate = (a: Element, keyframe: Keyframe) => {
    const animation = a.animate([keyframe, keyframe], { duration: 1, fill: 'both' });
    animation.pause();
    return animation;
  };
  const animations = animated.map(a => animate(a, off));
  // What each transform is set to: the identity, or what undoes the page's !important translate,
  // rotate or scale, which win over an animation (about the same origin, so they cancel out).
  const expected = animated.map(() => new DOMMatrix());
  let unmeasurable = false;
  try {
    animated.forEach((a, i) => {
      const style = styleOf(a);
      if (!['translate', 'rotate', 'scale'].some(p => !['', 'none'].includes(style.getPropertyValue(p)))) return;
      // A percentage is of a box only an HTML element's offsets give here: give up.
      if (!isHtmlElement(a) && style.getPropertyValue('translate').includes('%')) {
        unmeasurable = true;
        return;
      }
      const undo = individualTransforms(a, style).inverse();
      animations[i]?.cancel();
      animations[i] = animate(a, { ...off, transform: undo.toString() });
      expected[i] = undo;
    });
    if (unmeasurable) return null;
    const near = (m: DOMMatrix, n: DOMMatrix) => {
      const [x, y] = [m.toFloat64Array(), n.toFloat64Array()];
      return x.every((v, i) => Math.abs(v - (y[i] ?? NaN)) < 1e-3);
    };
    // The page's own !important transform wins: nothing to undo it with.
    if (animated.some((a, i) => !near(new DOMMatrix(styleOf(a).transform), expected[i] ?? new DOMMatrix())))
      return null;
    const origin = el.getBoundingClientRect();
    return Array.from(rects(), r => ({
      left: r.left - origin.left,
      top: r.top - origin.top,
      right: r.right - origin.left,
      bottom: r.bottom - origin.top,
    }));
  } finally {
    for (const animation of animations) animation.cancel();
  }
}

function union(a: DOMRect, b: DOMRect): DOMRect {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  return new DOMRect(left, top, Math.max(a.right, b.right) - left, Math.max(a.bottom, b.bottom) - top);
}

/**
 * Whether switching the transforms of the descendants `moved` of the scroller `a` (and with
 * them the measured element) off cannot clamp its scroll position: in each direction it is
 * scrolled to (negative positions scroll to the left or top), every one of them ends short of the end
 * of its visible area or of the end of its scrollable overflow, which other content then holds.
 * Their contents count with them (overflow that is not part of a box, such as shadows, does not).
 */
function fillsScrollEnd(a: Element, moved: Element[]): boolean {
  const viewport = a === a.ownerDocument.scrollingElement;
  const box = viewport ? new DOMRect(0, 0, 0, 0) : a.getBoundingClientRect();
  const left = box.left + (viewport ? 0 : a.clientLeft);
  const top = box.top + (viewport ? 0 : a.clientTop);
  const right = left + a.clientWidth;
  const bottom = top + a.clientHeight;
  // Chrome rounds the overflow of transformed boxes outwards, by up to 2px here and there.
  const slack = 3;
  return moved.every(t => {
    const own = t.getBoundingClientRect();
    const range = t.ownerDocument.createRange();
    range.selectNodeContents(t);
    const inner = range.getBoundingClientRect();
    const r = inner.width || inner.height ? union(own, inner) : own;
    const x =
      a.scrollLeft > 0
        ? r.right < right - slack || r.right - left + a.scrollLeft < a.scrollWidth - slack
        : a.scrollLeft >= 0 || r.left > left + slack;
    const y =
      a.scrollTop > 0
        ? r.bottom < bottom - slack || r.bottom - top + a.scrollTop < a.scrollHeight - slack
        : a.scrollTop >= 0 || r.top > top + slack;
    return x && y;
  });
}

/**
 * The local boxes of fragments (an inline element's line boxes) under the affine `m`, from their
 * client rectangles, which are the bounds of the mapped boxes. Null when `m` is not affine or the
 * bounds do not determine the boxes (45° rotations).
 */
export function unmapRects(m: DOMMatrix, rects: DOMRect[]): Box[] | null {
  if (m.m14 !== 0 || m.m24 !== 0 || m.m44 !== 1) return null;
  const a = Math.abs(m.a);
  const b = Math.abs(m.b);
  const c = Math.abs(m.c);
  const d = Math.abs(m.d);
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-3) return null;
  const inverse = m.inverse();
  return rects.map(r => {
    const w = (d * r.width - c * r.height) / det;
    const h = (a * r.height - b * r.width) / det;
    const center = inverse.transformPoint(new DOMPoint(r.left + r.width / 2, r.top + r.height / 2));
    return { left: center.x - w / 2, top: center.y - h / 2, right: center.x + w / 2, bottom: center.y + h / 2 };
  });
}

const replaced = new Set(['img', 'video', 'canvas', 'iframe', 'embed', 'object', 'input', 'textarea', 'select']);

/** Whether the element lays out as line boxes: an inline, non-replaced element. */
export const isInlineBox = (el: Element) =>
  isHtmlElement(el) && styleOf(el).display === 'inline' && !replaced.has(el.localName);

/**
 * Chrome's quads of an inline element's line boxes leave out its padding and border: on both block
 * sides of every line, at the start of the first line and the end of the last.
 */
export function lineContentBoxes(el: Element, boxes: Box[]): Box[] {
  const style = styleOf(el);
  // Computed lengths are unzoomed, the boxes in the pixels the layout uses.
  const z = zoomOf(el);
  const px = (name: string) => (parseFloat(style.getPropertyValue(name)) || 0) * z;
  const edge = (side: string) => px(`padding-${side}`) + px(`border-${side}-width`);
  const vertical = style.writingMode !== 'horizontal-tb';
  // Lines run top to bottom in vertical modes, bottom to top in sideways-lr; rtl reverses that.
  const reversed = (style.direction === 'rtl') !== (style.writingMode === 'sideways-lr');
  const [before, after] = vertical ? ['left', 'right'] : ['top', 'bottom'];
  const [low, high] = vertical ? ['top', 'bottom'] : ['left', 'right'];
  const start = reversed ? high : low;
  const end = reversed ? low : high;
  return boxes.map((box, i) => {
    const out = { ...box };
    const inset = (side: string, by: number) => {
      if (side === 'left' || side === 'top') out[side] += by;
      else if (side === 'right' || side === 'bottom') out[side] -= by;
    };
    inset(before, edge(before));
    inset(after, edge(after));
    if (i === 0) inset(start, edge(start));
    if (i === boxes.length - 1) inset(end, edge(end));
    return out;
  });
}
