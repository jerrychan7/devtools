// The scroll snap overlay's data, as Blink gives it to Chrome's overlay (`scrollSnapInfo`, drawn by
// inspector_overlay's drawScrollSnapHighlight): BuildSnapContainerInfo in inspector_highlight.cc,
// from the container's snap data as SnapCoordinator computes it (snap_coordinator.cc).
import type { Protocol } from 'devtools-protocol';
import { frameToTop, zoomOf } from '../../../core/frames/geometry';
import { platformOf } from '../../../core/platform';
import { isElement, isHtml, isShadowRoot, realmOf, styleOf } from '../../../core/realm';
import { borderBoxToTop } from '../../dom/dom';
import { rectPath, rgba, type PathCommands } from './common';
import { hasBox } from './container-query';
import { changes, watchTree } from './page-changes';

type Rect = { left: number; top: number; right: number; bottom: number };

/**
 * A computed length of scroll-padding in px, never negative: px, a percentage of `size`, or a math
 * function of them (calc(), min(), max(), clamp(), as computed values serialize them); 0 for auto
 * or what is not understood. Its px are times `zoom`, from the element's unzoomed lengths to those
 * `size` is in.
 */
function length(value: string, size: number, zoom: number): number {
  const tokens = value.match(/[a-z-]+\(|-?(?:\d*\.)?\d+(?:e[+-]?\d+)?(?:px|%)?|[-+*/(),]/gi) ?? [];
  let i = 0;
  const sum = (): number => {
    let v = product();
    while (tokens[i] === '+' || tokens[i] === '-') v += tokens[i++] === '+' ? product() : -product();
    return v;
  };
  const product = (): number => {
    let v = operand();
    while (tokens[i] === '*' || tokens[i] === '/') v = tokens[i++] === '*' ? v * operand() : v / operand();
    return v;
  };
  const operand = (): number => {
    const token = tokens[i++] ?? '';
    if (token === '(' || token.endsWith('(')) {
      const name = token.slice(0, -1).toLowerCase();
      const args = [sum()];
      while (tokens[i] === ',') {
        i++;
        args.push(sum());
      }
      if (tokens[i++] !== ')') return NaN;
      const [first = NaN, middle = NaN, last = NaN] = args;
      if (name === 'min') return Math.min(...args);
      if (name === 'max') return Math.max(...args);
      if (name === 'clamp' && args.length === 3) return Math.max(first, Math.min(middle, last));
      return (name === '' || name === 'calc') && args.length === 1 ? first : NaN;
    }
    const n = parseFloat(token);
    return token.endsWith('%') ? (n * size) / 100 : token.endsWith('px') ? n * zoom : n;
  };
  const v = sum();
  return i === tokens.length && v > 0 ? v : 0;
}

const px = (value: string) => parseFloat(value) || 0;

/** A length in Blink's LayoutUnits, 1/64 px. */
const layoutUnit = (n: number) => Math.round(n * 64) / 64;

/** The containers that `position: fixed` descendants are positioned in, besides the viewport. */
function holdsFixed(s: CSSStyleDeclaration): boolean {
  return (
    s.transform !== 'none' ||
    s.perspective !== 'none' ||
    s.filter !== 'none' ||
    s.backdropFilter !== 'none' ||
    /\b(layout|paint|strict|content)\b/.test(s.contain) ||
    /\b(transform|perspective|filter)\b/.test(s.willChange)
  );
}

/** Whether an element's box clips and scrolls its overflow; the body not when it gives its overflow to the viewport. */
function scrolls(el: Element, s: CSSStyleDeclaration): boolean {
  if (s.display === 'contents' || s.display === 'inline' || s.display === 'none') return false;
  if (s.overflowX === 'visible' || s.overflowX === 'clip') return false;
  const doc = el.ownerDocument;
  return !(el === doc.body && styleOf(doc.documentElement).overflowX === 'visible');
}

/** An element's parent in the flat tree: its slot, a shadow root's host, or its parent element. */
function flatParent(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  const parent = el.parentNode;
  if (isShadowRoot(parent)) return parent.host;
  return isElement(parent) ? parent : null;
}

/** An element's children in the flat tree: its shadow root's, what a slot is given, or its own. */
function flatChildren(el: Element): Element[] {
  if (el.shadowRoot) return Array.from(el.shadowRoot.children);
  if (isHtml(el, 'slot')) {
    const assigned = el.assignedElements();
    if (assigned.length) return assigned;
  }
  return Array.from(el.children);
}

/**
 * The snap container of an element: the nearest scroll container on its containing block chain,
 * the root element standing for the viewport. A scroller its containing block skips (an absolute
 * element's static ancestors) holds no snap area of it.
 */
function snapContainerOf(el: Element): Element {
  const root = el.ownerDocument.documentElement;
  let position = styleOf(el).position;
  for (let p = flatParent(el); p && p !== root; p = flatParent(p)) {
    const s = styleOf(p);
    if (s.display === 'contents') continue;
    const contains =
      position === 'fixed' ? holdsFixed(s) : position === 'absolute' ? s.position !== 'static' || holdsFixed(s) : true;
    if (!contains) continue;
    if (scrolls(p, s)) return p;
    position = s.position;
  }
  return root;
}

/** The elements whose snap container is `container`, from its rendered descendants in the flat tree. */
function snapAreasOf(container: Element): Element[] {
  const areas: Element[] = [];
  const root = container.getRootNode();
  if (root.nodeType === 9 || root.nodeType === 11) watchTree(root as Document | ShadowRoot);
  const visit = (el: Element) => {
    if (el.shadowRoot) watchTree(el.shadowRoot);
    for (const child of flatChildren(el)) {
      const s = styleOf(child);
      if (s.display === 'none') continue;
      if (s.scrollSnapAlign && s.scrollSnapAlign !== 'none' && hasBox(child) && snapContainerOf(child) === container)
        areas.push(child);
      visit(child);
    }
  };
  visit(container);
  return areas;
}

/** How long a container's list of snap areas is kept when the page is not seen to change, in ms. */
const KEEP_FOR = 1000;

/**
 * Each container's snap areas, when they were found and how long that took, and {@link changes}
 * then.
 */
const found = new WeakMap<Element, { at: number; took: number; changes: number; areas: Element[] }>();

/**
 * The longest search for a container's snap areas, in ms, that is made again on a change of the
 * page: a longer one, made in one go, is made only every {@link KEEP_FOR} ms, not to hold the page
 * up on each change.
 */
const FOLLOW_UP_TO = 8;

/**
 * The snap areas of a container. Finding them takes every descendant's computed style, too slow to
 * do on each frame for a large container, so they are found again once the page changed
 * ({@link changes}: on the next frame, as in Chrome), but no sooner than four times as long as the
 * last search took after it (a container on a page that changes on each frame takes a fifth of the
 * time at most), and only if that search took {@link FOLLOW_UP_TO} ms at most; and at least every
 * {@link KEEP_FOR} ms, for what no event tells. Their boxes are taken on each frame.
 */
function areasOf(container: Element): Element[] {
  const now = performance.now();
  const kept = found.get(container);
  const changed = changes();
  const stale = kept && changed !== kept.changes && kept.took <= FOLLOW_UP_TO && now - kept.at >= kept.took * 4;
  if (kept && !stale && now - kept.at < KEEP_FOR) return kept.areas.filter(a => a.isConnected && hasBox(a));
  const areas = snapAreasOf(container);
  const took = performance.now() - now;
  found.set(container, { at: now + took, took, changes: changed, areas });
  return areas;
}

/** Whether start and end are flipped along x and y in a writing mode and direction. */
function flips(s: CSSStyleDeclaration): { x: boolean; y: boolean } {
  const rtl = s.direction === 'rtl';
  switch (s.writingMode) {
    case 'vertical-rl':
    case 'sideways-rl':
      return { x: true, y: rtl };
    case 'vertical-lr':
      return { x: false, y: rtl };
    case 'sideways-lr':
      return { x: false, y: !rtl };
    default:
      return { x: rtl, y: false };
  }
}

const horizontal = (s: CSSStyleDeclaration) => !s.writingMode || s.writingMode.startsWith('horizontal');

type Align = 'none' | 'start' | 'end' | 'center';
const flip = (a: Align): Align => (a === 'start' ? 'end' : a === 'end' ? 'start' : a);

/**
 * An area's alignment along x (`inline`) and y (`block`), as GetPhysicalAlignment resolves it:
 * against the container's writing mode, or the area's own along an axis where it is larger than
 * the container's border box.
 */
function physicalAlign(area: CSSStyleDeclaration, container: CSSStyleDeclaration, bigger: { x: boolean; y: boolean }) {
  const [block = 'none', inline = block] = area.scrollSnapAlign.split(/\s+/) as Align[];
  const c = flips(container);
  const a = flips(area);
  const fx = bigger.x ? a.x : c.x;
  const fy = bigger.y ? a.y : c.y;
  const [x, y] = horizontal(container) ? [inline, block] : [block, inline];
  return { x: fx ? flip(x) : x, y: fy ? flip(y) : y };
}

/** The physical axes a container snaps along. */
function snapAxes(s: CSSStyleDeclaration): { x: boolean; y: boolean } | null {
  const axis = s.scrollSnapType.split(/\s+/)[0];
  if (!axis || axis === 'none') return null;
  // Only block and inline depend on the writing mode (GetPhysicalSnapType).
  const h = horizontal(s);
  const physical = axis === 'block' ? (h ? 'y' : 'x') : axis === 'inline' ? (h ? 'x' : 'y') : axis;
  return { x: physical !== 'y', y: physical !== 'x' };
}

/**
 * Whether a color is Blink's transparent, rgba(0, 0, 0, 0), its alpha taken in 8 bits as the
 * protocol's colors are (measured in Chrome 159: a transparent blue is kept).
 */
export const isTransparent = (c: Protocol.DOM.RGBA) => !c.r && !c.g && !c.b && Math.trunc((c.a ?? 1) * 255) === 0;

/**
 * Whether a scrollbar is shown along an axis: always for `scroll`, for `auto` (`visible` on the
 * root, where the viewport scrolls) when the content overflows. The root's own overflow is read
 * even where the body's is the viewport's (`visible` on the root): the widths taken are those of
 * the client box, with no scrollbar where the viewport shows none (`hidden` given by the body,
 * measured in Chrome 159).
 */
const showsScrollbar = (overflow: string, overflows: boolean) =>
  overflow === 'scroll' || ((overflow === 'auto' || overflow === 'visible') && overflows);

/**
 * The thickness of the scrollbars and gutters along a side, in the container's lengths unzoomed by
 * `zoom`: whole pixels of the viewport (a classic scrollbar is 15 at any zoom, a styled one its
 * width times the zoom; measured in Chrome 159), which the client box's size, rounded after the
 * zoom is taken out (Element::clientWidth), only narrows down to the whole numbers within half a
 * pixel of it times the zoom. A fractional size with no scrollbar thus takes none. Where the zoom
 * leaves two, the one nearest a multiple of `hint` is taken.
 */
function thickness(padding: number, client: number, zoom: number, hint: number): number {
  const d = padding - client;
  const lo = Math.max(0, Math.ceil((d - 0.5) * zoom - 1e-3));
  const hi = Math.floor((d + 0.5) * zoom + 1e-3);
  if (hi < lo) return Math.max(0, Math.round(d * zoom)) / zoom;
  if (hi === lo) return lo / zoom;
  const near = hint > 0 ? Math.round((d * zoom) / hint) * hint : d * zoom;
  return Math.min(hi, Math.max(lo, Math.round(near))) / zoom;
}

/** A `::-webkit-scrollbar` width or height in px, NaN for auto (no styled scrollbar). */
const styledScrollbar = (el: Element, side: 'width' | 'height') => parseFloat(styleOf(el, '::-webkit-scrollbar')[side]);

/**
 * The room the scrollbars and their gutters take across and down, in the container's local
 * lengths (the viewport's pixels for the root): see {@link thickness}. Its hint along each side: a
 * styled scrollbar's thickness, unless scrollbar-width or scrollbar-color, which Chrome prefers,
 * are set; else a classic scrollbar's: a thin one's (11 on macOS, 10 on Linux), the viewport's
 * where it shows an unstyled one, or 15 (Chrome 159's, at any zoom).
 */
function scrollbarSpace(el: Element, padding: Rect, isRoot: boolean) {
  const zoom = isRoot ? 1 : zoomOf(el);
  const s = styleOf(el);
  const standard = s.scrollbarWidth !== 'auto' || s.scrollbarColor !== 'auto';
  const root = el.ownerDocument.documentElement;
  const viewport = realmOf(el).innerWidth - root.clientWidth;
  const classic =
    s.scrollbarWidth === 'thin'
      ? platformOf(realmOf(el)) === 'linux'
        ? 10
        : 11
      : viewport > 0 && zoomOf(root) === 1 && isNaN(styledScrollbar(root, 'width'))
        ? viewport
        : 15;
  const hint = (side: 'width' | 'height') => {
    const styled = standard ? NaN : styledScrollbar(el, side);
    return isNaN(styled) ? classic : styled * zoomOf(el);
  };
  return {
    across: thickness(padding.right - padding.left, el.clientWidth, zoom, hint('width')),
    down: thickness(padding.bottom - padding.top, el.clientHeight, zoom, hint('height')),
  };
}

/** Of the gutters across a side `space` wide, the one at its start: none, half (both edges) or all. */
const startGutter = (space: number, past: number) =>
  [0, space / 2, space].reduce((a, b) => (Math.abs(b - past) < Math.abs(a - past) ? b : a));

/**
 * Blink's PhysicalPaddingBoxRect: the padding box inside the scrollbars and the gutters kept for
 * them, as the client box is, its edges where the padding box's are (in fractions of a pixel,
 * which the client box rounds). The gutter on the left (or top) is where the client box starts
 * past the border.
 */
function insideScrollbars(el: Element, s: CSSStyleDeclaration, padding: Rect, isRoot: boolean): Rect {
  const { across, down } = scrollbarSpace(el, padding, isRoot);
  const onLeft = isRoot ? viewportScrollbarOnLeft(el) : null;
  const left = onLeft === null ? startGutter(across, el.clientLeft - px(s.borderLeftWidth)) : onLeft ? across : 0;
  const top = startGutter(down, el.clientTop - px(s.borderTopWidth));
  return {
    left: padding.left + left,
    top: padding.top + top,
    right: padding.right - (across - left),
    bottom: padding.bottom - (down - top),
  };
}

/**
 * Whether the viewport's vertical scrollbar is on the left, as LayoutView puts it: in a frame whose
 * body is right to left in horizontal writing, never in the top page (Blink's
 * placeRTLScrollbarsOnLeftSideInMainFrame is off; measured in Chrome 159). The root element's
 * clientLeft stays 0 either way.
 */
function viewportScrollbarOnLeft(root: Element): boolean {
  const win = realmOf(root);
  const body = root.ownerDocument.body;
  if (win.parent === win || !body) return false;
  const s = styleOf(body);
  return s.display !== 'none' && s.direction === 'rtl' && horizontal(s);
}

/**
 * The padding box less the scrollbars there are, as Blink's OverflowClipRect takes it (its
 * ExcludeScrollbars with kExcludeScrollbarGutter): the space `scrollbar-gutter` keeps with no
 * scrollbar in it stays in, while the client box leaves it out (measured in Chrome 159). The root's
 * padding box is the viewport, its scrollbar where {@link viewportScrollbarOnLeft} says.
 */
function scrollport(el: Element, s: CSSStyleDeclaration, padding: Rect, isRoot: boolean): Rect {
  const { across, down } = scrollbarSpace(el, padding, isRoot);
  const bothEdges = /both-edges/.test(s.scrollbarGutter);
  // scrollbar-gutter is about the scrollbar across the inline axis: the vertical one in horizontal writing.
  const h = horizontal(s);
  const vertical = showsScrollbar(s.overflowY, el.scrollHeight > el.clientHeight)
    ? bothEdges && h
      ? across / 2
      : across
    : 0;
  const bottom = showsScrollbar(s.overflowX, el.scrollWidth > el.clientWidth) ? (bothEdges && !h ? down / 2 : down) : 0;
  // On the left where the client box starts past the left border, or right to left with gutters on both.
  const onLeft = isRoot
    ? viewportScrollbarOnLeft(el)
    : bothEdges
      ? s.direction === 'rtl'
      : el.clientLeft > padding.left + 0.5;
  return {
    left: padding.left + (onLeft ? vertical : 0),
    top: padding.top,
    right: padding.right - (onLeft ? 0 : vertical),
    bottom: padding.bottom - bottom,
  };
}

/**
 * A line style as Blink writes it into the data: none when not given or transparent
 * (AppendLineStyleConfig), solid by default. Chrome's drawing code stops where one it reads is none.
 */
function lineStyle(style: Protocol.Overlay.LineStyle | undefined) {
  if (!style?.color || isTransparent(style.color)) return undefined;
  return { color: rgba(style.color), pattern: style.pattern ?? 'solid' };
}

const TRANSPARENT = { r: 0, g: 0, b: 0, a: 0 };

/** A rectangle of `m`'s local coordinates, as a path. */
const path = (m: DOMMatrixReadOnly, r: Rect): PathCommands => rectPath(m, r.left, r.top, r.right, r.bottom);

/**
 * The container's snapport and padding box, and its snap areas (each with scroll-margin, its
 * border box and its alignment); null for what Blink keeps no snap data for: an element that is no
 * scroll container, that does not snap, or that has no snap area. The root element stands for the
 * viewport.
 */
export function scrollSnapHighlight(el: Element, config: Protocol.Overlay.ScrollSnapContainerHighlightConfig) {
  const doc = el.ownerDocument;
  const isRoot = el === doc.documentElement;
  const style = styleOf(el);
  const axes = snapAxes(style);
  if (!axes) return null;
  if (!isRoot && !(hasBox(el) && scrolls(el, style))) return null;
  const areas = areasOf(el);
  if (!areas.length) return null;
  // The container's local coordinates: its border box's, or the viewport's for the root.
  let m: DOMMatrix;
  let padding: Rect;
  let clip: Rect;
  let scroll: { x: number; y: number };
  if (isRoot) {
    const win = realmOf(el);
    m = frameToTop(doc) ?? new DOMMatrix();
    padding = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
    clip = scrollport(el, style, padding, true);
    scroll = { x: win.scrollX, y: win.scrollY };
  } else {
    const box = borderBoxToTop(el);
    m = box.m;
    padding = {
      left: px(style.borderLeftWidth),
      top: px(style.borderTopWidth),
      right: box.width - px(style.borderRightWidth),
      bottom: box.height - px(style.borderBottomWidth),
    };
    clip = scrollport(el, style, padding, false);
    scroll = { x: el.scrollLeft, y: el.scrollTop };
  }
  // The local lengths are the container's unzoomed by its zoom, or the viewport's pixels for the
  // root: computed lengths, unzoomed by their element's zoom, are scaled from that to these.
  const zoom = isRoot ? 1 : zoomOf(el);
  const paddingZoom = zoomOf(el) / zoom;
  const width = clip.right - clip.left;
  const height = clip.bottom - clip.top;
  const snapport = {
    left: clip.left + length(style.scrollPaddingLeft, width, paddingZoom),
    top: clip.top + length(style.scrollPaddingTop, height, paddingZoom),
    right: clip.right - length(style.scrollPaddingRight, width, paddingZoom),
    bottom: clip.bottom - length(style.scrollPaddingBottom, height, paddingZoom),
  };
  const toLocal = m.inverse();
  const borderBox = isRoot
    ? padding
    : {
        left: 0,
        top: 0,
        right: padding.right + px(style.borderRightWidth),
        bottom: padding.bottom + px(style.borderBottomWidth),
      };
  const snapAreas = areas
    .map(area => {
      const a = styleOf(area);
      const marginZoom = zoomOf(area) / zoom;
      const own = borderBoxToTop(area);
      const toContainer = toLocal.multiply(own.m);
      const corners = (
        [
          [0, 0],
          [own.width, 0],
          [own.width, own.height],
          [0, own.height],
        ] as const
      ).map(([x, y]) => toContainer.transformPoint({ x, y }));
      // In the container's content coordinates (not scrolled), rounded out to LayoutUnits (1/64 px), not
      // to whole pixels, by PhysicalRect::EnclosingRect; the scroll origin, a whole number, keeps any
      // fraction. Rounded to the nearest LayoutUnit here, so that a float error is not one more.
      const xs = corners.map(p => layoutUnit((p.x + scroll.x) * zoom) / zoom);
      const ys = corners.map(p => layoutUnit((p.y + scroll.y) * zoom) / zoom);
      const rect = {
        left: Math.min(...xs) - px(a.scrollMarginLeft) * marginZoom - scroll.x,
        top: Math.min(...ys) - px(a.scrollMarginTop) * marginZoom - scroll.y,
        right: Math.max(...xs) + px(a.scrollMarginRight) * marginZoom - scroll.x,
        bottom: Math.max(...ys) + px(a.scrollMarginBottom) * marginZoom - scroll.y,
      };
      const align = physicalAlign(a, style, {
        x: rect.right - rect.left > borderBox.right - borderBox.left,
        y: rect.bottom - rect.top > borderBox.bottom - borderBox.top,
      });
      return {
        rect,
        data: {
          path: path(m, rect),
          borderBox: rectPath(own.m, 0, 0, own.width, own.height),
          ...(axes.y && { alignBlock: align.y }),
          ...(axes.x && { alignInline: align.x }),
        },
      };
    })
    // By their origin, top to bottom then left to right, as Blink sorts them (and draws them, each
    // clearing the border boxes of those under it).
    .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  const snapportBorder = lineStyle(config.snapportBorder);
  const snapAreaBorder = lineStyle(config.snapAreaBorder);
  return {
    snapport: path(m, snapport),
    // The root's: the viewport less its scrollbars (measured in Chrome 159).
    paddingBox: path(m, insideScrollbars(el, style, padding, isRoot)),
    snapAreas: snapAreas.map(a => a.data),
    ...(snapportBorder && { snapportBorder }),
    ...(snapAreaBorder && { snapAreaBorder }),
    scrollMarginColor: rgba(config.scrollMarginColor ?? TRANSPARENT),
    scrollPaddingColor: rgba(config.scrollPaddingColor ?? TRANSPARENT),
  };
}
