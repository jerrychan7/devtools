// Isolation mode's data, as Blink gives it to Chrome's overlay (drawn by inspector_overlay's
// drawIsolatedElementHighlight): BuildIsolatedElementInfo in inspector_highlight.cc, measured in
// Chrome 159.
import type { Protocol } from 'devtools-protocol';
import { isInlineBox } from '../../../core/frames/geometry';
import { isHtmlElement, isSvgElement, styleOf } from '../../../core/realm';
import { borderBoxToTop } from '../../dom/dom';
import { rectPath, rgba, type PathCommands } from './common';

/** How wide each resizer is, in the element's own px (Blink's). */
const RESIZER = 20;

/** An isolated element, as Chrome's overlay takes it. */
export interface IsolatedHighlight {
  widthResizerBorder: PathCommands;
  heightResizerBorder: PathCommands;
  bidirectionResizerBorder: PathCommands;
  currentX: number;
  currentY: number;
  /** Its computed width and height; none that is not a length. */
  currentWidth?: number;
  currentHeight?: number;
  highlightIndex: number;
  isolationModeHighlightConfig: { resizerColor: string; resizerHandleColor: string; maskColor: string };
}

const px = (value: string) => parseFloat(value) || 0;

/**
 * Whether Blink lays `el` out as a LayoutBox, of which it makes isolation's data: not an inline box
 * (an inline, non-replaced element, laid out as line boxes), nor an SVG element but the outer
 * `<svg>` and `<foreignObject>`, nor one laid out as no box at all.
 */
function hasLayoutBox(el: Element): boolean {
  if (!el.getClientRects().length || isInlineBox(el)) return false;
  if (!isSvgElement(el)) return true;
  return el.localName === 'foreignObject' || (el.localName === 'svg' && !el.ownerSVGElement);
}

/** A computed length as Blink's numeric literal, none for another value (`auto`). */
const numeric = (value: string) => (/^-?[\d.]+(e[+-]?\d+)?px$/i.test(value) ? parseFloat(value) : undefined);

/**
 * The room `el`'s scrollbars take at its left, right and bottom, in whole px as the layout gives
 * them, which its content box ends at (Blink's PhysicalContentBoxRect), a `scrollbar-gutter:
 * stable` one's reserved gutter included. None for an element without scrollbars: its offset and
 * client sizes, rounded, would differ by their rounding, which a difference of 1px or less is
 * taken for (a fractional size or border with `overflow: auto` and no scrollbar shown).
 */
function scrollbars(el: Element, style: CSSStyleDeclaration): { left: number; right: number; bottom: number } {
  const none = { left: 0, right: 0, bottom: 0 };
  if (!isHtmlElement(el)) return none;
  const gutter = style.getPropertyValue('scrollbar-gutter').includes('stable');
  const scrolls = (overflow: string, stable: boolean) =>
    overflow === 'scroll' || overflow === 'auto' || (stable && overflow === 'hidden');
  const borders = (a: string, b: string) => Math.round(px(a)) + Math.round(px(b));
  const room = (size: number) => (size > 1 ? size : 0);
  const vertical = scrolls(style.overflowY, gutter)
    ? room(el.offsetWidth - el.clientWidth - borders(style.borderLeftWidth, style.borderRightWidth))
    : 0;
  const bottom = scrolls(style.overflowX, false)
    ? room(el.offsetHeight - el.clientHeight - borders(style.borderTopWidth, style.borderBottomWidth))
    : 0;
  // On the left in a right-to-left element, past its left border.
  const left = Math.min(vertical, Math.max(0, el.clientLeft - Math.round(px(style.borderLeftWidth))));
  return { left, right: vertical - left, bottom };
}

/** A color of the config as Blink writes it, transparent when not given. */
const color = (c: Protocol.DOM.RGBA | undefined) => (c ? rgba(c) : 'rgba(0, 0, 0, 0)');

/**
 * The data of the isolated element `el`, `index`th of the command's list: the hole the overlay
 * clears is at its content box's top left (after transforms), of its computed width and height
 * (the border box's under `box-sizing: border-box`), not turned with it; the resizers are 20px
 * strips along the content box's right and bottom edges and at its corner, in its own coordinates,
 * so that they turn with it; the content box ends at its scrollbars. Null for an element Blink lays
 * out as no LayoutBox (an inline box, an SVG shape).
 */
export function isolatedHighlight(
  el: Element,
  config: Protocol.Overlay.IsolationModeHighlightConfig,
  index: number
): IsolatedHighlight | null {
  if (!hasLayoutBox(el)) return null;
  const { m, width, height } = borderBoxToTop(el);
  const style = styleOf(el);
  const bars = scrollbars(el, style);
  const left = px(style.borderLeftWidth) + bars.left + px(style.paddingLeft);
  const top = px(style.borderTopWidth) + px(style.paddingTop);
  const right = width - px(style.borderRightWidth) - bars.right - px(style.paddingRight);
  const bottom = height - px(style.borderBottomWidth) - bars.bottom - px(style.paddingBottom);
  const corner = m.transformPoint({ x: left, y: top });
  // Blink leaves out a size that is not a length (its overlay then clears no hole).
  const currentWidth = numeric(style.width);
  const currentHeight = numeric(style.height);
  return {
    widthResizerBorder: rectPath(m, right, top, right + RESIZER, bottom),
    heightResizerBorder: rectPath(m, left, bottom, right, bottom + RESIZER),
    bidirectionResizerBorder: rectPath(m, right, bottom, right + RESIZER, bottom + RESIZER),
    currentX: corner.x,
    currentY: corner.y,
    ...(currentWidth === undefined ? {} : { currentWidth }),
    ...(currentHeight === undefined ? {} : { currentHeight }),
    highlightIndex: index,
    isolationModeHighlightConfig: {
      resizerColor: color(config.resizerColor),
      resizerHandleColor: color(config.resizerHandleColor),
      maskColor: color(config.maskColor),
    },
  };
}

/** Which of an element's inline sizes a resizer sets. */
export type ResizerType = 'width' | 'height' | 'bidirection';

/**
 * Resizes an isolated element as Blink does when its resizer is dragged: the width resizer's
 * `newWidth` into its inline `width`, the height one's `newHeight` into `height`, the corner's both,
 * important; a value the property does not take (a negative one) leaves it as it is.
 */
export function resizeIsolated(el: Element, type: ResizerType, width: string, height: string) {
  const style = (el as Partial<ElementCSSInlineStyle>).style;
  if (!style) return;
  if (type !== 'height') style.setProperty('width', width, 'important');
  if (type !== 'width') style.setProperty('height', height, 'important');
}
