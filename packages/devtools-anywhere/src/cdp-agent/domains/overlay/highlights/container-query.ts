// The container query overlay's data, as Blink gives it to Chrome's overlay (`containerQueryInfo`,
// drawn by inspector_overlay's drawContainerQueryHighlight): BuildContainerQueryContainerInfo in
// inspector_highlight.cc.
import type { Protocol } from 'devtools-protocol';
import { isSvgElement, styleOf } from '../../../core/realm';
import { queryingDescendants, type ContainerQueryText } from '../../../core/style/container-query';
import { boxModel } from '../../dom/dom';
import { rgba, type PathCommands } from './common';

/** Inline elements laid out as boxes all the same (Blink's replaced elements). */
const REPLACED = new Set(['img', 'video', 'canvas', 'iframe', 'embed', 'object', 'input', 'select', 'textarea']);

/**
 * Whether Blink lays the element out as a box (a LayoutBox), which is all it draws this overlay
 * for: not when it is not rendered, nor for a non-replaced inline, nor for SVG's inner elements.
 */
function hasBox(el: Element): boolean {
  if (!el.getClientRects().length) return false;
  if (isSvgElement(el)) return el.localName === 'svg' && !(el.parentNode && isSvgElement(el.parentNode));
  return styleOf(el).display !== 'inline' || REPLACED.has(el.localName);
}

/** An element's content box in the top viewport, as a closed path (`LocalRectToAbsoluteQuad`). */
function contentPath(el: Element): PathCommands {
  const q = boxModel(el).content;
  return [
    'M',
    q[0] ?? 0,
    q[1] ?? 0,
    'L',
    q[2] ?? 0,
    q[3] ?? 0,
    'L',
    q[4] ?? 0,
    q[5] ?? 0,
    'L',
    q[6] ?? 0,
    q[7] ?? 0,
    'Z',
  ];
}

/** A line style as Blink writes it into the config: none when absent or fully transparent, solid by default. */
function lineStyle(style: Protocol.Overlay.LineStyle | undefined) {
  if (!style?.color || (style.color.a ?? 1) === 0) return undefined;
  return { color: rgba(style.color), pattern: style.pattern ?? 'solid' };
}

/**
 * The container's content box and, when the config gives the descendants a visible border, the
 * content boxes of the descendants that query it; null for an element laid out as no box. Any
 * element is drawn, container or not, as in Chrome.
 */
export function containerQueryHighlight(
  el: Element,
  config: Protocol.Overlay.ContainerQueryContainerHighlightConfig,
  queries: ((el: Element) => ContainerQueryText[]) | undefined
) {
  if (!hasBox(el)) return null;
  const containerBorder = lineStyle(config.containerBorder);
  const descendantBorder = lineStyle(config.descendantBorder);
  return {
    containerBorder: contentPath(el),
    ...(descendantBorder && {
      queryingDescendants: queryingDescendants(el, queries)
        .filter(hasBox)
        .map(d => ({ descendantBorder: contentPath(d) })),
    }),
    containerQueryContainerHighlightConfig: {
      ...(containerBorder && { containerBorder }),
      ...(descendantBorder && { descendantBorder }),
    },
  };
}
