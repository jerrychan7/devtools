// The container query overlay's data, as Blink gives it to Chrome's overlay (`containerQueryInfo`,
// drawn by inspector_overlay's drawContainerQueryHighlight): BuildContainerQueryContainerInfo in
// inspector_highlight.cc.
import type { Protocol } from 'devtools-protocol';
import { isSvgElement, styleOf } from '../../../core/realm';
import { queryingDescendants, type ContainerQueryText } from '../../../core/style/container-query';
import { boxModel } from '../../dom/dom';
import { rgba, type PathCommands } from './common';
import { isTransparent } from './scroll-snap';

/** Elements laid out as boxes even when `display: inline` (measured in Chrome 159). */
const REPLACED = new Set(
  ['img', 'video', 'audio', 'canvas', 'iframe', 'embed', 'object', 'input', 'select', 'textarea', 'button'].concat([
    'progress',
    'meter',
  ])
);

/**
 * Whether Blink lays the element out as a box (a LayoutBox), which is all it draws this overlay
 * for: not when it is not rendered, nor for a non-replaced inline, nor for SVG's inner elements
 * but `<foreignObject>` (measured in Chrome 159).
 */
export function hasBox(el: Element): boolean {
  if (!el.getClientRects().length) return false;
  if (isSvgElement(el))
    return (
      el.localName === 'foreignObject' || (el.localName === 'svg' && !(el.parentNode && isSvgElement(el.parentNode)))
    );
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

/** How long a container's list of querying descendants is kept, in ms. */
const KEEP_FOR = 1000;

/** Each container's querying descendants, and when they were found. */
const found = new WeakMap<Element, { at: number; descendants: Element[] }>();

/**
 * The descendants querying a container, found again at most every {@link KEEP_FOR} ms: finding
 * them matches every descendant's rules, too slow to do on each frame for a large container, while
 * their boxes are taken on each frame.
 */
function descendantsOf(el: Element, queries: ((els: Element[]) => ContainerQueryText[][]) | undefined): Element[] {
  const now = performance.now();
  const kept = found.get(el);
  if (kept && now - kept.at < KEEP_FOR) return kept.descendants.filter(d => el.contains(d));
  const descendants = queryingDescendants(el, queries);
  found.set(el, { at: now, descendants });
  return descendants;
}

/**
 * A line style as Blink writes it into the config (AppendLineStyleConfig, inspector_highlight.cc:448):
 * none when absent, without a color or Blink's transparent (rgba(0, 0, 0, 0); a transparent blue is
 * kept), solid by default. The descendants are listed on the same condition (:2851).
 */
function lineStyle(style: Protocol.Overlay.LineStyle | undefined) {
  if (!style?.color || isTransparent(style.color)) return undefined;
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
  queries: ((els: Element[]) => ContainerQueryText[][]) | undefined
) {
  if (!hasBox(el)) return null;
  const containerBorder = lineStyle(config.containerBorder);
  const descendantBorder = lineStyle(config.descendantBorder);
  return {
    containerBorder: contentPath(el),
    ...(descendantBorder && {
      queryingDescendants: descendantsOf(el, queries)
        .filter(hasBox)
        .map(d => ({ descendantBorder: contentPath(d) })),
    }),
    containerQueryContainerHighlightConfig: {
      ...(containerBorder && { containerBorder }),
      ...(descendantBorder && { descendantBorder }),
    },
  };
}
