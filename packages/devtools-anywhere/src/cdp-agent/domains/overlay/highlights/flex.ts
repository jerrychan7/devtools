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
 * for an element that is none. Lines are told apart by where the items are on the cross axis;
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
  // The cross axis in the top viewport, to tell the lines apart, rotated containers included.
  const cross = horizontal ? { x: container.m.c, y: container.m.d } : { x: container.m.a, y: container.m.b };
  const along = (x: number, y: number) => x * cross.x + y * cross.y;
  const items = Array.from(el.children)
    .map((item, index) => ({ item, index, style: win.getComputedStyle(item) }))
    .filter(({ item, style: s }) => s.position !== 'absolute' && s.position !== 'fixed' && item.getClientRects().length)
    .sort((a, b) => px(a.style.order) - px(b.style.order) || a.index - b.index);
  const lines: { start: number; end: number; items: { itemBorder: PathCommands; baseline: number }[] }[] = [];
  for (const { item, style: s } of items) {
    const { m, width, height } = borderBoxToTop(item);
    const box = marginBox(s, width, height);
    const itemBorder = rectPath(m, box.left, box.top, box.right, box.bottom);
    const points = [0, 1, 2, 3].map(i => along(Number(itemBorder[1 + i * 3]), Number(itemBorder[2 + i * 3])));
    const start = Math.min(...points);
    const end = Math.max(...points);
    const line = lines[lines.length - 1];
    // An item overlapping the current line on the cross axis is on it.
    if (line && start < line.end - 0.5 && end > line.start + 0.5) {
      line.items.push({ itemBorder, baseline: 0 });
      line.start = Math.min(line.start, start);
      line.end = Math.max(line.end, end);
    } else lines.push({ start, end, items: [{ itemBorder, baseline: 0 }] });
  }
  const left = px(style.borderLeftWidth) + px(style.paddingLeft);
  const top = px(style.borderTopWidth) + px(style.paddingTop);
  const right = container.width - px(style.borderRightWidth) - px(style.paddingRight);
  const bottom = container.height - px(style.borderBottomWidth) - px(style.paddingBottom);
  return {
    containerBorder: rectPath(container.m, left, top, right, bottom),
    lines: lines.map(line => line.items),
    isHorizontalFlow: horizontal,
    isReverse: style.flexDirection.endsWith('-reverse'),
    alignItemsStyle: style.alignItems,
    mainGap: px(horizontal ? style.columnGap : style.rowGap),
    crossGap: px(horizontal ? style.rowGap : style.columnGap),
    flexContainerHighlightConfig: convert(config),
  };
}
