// A flex container's items as Blink lays them out, for the flex overlay (flex.ts): the in-flow
// children, those of `display: contents` children included, runs of text (anonymous items) and the
// ::before and ::after boxes; and each item's baseline, which Blink gives the overlay.
import { type Box, frameToTop, unmapRects } from '../../../core/frames/geometry';
import { isElement, isText, realmOf, styleOf } from '../../../core/realm';

const px = (value: string) => parseFloat(value) || 0;

/** A flex item: an element, a run of text (an anonymous item), or a ::before or ::after box. */
export type FlexChild =
  | { kind: 'element'; el: Element; style: CSSStyleDeclaration }
  | { kind: 'text'; nodes: Text[]; rects: DOMRect[] }
  | { kind: 'pseudo'; style: CSSStyleDeclaration };

const outOfFlow = (style: CSSStyleDeclaration) => style.position === 'absolute' || style.position === 'fixed';

/** The style of a ::before or ::after box, if the element has one in the flow. */
function pseudoBox(el: Element, which: '::before' | '::after') {
  const style = styleOf(el, which);
  const none = style.content === 'none' || style.content === 'normal' || style.display === 'none';
  return none || outOfFlow(style) ? null : style;
}

/** The text's line boxes, none for text that collapses away (white space between items). */
function textRects(nodes: Text[]): DOMRect[] {
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (!first || !last) return [];
  const range = first.ownerDocument.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.length);
  return Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
}

/**
 * The flex items of a container in the order they are laid out in: by `order`, then the
 * document's. Children of `display: contents` children are the container's; adjacent text, with
 * them, is one anonymous item; out-of-flow and unrendered children are none.
 */
export function flexChildren(container: Element): FlexChild[] {
  const found: { child: FlexChild; order: number; index: number }[] = [];
  let run: Text[] = [];
  const flush = () => {
    const rects = textRects(run);
    if (rects.length) found.push({ child: { kind: 'text', nodes: run, rects }, order: 0, index: found.length });
    run = [];
  };
  const walk = (parent: Node) => {
    for (const node of flatChildren(parent)) {
      if (isText(node)) run.push(node);
      if (!isElement(node)) continue;
      const style = styleOf(node);
      if (style.display === 'contents') walk(node);
      if (style.display === 'contents' || style.display === 'none' || outOfFlow(style)) continue;
      if (!node.getClientRects().length) continue;
      flush();
      found.push({ child: { kind: 'element', el: node, style }, order: px(style.order), index: found.length });
    }
  };
  const before = pseudoBox(container, '::before');
  const after = pseudoBox(container, '::after');
  walk(container);
  flush();
  if (before) found.push({ child: { kind: 'pseudo', style: before }, order: px(before.order), index: -1 });
  if (after) found.push({ child: { kind: 'pseudo', style: after }, order: px(after.order), index: Infinity });
  return found.sort((a, b) => a.order - b.order || a.index - b.index).map(({ child }) => child);
}

/** A node's children in the flat tree: its shadow root's, a slot's assigned nodes. */
export function flatChildren(parent: Node): Node[] {
  if (isElement(parent) && parent.shadowRoot) return Array.from(parent.shadowRoot.childNodes);
  if (isElement(parent) && parent.localName === 'slot' && 'assignedNodes' in parent) {
    const assigned = (parent as HTMLSlotElement).assignedNodes();
    if (assigned.length) return assigned;
  }
  return Array.from(parent.childNodes);
}

/** An element's parent in the flat tree: its slot, or its shadow root's host. */
export function flatParent(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  const parent = el.parentNode;
  if (parent && isElement(parent)) return parent;
  return parent && 'host' in parent && isElement(parent.host as Node) ? (parent.host as Element) : null;
}

/** The parent an element is laid out in: its flat tree parent, past `display: contents` ones. */
export function layoutParent(el: Element): Element | null {
  let parent = flatParent(el);
  while (parent && styleOf(parent).display === 'contents') parent = flatParent(parent);
  return parent;
}

/** By realm: a canvas to measure fonts with, and the metrics by font, measured once each. */
const measures = new WeakMap<
  Window,
  { context: OffscreenCanvasRenderingContext2D | null; fonts: Map<string, { ascent: number; descent: number }> }
>();

/**
 * A font's ascent and descent, rounded to whole pixels as Blink rounds them; at `zoom` times its
 * size. Measured in the realm of the node `of`, with its document's fonts.
 */
export function fontMetrics(style: CSSStyleDeclaration, of: Node, zoom = 1): { ascent: number; descent: number } {
  const realm = realmOf(of);
  let measure = measures.get(realm);
  if (!measure) {
    const Canvas = realm.OffscreenCanvas;
    measure = { context: typeof Canvas === 'function' ? new Canvas(1, 1).getContext('2d') : null, fonts: new Map() };
    measures.set(realm, measure);
  }
  const { context, fonts } = measure;
  const size = px(style.fontSize) * zoom;
  if (!context) return { ascent: Math.round(size * 0.8), descent: Math.round(size * 0.2) };
  const font = `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`;
  let metrics = fonts.get(font);
  if (!metrics) {
    context.font = font;
    const m = context.measureText('');
    metrics = { ascent: Math.round(m.fontBoundingBoxAscent), descent: Math.round(m.fontBoundingBoxDescent) };
    if (fonts.size > 100) fonts.clear();
    // Not kept while web fonts load: what is measured then may be a fallback's.
    const loaded = realm.document.fonts;
    if (loaded.status === 'loaded' && loaded.check(font)) fonts.set(font, metrics);
  }
  return metrics;
}

/** The height of a line of a block: its line-height, or the font's for `normal`. */
export function lineHeight(style: CSSStyleDeclaration, of: Node): number {
  const { ascent, descent } = fontMetrics(style, of);
  return style.lineHeight === 'normal' ? ascent + descent : px(style.lineHeight);
}

const vertical = (style: CSSStyleDeclaration) => style.writingMode !== 'horizontal-tb';

/** A matrix to the top viewport, as one to the viewport of the element's own document. */
export function toFrame(el: Element, m: DOMMatrix): DOMMatrix {
  const frame = frameToTop(el.ownerDocument);
  return frame ? frame.inverse().multiply(m) : m;
}

/**
 * Where a box's first (or last) line's baseline is along the block axis of its writing mode, in
 * its local coordinates (`m` maps them to the viewport of its document): the alphabetic baseline
 * of its first text, the central one in vertical writing; at the bottom of an image or the like;
 * centered in a form control's content box; else synthesized from its border box.
 */
function baselineIn(el: Element, m: DOMMatrix, width: number, height: number, last: boolean, z: number): number {
  const upright = !vertical(styleOf(el));
  const unmap = (rect: DOMRect): Box | undefined => unmapRects(m, [rect])?.[0];
  const find = (parent: Node): number | null => {
    const nodes = flatChildren(parent);
    for (const node of last ? nodes.reverse() : nodes) {
      if (isText(node)) {
        const rects = textRects([node]);
        const box = unmap((last ? rects[rects.length - 1] : rects[0]) ?? new DOMRect());
        if (!rects.length || !box || !node.parentElement) continue;
        if (!upright) return (box.left + box.right) / 2;
        return box.top + fontMetrics(styleOf(node.parentElement), node, z).ascent;
      }
      if (!isElement(node)) continue;
      const style = styleOf(node);
      if (style.display === 'none' || outOfFlow(style)) continue;
      const replaced = /^(img|video|canvas|iframe|embed|object|svg)$/.test(node.localName);
      const control = /^(input|textarea|select|button)$/.test(node.localName);
      if (!replaced && !control) {
        const found = find(node);
        if (found !== null) return found;
        continue;
      }
      const box = unmap(node.getBoundingClientRect());
      if (!box) continue;
      if (!upright) return (box.left + box.right) / 2;
      return replaced
        ? box.bottom + px(style.marginBottom) * z
        : controlBaseline(style, node, box.top, box.bottom - box.top, z);
    }
    return null;
  };
  const style = styleOf(el);
  const own = /^(input|textarea|select|button)$/.test(el.localName) ? controlBaseline(style, el, 0, height, z) : null;
  return own ?? find(el) ?? (upright ? height : width / 2);
}

/** A form control's baseline: its text's, centered in its content box (lengths `z` times the computed ones). */
function controlBaseline(style: CSSStyleDeclaration, of: Node, top: number, height: number, z: number): number {
  const before = (px(style.borderTopWidth) + px(style.paddingTop)) * z;
  const content = height - before - (px(style.borderBottomWidth) + px(style.paddingBottom)) * z;
  const { ascent, descent } = fontMetrics(style, of, z);
  return top + before + (content - ascent - descent) / 2 + ascent;
}

/**
 * An element item's baseline as Blink gives the overlay: from the block-start edge of its margin
 * box, rounded; for `last baseline` alignment, from its block-end edge. In the layout's pixels:
 * `m`, `width` and `height` are in its unzoomed lengths, which its zoom `z` scales.
 */
export function elementBaseline(
  el: Element,
  style: CSSStyleDeclaration,
  unzoomed: DOMMatrix,
  unzoomedWidth: number,
  unzoomedHeight: number,
  alignment: string,
  z: number
): number {
  const m = z === 1 ? unzoomed : unzoomed.scale(1 / z, 1 / z);
  const [width, height] = [unzoomedWidth * z, unzoomedHeight * z];
  const margin = (value: string) => px(value) * z;
  const last = alignment.includes('last');
  const at = baselineIn(el, toFrame(el, m), width, height, last, z);
  const rl = style.writingMode === 'vertical-rl' || style.writingMode === 'sideways-rl';
  // Blink rounds the baseline in the content box, then adds the border and padding, which a zoom
  // can leave fractional (measured).
  const inset = (px(style.borderTopWidth) + px(style.paddingTop)) * z;
  const fromStart = !vertical(style)
    ? Math.round(at - inset) + inset + margin(style.marginTop)
    : Math.round(rl ? width + margin(style.marginRight) - at : at + margin(style.marginLeft));
  const size = !vertical(style)
    ? height + margin(style.marginTop) + margin(style.marginBottom)
    : width + margin(style.marginLeft) + margin(style.marginRight);
  return last ? size - fromStart : fromStart;
}

/**
 * An anonymous item's margin box in the container's local coordinates (`m` maps them to the
 * viewport of its document), and its baseline: its text's lines, each as tall as the container's
 * line-height.
 */
export function textItem(
  style: CSSStyleDeclaration,
  of: Node,
  rects: DOMRect[],
  m: DOMMatrix
): { box: Box; baseline: number } | null {
  const boxes = unmapRects(m, rects);
  const first = boxes?.[0];
  if (!boxes || !first) return null;
  const { ascent, descent } = fontMetrics(style, of);
  // The leading over the text (above it, right of it in vertical writing) and under it.
  const over = halfLeading(lineHeight(style, of), ascent, descent);
  const under = lineHeight(style, of) - ascent - descent - over;
  const upright = !vertical(style);
  const box = {
    left: Math.min(...boxes.map(b => b.left)) - (upright ? 0 : under),
    right: Math.max(...boxes.map(b => b.right)) + (upright ? 0 : over),
    top: Math.min(...boxes.map(b => b.top)) - (upright ? over : 0),
    bottom: Math.max(...boxes.map(b => b.bottom)) + (upright ? under : 0),
  };
  const rl = style.writingMode === 'vertical-rl' || style.writingMode === 'sideways-rl';
  const baseline = upright
    ? first.top + ascent - box.top
    : rl
      ? box.right - (first.left + first.right) / 2
      : (first.left + first.right) / 2 - box.left;
  return { box, baseline: Math.round(baseline) };
}

/**
 * The leading above a line's text: half what the line-height leaves of the font's height, which
 * Blink floors to a whole pixel (measured: a 1.5px half leading puts the text 1px down).
 */
function halfLeading(line: number, ascent: number, descent: number): number {
  return Math.floor((line - ascent - descent) / 2);
}

/**
 * A ::before or ::after item's baseline: its first line's, as text of its font would sit in it,
 * synthesized from its border box when it has no content to show.
 */
export function pseudoBaseline(style: CSSStyleDeclaration, of: Node, width: number, height: number): number {
  const upright = !vertical(style);
  const empty = /^["']{2}$/.test(style.content);
  if (empty) return Math.round(upright ? px(style.marginTop) + height : px(style.marginLeft) + width / 2);
  const { ascent, descent } = fontMetrics(style, of);
  const line = lineHeight(style, of);
  if (!upright) return Math.round(px(style.marginLeft) + px(style.borderLeftWidth) + px(style.paddingLeft) + line / 2);
  const before = px(style.marginTop) + px(style.borderTopWidth) + px(style.paddingTop);
  return Math.round(before + halfLeading(line, ascent, descent) + ascent);
}

/**
 * An item's baseline in a column, as Blink gives the overlay (measured; it aligns none by it): from
 * its margin box's cross-start edge, to its border box's left edge in horizontal writing (`fromEnd`
 * when the cross axis runs right to left), to its middle in vertical writing, to its top or bottom
 * edge in sideways writing. In its unzoomed lengths.
 */
export function columnBaseline(
  style: CSSStyleDeclaration,
  writingMode: string,
  fromEnd: boolean,
  width: number,
  height: number
): number {
  // In Blink's LayoutUnits, of 1/64 px.
  const units = (v: number) => Math.round(v * 64) / 64;
  if (writingMode === 'sideways-lr') return units(px(style.marginBottom) + height);
  if (writingMode === 'sideways-rl') return units(px(style.marginTop) + height);
  // Blink halves the height in LayoutUnits, dropping the remainder.
  if (writingMode !== 'horizontal-tb') return units(px(style.marginTop)) + Math.floor(Math.round(height * 64) / 2) / 64;
  return units(fromEnd ? px(style.marginRight) + width : px(style.marginLeft));
}
