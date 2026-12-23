// The container query overlay's data, as Blink gives it to Chrome's overlay (`containerQueryInfo`,
// drawn by inspector_overlay's drawContainerQueryHighlight): BuildContainerQueryContainerInfo in
// inspector_highlight.cc.
import type { Protocol } from 'devtools-protocol';
import { isSvgElement, styleOf } from '../../../core/realm';
import { microtask, nextFrame } from '../../../core/natives';
import {
  queriesContainer,
  queryingDescendants,
  styledTest,
  type ContainerQueries,
} from '../../../core/style/container-query';
import { boxModel } from '../../dom/dom';
import { rgba, type PathCommands } from './common';
import { changes, watchTree } from './page-changes';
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

/** How long after a container's list of querying descendants was found it is looked for again, in ms. */
const KEEP_FOR = 1000;

/** The time a frame's draw may spend looking for descendants again, across all containers, in ms. */
const BUDGET = 4;

/** A search for a container's querying descendants spread over frames. */
interface Pass {
  /** The container's descendants when it started, in tree order. */
  els: Element[];
  /** The first of {@link els} not looked at yet. */
  next: number;
  styled: (el: Element) => boolean;
  /** The querying descendants found so far. */
  found: Element[];
  /** {@link changes} when it started: the page changed meanwhile when it grew since. */
  changes: number;
  /** The time it took so far, in ms. */
  took: number;
}

/** Each container's querying descendants, when they were found, and the search for them under way. */
const found = new WeakMap<
  Element,
  {
    at: number;
    /** The time the last search took, in ms. */
    took: number;
    /** When it was drawn last, and {@link frame} then. */
    seen: number;
    frame: number;
    changes: number;
    descendants: Element[];
    pass: Pass | null;
  }
>();

/**
 * Not drawn for this long, in ms, and for as many frames (its overlay hidden a while), a container's
 * list is found anew at once. The time alone would not tell a hidden overlay from a slow page: a
 * search all at once that takes longer than it would be made again on each frame, for good.
 */
const UNSEEN = 200;
const UNSEEN_FRAMES = 12;

/** The page's frames, counted from a container's draw until every list is {@link unseen}. */
let frame = 0;
let counting = false;
/** The last draw of any container. */
let last = { seen: 0, frame: 0 };

const unseen = (kept: typeof last, now: number) => now - kept.seen > UNSEEN && frame - kept.frame > UNSEEN_FRAMES;

function countFrames() {
  frame++;
  counting = !unseen(last, performance.now());
  if (counting) nextFrame(countFrames);
}

/** Notes that a container is drawn now. */
function sawAt(now: number): typeof last {
  if (!counting) nextFrame(countFrames);
  counting = true;
  return (last = { seen: now, frame });
}

/** Time spent on searches in this frame's draw, given back once it returns. */
let spent = 0;
/**
 * The step of performance.now() in a page not cross-origin isolated, in ms: a small chunk may measure
 * as none, by which the next would take thousands of elements at once.
 */
const CLOCK_STEP = 0.1;
/** Time one element takes, from the last chunk: sizes the next one. */
let perElement = 0.05;

function spend(ms: number) {
  if (!spent) microtask(() => (spent = 0));
  spent += ms || Number.MIN_VALUE;
}

/** Goes on with a search for {@link BUDGET} ms at most (and one chunk at least); true once it is done. */
function advance(container: Element, pass: Pass, queries: ContainerQueries): boolean {
  do {
    const size = Math.max(16, Math.floor((BUDGET - spent) / perElement));
    const start = performance.now();
    // Those removed since the search started are left out; those added are found by the next.
    const chunk = pass.els.slice(pass.next, pass.next + size).filter(d => container.contains(d) && pass.styled(d));
    const rules = queries(chunk);
    chunk.forEach((d, i) => queriesContainer(container, d, rules[i]) && pass.found.push(d));
    const took = performance.now() - start;
    perElement = Math.max(took, CLOCK_STEP) / Math.min(size, pass.els.length - pass.next);
    pass.next += size;
    pass.took += took;
    spend(took);
  } while (pass.next < pass.els.length && spent < BUDGET);
  return pass.next >= pass.els.length;
}

/**
 * The descendants querying a container. Finding them matches every descendant's rules, about 13 ms
 * per thousand elements: the first time all at once, so that they are drawn from the first frame
 * as in Chrome, then again once the page changed ({@link changes}), but no sooner after the last
 * search than four times what it took (a large container on a page that changes on each frame is
 * looked through a fifth of the time at most), and {@link KEEP_FOR} ms after they were found for
 * what no event tells, in chunks taking at most {@link BUDGET} ms of each
 * frame (as a body set as a container would otherwise take a long task each time), the list found
 * before being drawn until the new one is complete. A small container's search ends in the frame it
 * starts in, so it follows a change on the next frame as in Chrome. A search under way is not
 * started over on a change: the next starts once it is complete, not to be put off for good by a
 * page that changes on each frame. Their boxes are taken on each frame.
 */
function descendantsOf(el: Element, queries: ContainerQueries | undefined): Element[] {
  const kept = found.get(el);
  const now = performance.now();
  const root = el.getRootNode();
  if (root.nodeType === 9 || root.nodeType === 11) watchTree(root as Document | ShadowRoot);
  const changed = changes();
  // Shown again after a while: what was kept may be long out of date, and its search's elements gone.
  const anew = !kept || !queries || unseen(kept, now);
  const saw = sawAt(now);
  if (anew) {
    const descendants = queryingDescendants(el, queries);
    const took = performance.now() - now;
    found.set(el, { at: now + took, took, ...saw, changes: changed, descendants, pass: null });
    return descendants;
  }
  Object.assign(kept, saw);
  const since = now - kept.at;
  if (!kept.pass && ((changed !== kept.changes && since >= kept.took * 4) || since >= KEEP_FOR)) {
    const start = performance.now();
    const els = Array.from(el.querySelectorAll('*'));
    const took = performance.now() - start;
    spend(took);
    kept.pass = { els, next: 0, styled: styledTest(), found: [], changes: changed, took };
  }
  if (kept.pass && spent < BUDGET && advance(el, kept.pass, queries)) {
    kept.descendants = kept.pass.found;
    kept.changes = kept.pass.changes;
    kept.took = kept.pass.took;
    kept.pass = null;
    kept.at = performance.now();
  }
  return kept.descendants.filter(d => el.contains(d));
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
  queries: ContainerQueries | undefined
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
