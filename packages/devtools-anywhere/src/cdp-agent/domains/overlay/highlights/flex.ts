// The flex overlay's data, as Blink gives it to Chrome's overlay (`flexInfo`, drawn by
// inspector_overlay's drawLayoutFlexContainerHighlight; `flexItemInfo`, by its
// drawLayoutFlexItemHighlight in a highlight).
import type { Protocol } from 'devtools-protocol';
import type { Box } from '../../../core/frames/geometry';
import { zoomOf } from '../../../core/frames/geometry';
import { styleOf } from '../../../core/realm';
import { borderBoxToTop } from '../../dom/dom';
import { convert, laysOutItems, rectPath, type PathCommands } from './common';
import {
  columnBaseline,
  elementBaseline,
  flexChildren,
  layoutParent,
  pseudoBaseline,
  textItem,
  toFrame,
  type FlexChild,
} from './flex-items';

const px = (value: string) => parseFloat(value) || 0;

/** Whether an element is a flex container to Chrome's overlay: not with `-webkit-box`, nor one Blink lays out otherwise. */
const isFlex = (el: Element, style: CSSStyleDeclaration) => /\bflex$/.test(style.display) && laysOutItems(el, 'flex');

/** Whether a flex container's main axis is horizontal on the screen (before transforms). */
const horizontalFlow = (style: CSSStyleDeclaration) =>
  style.flexDirection.startsWith('row') === style.writingMode.startsWith('horizontal');

/** An element's margin box in its own border-box coordinates. */
function marginBox(style: CSSStyleDeclaration, width: number, height: number): Box {
  return {
    left: -px(style.marginLeft),
    top: -px(style.marginTop),
    right: width + px(style.marginRight),
    bottom: height + px(style.marginBottom),
  };
}

/**
 * Where an item is laid out, from where it is drawn: without its own transforms and relative
 * offset, which Blink's item boxes leave out (`m` maps its border box to the top viewport).
 */
function layoutMatrix(
  m: DOMMatrix,
  style: CSSStyleDeclaration,
  width: number,
  height: number,
  rtl: boolean
): DOMMatrix {
  // A percentage of a translation is of the border box.
  // `calc(50% + 10px)` included: its terms summed.
  const length = (value: string, of: number) =>
    Array.from(value.matchAll(/([+-]?)\s*(-?[\d.]+(?:e[+-]?\d+)?)(%|px)?/g)).reduce(
      (sum, [, sign, n = '0', unit]) =>
        sum + (sign === '-' ? -1 : 1) * (unit === '%' ? (Number(n) * of) / 100 : Number(n)),
      0
    );
  let own = new DOMMatrix();
  const [ox = 0, oy = 0] = style.transformOrigin.split(' ').map(px);
  const [tx = '0', ty = '0', tz = '0'] =
    style.translate === 'none' ? [] : (style.translate.match(/calc\([^)]*\)|\S+/g) ?? []);
  own = own.translate(ox, oy).translate(length(tx, width), length(ty, height), px(tz));
  if (style.rotate !== 'none') {
    const parts = style.rotate.split(' ');
    const angle = parts.pop() ?? '0deg';
    const degrees = px(angle) * (angle.endsWith('rad') ? 180 / Math.PI : angle.endsWith('turn') ? 360 : 1);
    // `45deg` and `z 45deg` turn in the plane; another axis, `x 1 0 0` and the like, in 3D.
    const axis =
      parts.length === 3 ? parts.map(Number) : parts[0] === 'x' ? [1, 0, 0] : parts[0] === 'y' ? [0, 1, 0] : [0, 0, 1];
    own = own.rotateAxisAngle(axis[0], axis[1], axis[2], degrees);
  }
  if (style.scale !== 'none') {
    const [sx = 1, sy = sx, sz = 1] = style.scale.split(' ').map(Number);
    own = own.scale(sx, sy, sz);
  }
  if (style.transform !== 'none') own = own.multiply(new DOMMatrix(style.transform));
  own = own.translate(-ox, -oy);
  const inverse = own.inverse();
  let layout = Number.isFinite(inverse.m11) ? m.multiply(inverse) : m;
  if (style.position === 'relative') {
    // Both given: the container's direction picks.
    const dx = style.left !== 'auto' && (style.right === 'auto' || !rtl) ? px(style.left) : -px(style.right);
    const dy = style.top !== 'auto' ? px(style.top) : -px(style.bottom);
    layout = layout.translate(-dx, -dy);
  }
  return layout;
}

/**
 * An HTML element's border box size from its used width and height, finer than the whole pixels
 * it is `measured` in; null if unknown, or if they tell another size (a content box's resolved
 * width leaves out a scrollbar, say).
 */
function exactSize(
  el: Element,
  s: CSSStyleDeclaration,
  measured: { width: number; height: number }
): { width: number; height: number } | null {
  if (
    s.display === 'inline' ||
    !s.width.endsWith('px') ||
    !s.height.endsWith('px') ||
    el.namespaceURI !== 'http://www.w3.org/1999/xhtml'
  )
    return null;
  const border = s.boxSizing === 'border-box';
  const extra = (a: string, b: string, c: string, d: string) => (border ? 0 : px(a) + px(b) + px(c) + px(d));
  const size = {
    width: px(s.width) + extra(s.paddingLeft, s.paddingRight, s.borderLeftWidth, s.borderRightWidth),
    height: px(s.height) + extra(s.paddingTop, s.paddingBottom, s.borderTopWidth, s.borderBottomWidth),
  };
  return Math.abs(size.width - measured.width) > 1 || Math.abs(size.height - measured.height) > 1 ? null : size;
}

/**
 * A transformed item's mapping moved so that its border box is centered where the browser shows
 * it: the mapping is placed from offsets in whole pixels (offsetLeft), the bounding rectangle is
 * exact. In 2D only, and by less than a pixel, else as it was.
 */
function centered(el: Element, m: DOMMatrix, width: number, height: number): DOMMatrix {
  if (!m.is2D || (m.b === 0 && m.c === 0 && m.a === m.d)) return m;
  const inFrame = toFrame(el, m);
  const points = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].map(p => inFrame.transformPoint(p));
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  const rect = el.getBoundingClientRect();
  const dx = rect.left + rect.width / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
  const dy = rect.top + rect.height / 2 - (Math.min(...ys) + Math.max(...ys)) / 2;
  if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) return m;
  // The shift on screen, in the coordinates `m` maps to (the top viewport's).
  const frame = m.multiply(inFrame.inverse());
  const shift = frame.transformPoint({ x: dx, y: dy });
  const origin = frame.transformPoint({ x: 0, y: 0 });
  return new DOMMatrix().translate(shift.x - origin.x, shift.y - origin.y).multiply(m);
}

/** The bounds of a path's points, mapped through `m`. */
function boundsOf(path: PathCommands, m: DOMMatrixReadOnly): Box {
  const points = [0, 1, 2, 3].map(i => m.transformPoint({ x: Number(path[1 + i * 3]), y: Number(path[2 + i * 3]) }));
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

const alignmentOf = (item: CSSStyleDeclaration, container: CSSStyleDeclaration) =>
  (item.alignSelf === 'auto' ? container.alignItems : item.alignSelf).replace(/^(un)?safe /, '');

/** An item placed: its margin box as Blink's path, in the container's local coordinates too. */
interface Placed {
  child: FlexChild;
  itemBorder: PathCommands | null;
  local: Box | null;
  baseline: number;
}

/**
 * The content box of a flex container and its items' margin boxes, by flex line, with their
 * baselines, or null for an element that is none. Items are those Blink lays out (flex-items.ts),
 * in their order; a line ends where the next item starts back along the main axis. Anonymous and
 * ::before/::after items, which have no box of their own to measure, are placed from their text
 * and their used sizes next to their neighbors.
 */
export function flexHighlight(el: Element, config: Protocol.Overlay.FlexContainerHighlightConfig) {
  const style = styleOf(el);
  if (!isFlex(el, style)) return null;
  // Not rendered (in a hidden iframe, say): nothing to draw, as in Chrome.
  if (!el.getClientRects().length) return null;
  const container = borderBoxToTop(el);
  // Flattened to nothing (scale(0), say): nothing to draw.
  if (Math.abs(container.m.a * container.m.d - container.m.b * container.m.c) < 1e-9) return null;
  const horizontal = horizontalFlow(style);
  const row = style.flexDirection.startsWith('row');
  const reverse = style.flexDirection.endsWith('-reverse');
  // The main axis in the container's own coordinates, signed the way items go along it: the inline
  // direction for a row, the block direction for a column.
  const wm = style.writingMode;
  const rtl = style.direction === 'rtl';
  const forward = row ? rtl === (wm === 'sideways-lr') : !(wm === 'vertical-rl' || wm === 'sideways-rl');
  const sign = forward === reverse ? -1 : 1;
  // The cross axis likewise: the block direction for a row, the inline one for a column.
  const crossSign =
    (row ? (wm === 'vertical-rl' || wm === 'sideways-rl' ? -1 : 1) : rtl !== (wm === 'sideways-lr') ? -1 : 1) *
    (style.flexWrap === 'wrap-reverse' ? -1 : 1);
  // Baselines only for the overlay's cross alignment, the one part that draws them.
  const baselines = !!config.crossAlignment?.color;
  // Blink's content box leaves out classic scrollbars: on the left for a right-to-left scroller
  // (clientLeft past the border), the rest on the right; at the bottom. Whole pixels both.
  const html = 'offsetWidth' in el && 'clientLeft' in el ? (el as HTMLElement) : null;
  const bar = (offset: number, client: number, a: string, b: string) =>
    html ? Math.max(0, offset - client - Math.round(px(a)) - Math.round(px(b))) : 0;
  const barX = html ? bar(html.offsetWidth, html.clientWidth, style.borderLeftWidth, style.borderRightWidth) : 0;
  const barY = html ? bar(html.offsetHeight, html.clientHeight, style.borderTopWidth, style.borderBottomWidth) : 0;
  // What clientLeft has past the border is on the left (a right-to-left scroller, or a both-edges gutter).
  const barLeft = html ? Math.min(barX, Math.max(0, html.clientLeft - Math.round(px(style.borderLeftWidth)))) : 0;
  const content: Box = {
    left: px(style.borderLeftWidth) + px(style.paddingLeft) + barLeft,
    top: px(style.borderTopWidth) + px(style.paddingTop),
    right: container.width - px(style.borderRightWidth) - px(style.paddingRight) - (barX - barLeft),
    bottom: container.height - px(style.borderBottomWidth) - px(style.paddingBottom) - barY,
  };
  const main = (b: Box): [number, number] => (horizontal ? [b.left, b.right] : [b.top, b.bottom]);
  const cross = (b: Box): [number, number] => (horizontal ? [b.top, b.bottom] : [b.left, b.right]);
  const box = (m: [number, number], c: [number, number]): Box =>
    horizontal
      ? { left: m[0], right: m[1], top: c[0], bottom: c[1] }
      : { left: c[0], right: c[1], top: m[0], bottom: m[1] };
  const toLocal = container.m.inverse();
  const inFrame = toFrame(el, container.m);
  const single = style.flexWrap === 'nowrap';
  const mainGap = px(horizontal ? style.columnGap : style.rowGap);

  const along = (range: [number, number]) => [
    Math.min(sign * range[0], sign * range[1]),
    Math.max(sign * range[0], sign * range[1]),
  ];

  const placed: Placed[] = flexChildren(el).map(child => {
    if (child.kind === 'element') {
      const placed = borderBoxToTop(child.el);
      // The exact border box: a transformed item's is measured in whole pixels (offsetWidth).
      const { width, height } = exactSize(child.el, child.style, placed) ?? placed;
      const placedAt = centered(child.el, placed.m, width, height);
      const m = layoutMatrix(placedAt, child.style, width, height, style.direction === 'rtl');
      const b = marginBox(child.style, width, height);
      const itemBorder = rectPath(m, b.left, b.top, b.right, b.bottom);
      // In the layout's pixels, as Blink gives them: the item's unzoomed lengths times its zoom.
      const z = zoomOf(child.el);
      const baseline = !baselines
        ? 0
        : row
          ? elementBaseline(child.el, child.style, placedAt, width, height, alignmentOf(child.style, style), z)
          : columnBaseline(child.style, wm, rtl !== (style.flexWrap === 'wrap-reverse'), width, height) * z;
      return { child, itemBorder, local: boundsOf(itemBorder, toLocal), baseline };
    }
    if (child.kind === 'text') {
      const item = textItem(style, el, child.rects, inFrame);
      if (!item) return { child, itemBorder: null, local: null, baseline: 0 };
      // Stretched across the line, as anonymous items are unless the container aligns them.
      const stretch = /^(normal|stretch)$/.test(style.alignItems.replace(/^(un)?safe /, ''));
      const local = single && stretch ? box(main(item.box), cross(content)) : item.box;
      return { child, itemBorder: null, local, baseline: row && baselines ? item.baseline : 0 };
    }
    return { child, itemBorder: null, local: null, baseline: 0 };
  });

  // An anonymous item that wraps is as long as the line leaves it: up to the next item.
  placed.forEach((p, i) => {
    if (p.child.kind !== 'text' || !p.local || !single) return;
    const tops = new Set(p.child.rects.map(r => Math.round(horizontal ? r.top : r.left)));
    if (tops.size < 2) return;
    const next = placed.slice(i + 1).find(q => q.local);
    const [start] = along(main(p.local));
    const stop = next?.local ? (along(main(next.local))[0] ?? 0) - mainGap : (along(main(content))[1] ?? 0);
    const m: [number, number] = sign > 0 ? [start ?? 0, stop] : [-stop, -(start ?? 0)];
    p.local = box(m, cross(p.local));
  });

  // ::before and ::after: their used sizes, placed next to the nearest item placed, as the
  // container's justify-content spaces them (only known for a single line).
  const sizeOf = (s: CSSStyleDeclaration) => marginBox(s, px(s.width), px(s.height));
  const mainSize = (p: Placed) =>
    p.child.kind === 'pseudo'
      ? -main(sizeOf(p.child.style)).reduce((a, b) => a - b)
      : p.local
        ? main(p.local)[1] - main(p.local)[0]
        : 0;
  const free =
    main(content)[1] -
    main(content)[0] -
    placed.reduce((sum, p) => sum + mainSize(p), 0) -
    mainGap * (placed.length - 1);
  const n = placed.length;
  const justify = style.justifyContent.replace(/^(un)?safe /, '');
  const spacing =
    !single || free <= 0
      ? 0
      : justify === 'space-between'
        ? n > 1
          ? free / (n - 1)
          : 0
        : justify === 'space-around'
          ? free / n
          : justify === 'space-evenly'
            ? free / (n + 1)
            : 0;
  // Where the items start when none is placed: as justify-content packs them (`start` and `end`
  // by the inline direction, which a reversed main axis runs against).
  const atEnd = justify === 'flex-end' || (justify === 'end' && !reverse) || (justify === 'start' && reverse);
  const lead =
    free <= 0
      ? 0
      : atEnd
        ? free
        : justify === 'center'
          ? free / 2
          : justify === 'space-around'
            ? spacing / 2
            : justify === 'space-evenly'
              ? spacing
              : 0;
  placed.forEach((p, i) => {
    if (p.child.kind !== 'pseudo') return;
    const s = p.child.style;
    const size = sizeOf(s);
    const length = main(size)[1] - main(size)[0];
    const breadth = cross(size)[1] - cross(size)[0];
    const prev = placed
      .slice(0, i)
      .reverse()
      .find(q => q.local);
    const next = placed.slice(i + 1).find(q => q.local);
    const start = prev?.local
      ? (along(main(prev.local))[1] ?? 0) + mainGap + spacing
      : next?.local
        ? (along(main(next.local))[0] ?? 0) - mainGap - spacing - length
        : (along(main(content))[0] ?? 0) + lead;
    const m: [number, number] = sign > 0 ? [start, start + length] : [-start - length, -start];
    const neighbor = prev?.local ?? next?.local;
    const line = single || !neighbor ? cross(content) : cross(neighbor);
    const alignment = alignmentOf(s, style);
    // A pseudo-element's flex-end reads as flow-end (Chrome 159, measured).
    const end = /^(flex-end|flow-end|end|self-end)$/.test(alignment);
    const middle = alignment === 'center';
    const lineStart = crossSign > 0 ? line[0] : line[1] - breadth;
    const lineEnd = crossSign > 0 ? line[1] - breadth : line[0];
    const c0 = middle ? (line[0] + line[1] - breadth) / 2 : end ? lineEnd : lineStart;
    p.local = box(m, [c0, c0 + breadth]);
    p.baseline = row && baselines ? pseudoBaseline(s, el, px(s.width), px(s.height)) : 0;
  });

  const lines: { itemBorder: PathCommands; baseline: number }[][] = [];
  let end = -Infinity;
  for (const p of placed) {
    const itemBorder =
      p.itemBorder ?? (p.local && rectPath(container.m, p.local.left, p.local.top, p.local.right, p.local.bottom));
    if (!itemBorder || !p.local) continue;
    // A new line: the item starts back along the main axis. Margin boxes follow one another along
    // a line (a negative margin's box starts where the item before it ends).
    const [start, stop] = along(main(p.local));
    const line = lines[lines.length - 1];
    // A single-line container has one line, whatever relative offsets or transforms do to items.
    if (line && (single || (start ?? 0) >= end - 0.5)) line.push({ itemBorder, baseline: p.baseline });
    else lines.push([{ itemBorder, baseline: p.baseline }]);
    end = stop ?? 0;
  }
  // Blink lists a reversed line's items the other way round.
  if (reverse) for (const line of lines) line.reverse();
  return {
    containerBorder: rectPath(container.m, content.left, content.top, content.right, content.bottom),
    lines,
    isHorizontalFlow: horizontal,
    isReverse: reverse,
    alignItemsStyle: style.alignItems,
    mainGap,
    crossGap: px(horizontal ? style.rowGap : style.columnGap),
    flexContainerHighlightConfig: convert(config),
  };
}

/**
 * A flex item's data, as Blink gives it to a highlight, or null for an element that is none: its
 * flex base size when the styles determine it (a length for `flex-basis`, or for the main size
 * when that is `auto`); `{}`, as Blink gives, when its content does.
 */
export function flexItemHighlight(el: Element, config: Protocol.Overlay.FlexItemHighlightConfig) {
  const parent = layoutParent(el);
  const style = styleOf(el);
  if (!parent || !isFlex(parent, styleOf(parent)) || /^(contents|none)$/.test(style.display)) return null;
  if (style.position === 'absolute' || style.position === 'fixed' || !el.getClientRects().length) return null;
  const horizontal = horizontalFlow(styleOf(parent));
  const map = 'computedStyleMap' in el ? el.computedStyleMap() : null;
  const length = (property: string) => {
    const value = map?.get(property);
    return value && 'unit' in value && value.unit === 'px' && 'value' in value ? Number(value.value) : null;
  };
  const basis = map?.get('flex-basis');
  const auto = basis && !('unit' in basis) && String(basis) === 'auto';
  const baseSize = auto ? length(horizontal ? 'width' : 'height') : length('flex-basis');
  if (baseSize === null) return {};
  return {
    // In the layout's pixels: the computed length times the item's zoom.
    baseSize: baseSize * zoomOf(el),
    isHorizontalFlow: horizontal,
    flexItemHighlightConfig: convert(config),
    boxSizing: style.boxSizing === 'border-box' ? 'border' : 'content',
  };
}
