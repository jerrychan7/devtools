// The flex overlay's data, as Blink gives it to Chrome's overlay (`flexInfo`, drawn by
// inspector_overlay's drawLayoutFlexContainerHighlight).
import type { Protocol } from 'devtools-protocol';
import { realmOf } from '../../../core/realm';
import { borderBoxToTop } from '../../dom/dom';
import { convert, rectPath, type PathCommands } from './common';

const px = (value: string) => parseFloat(value) || 0;

/** An element's margin box in its own border-box coordinates. */
function marginBox(style: CSSStyleDeclaration, width: number, height: number) {
  return {
    left: -px(style.marginLeft),
    top: -px(style.marginTop),
    right: width + px(style.marginRight),
    bottom: height + px(style.marginBottom),
  };
}

/**
 * The content box of a flex container and its in-flow items' margin boxes, by flex line, or null
 * for an element that is none. A line ends where the next item starts back along the main axis, past it on the cross axis;
 * items are taken in the order of their `order`, then the document's. Baselines are not known (0).
 */
export function flexHighlight(el: Element, config: Protocol.Overlay.FlexContainerHighlightConfig) {
  const win = realmOf(el);
  const style = win.getComputedStyle(el);
  if (!/flex/.test(style.display)) return null;
  // Not rendered (in a hidden iframe, say): nothing to draw, as in Chrome.
  if (!el.getClientRects().length) return null;
  const container = borderBoxToTop(el);
  const horizontal = style.flexDirection.startsWith('row') === style.writingMode.startsWith('horizontal');
  const reverse = style.flexDirection.endsWith('-reverse');
  // The main axis in the top viewport (rotated containers included), signed the way items go
  // along it: the inline direction for a row, the block direction for a column.
  const wm = style.writingMode;
  const rtl = style.direction === 'rtl';
  const forward = style.flexDirection.startsWith('row')
    ? rtl === (wm === 'sideways-lr')
    : !(wm === 'vertical-rl' || wm === 'sideways-rl');
  const [mx, my] = horizontal ? [container.m.a, container.m.b] : [container.m.c, container.m.d];
  const [cx, cy] = horizontal ? [container.m.c, container.m.d] : [container.m.a, container.m.b];
  const sign = forward === reverse ? -1 : 1;
  const along = (x: number, y: number) => sign * (x * mx + y * my);
  const across = (x: number, y: number) => x * cx + y * cy;
  const items = Array.from(el.children)
    .map((item, index) => ({ item, index, style: win.getComputedStyle(item) }))
    .filter(({ item, style: s }) => s.position !== 'absolute' && s.position !== 'fixed' && item.getClientRects().length)
    .sort((a, b) => px(a.style.order) - px(b.style.order) || a.index - b.index);
  const lines: { itemBorder: PathCommands; baseline: number }[][] = [];
  let end = -Infinity;
  let cross = { start: Infinity, end: -Infinity };
  for (const { item, style: s } of items) {
    const { m, width, height } = borderBoxToTop(item);
    const box = marginBox(s, width, height);
    const itemBorder = rectPath(m, box.left, box.top, box.right, box.bottom);
    const corners = [0, 1, 2, 3].map(i => [Number(itemBorder[1 + i * 3]), Number(itemBorder[2 + i * 3])] as const);
    const main = corners.map(([x, y]) => along(x, y));
    const side = corners.map(([x, y]) => across(x, y));
    const start = Math.min(...main);
    const item0 = { start: Math.min(...side), end: Math.max(...side) };
    // A new line: the item starts back along the main axis, and is past the line on the cross
    // axis (an item pulled back by a negative margin stays on its line).
    const line = lines[lines.length - 1];
    const wraps = start < end - 0.5 && (item0.start >= cross.end - 0.5 || item0.end <= cross.start + 0.5);
    if (line && !wraps) {
      line.push({ itemBorder, baseline: 0 });
      cross = { start: Math.min(cross.start, item0.start), end: Math.max(cross.end, item0.end) };
    } else {
      lines.push([{ itemBorder, baseline: 0 }]);
      cross = item0;
    }
    end = Math.max(...main);
  }
  const left = px(style.borderLeftWidth) + px(style.paddingLeft);
  const top = px(style.borderTopWidth) + px(style.paddingTop);
  const right = container.width - px(style.borderRightWidth) - px(style.paddingRight);
  const bottom = container.height - px(style.borderBottomWidth) - px(style.paddingBottom);
  return {
    containerBorder: rectPath(container.m, left, top, right, bottom),
    lines,
    isHorizontalFlow: horizontal,
    isReverse: reverse,
    alignItemsStyle: style.alignItems,
    mainGap: px(horizontal ? style.columnGap : style.rowGap),
    crossGap: px(horizontal ? style.rowGap : style.columnGap),
    flexContainerHighlightConfig: convert(config),
  };
}
