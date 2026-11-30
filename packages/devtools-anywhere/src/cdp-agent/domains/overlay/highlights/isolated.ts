// Isolation mode's data, as Blink gives it to Chrome's overlay (drawn by inspector_overlay's
// drawIsolatedElementHighlight): BuildIsolatedElementInfo in inspector_highlight.cc, measured in
// Chrome 159.
import type { Protocol } from 'devtools-protocol';
import { styleOf } from '../../../core/realm';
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
  currentWidth: number;
  currentHeight: number;
  highlightIndex: number;
  isolationModeHighlightConfig: { resizerColor: string; resizerHandleColor: string; maskColor: string };
}

const px = (value: string) => parseFloat(value) || 0;

/** A color of the config as Blink writes it, transparent when not given. */
const color = (c: Protocol.DOM.RGBA | undefined) => (c ? rgba(c) : 'rgba(0, 0, 0, 0)');

/**
 * The data of the isolated element `el`, `index`th of the command's list: the hole the overlay
 * clears is at its content box's top left (after transforms), of its computed width and height
 * (the border box's under `box-sizing: border-box`), not turned with it; the resizers are 20px
 * strips along the content box's right and bottom edges and at its corner, in its own coordinates,
 * so that they turn with it. Null for an element laid out as no box.
 */
export function isolatedHighlight(
  el: Element,
  config: Protocol.Overlay.IsolationModeHighlightConfig,
  index: number
): IsolatedHighlight | null {
  if (!el.getClientRects().length) return null;
  const { m, width, height } = borderBoxToTop(el);
  const style = styleOf(el);
  const left = px(style.borderLeftWidth) + px(style.paddingLeft);
  const top = px(style.borderTopWidth) + px(style.paddingTop);
  const right = width - px(style.borderRightWidth) - px(style.paddingRight);
  const bottom = height - px(style.borderBottomWidth) - px(style.paddingBottom);
  const corner = m.transformPoint({ x: left, y: top });
  return {
    widthResizerBorder: rectPath(m, right, top, right + RESIZER, bottom),
    heightResizerBorder: rectPath(m, left, bottom, right, bottom + RESIZER),
    bidirectionResizerBorder: rectPath(m, right, bottom, right + RESIZER, bottom + RESIZER),
    currentX: corner.x,
    currentY: corner.y,
    currentWidth: px(style.width),
    currentHeight: px(style.height),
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
