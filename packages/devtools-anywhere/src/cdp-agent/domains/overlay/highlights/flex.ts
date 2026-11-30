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
 * for an element that is none. A line ends where the next item starts back along the main axis;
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
  // The main axis in the top viewport, the way items go along it (rotated containers included).
  const [mx, my] = horizontal ? [container.m.a, container.m.b] : [container.m.c, container.m.d];
  const along = (x: number, y: number) => (reverse ? -1 : 1) * (x * mx + y * my);
  const items = Array.from(el.children)
    .map((item, index) => ({ item, index, style: win.getComputedStyle(item) }))
    .filter(({ item, style: s }) => s.position !== 'absolute' && s.position !== 'fixed' && item.getClientRects().length)
    .sort((a, b) => px(a.style.order) - px(b.style.order) || a.index - b.index);
  const lines: { itemBorder: PathCommands; baseline: number }[][] = [];
  let end = -Infinity;
  for (const { item, style: s } of items) {
    const { m, width, height } = borderBoxToTop(item);
    const box = marginBox(s, width, height);
    const itemBorder = rectPath(m, box.left, box.top, box.right, box.bottom);
    const points = [0, 1, 2, 3].map(i => along(Number(itemBorder[1 + i * 3]), Number(itemBorder[2 + i * 3])));
    const start = Math.min(...points);
    // An item that starts back along the main axis begins a new line (wrapping).
    const line = lines[lines.length - 1];
    if (line && start >= end - 0.5) line.push({ itemBorder, baseline: 0 });
    else lines.push([{ itemBorder, baseline: 0 }]);
    end = Math.max(...points);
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
