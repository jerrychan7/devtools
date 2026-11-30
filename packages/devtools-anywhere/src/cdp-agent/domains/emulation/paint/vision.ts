// Vision deficiencies: Chrome filters the whole page with an SVG filter outside the DOM. We put a
// transparent mask in the top layer whose backdrop-filter is that filter, so the page's own
// `filter` on <html> stays and getComputedStyle sees nothing of ours.
import { frames } from '../../../core/frames/frames';
import {
  RANK,
  createTopLayer,
  dropTopLayer,
  keepOnTop,
  useTopLayerContext,
  type TopLayer,
} from '../../../core/top-layer';
import type { ShadowRootTracker } from '../../../core/nodes/shadow-roots';
import { captureTop } from '../../../probe/natives';
import type { TopNatives } from '../../../probe/types';

/** The SVG filters Chrome puts on the page for each vision deficiency. */
export const VISION: Record<string, string> = {
  blurredVision: '<feGaussianBlur stdDeviation="2"/>',
  reducedContrast:
    '<feComponentTransfer><feFuncR type="gamma" offset="0.5"/><feFuncG type="gamma" offset="0.5"/><feFuncB type="gamma" offset="0.5"/></feComponentTransfer>',
  achromatopsia: matrix('0.213 0.715 0.072 0.213 0.715 0.072 0.213 0.715 0.072'),
  deuteranopia: matrix('0.367 0.861 -0.228 0.280 0.673 0.047 -0.012 0.043 0.969'),
  protanopia: matrix('0.152 1.053 -0.205 0.115 0.786 0.099 -0.004 -0.048 1.052'),
  tritanopia: matrix('1.256 -0.077 -0.179 -0.078 0.931 0.148 0.005 0.691 0.304'),
};

/** A color matrix filter from its 3×3 RGB part, alpha kept. */
function matrix(rgb: string): string {
  const v = rgb.split(' ');
  const row = (i: number) => `${v.slice(i * 3, i * 3 + 3).join(' ')} 0 0`;
  return `<feColorMatrix values="${row(0)} ${row(1)} ${row(2)} 0 0 0 1 0"/>`;
}

/**
 * The browser's own functions: the probe's (taken before the page's code and the probe's own
 * hooks), else those found when this module loaded.
 */
let natives: TopNatives = captureTop();

/** Takes the probe's natives (undefined from an older probe) and the shadow root tracker. */
export function useVisionContext(top: TopNatives | undefined, tracker: ShadowRootTracker): void {
  if (top) natives = top;
  useTopLayerContext(top, tracker);
}

/**
 * The mask's popover style: the browser's popover style undone, over the whole viewport, letting
 * every event through. The host is laid out as nothing (top-layer.ts).
 */
const MASK_STYLE = `
div {
  all: initial; position: fixed; inset: 0; width: auto; height: auto; margin: 0; padding: 0; border: 0;
  overflow: visible; background: transparent; pointer-events: none; display: block;
}`;

interface Mask {
  doc: Document;
  layer: TopLayer;
  style: HTMLStyleElement;
}

let current: Mask | null = null;

/** The vision deficiency emulated, if any. */
let emulated: string | null = null;

/** `type`'s filter as a CSS url(), its blur scaled by `scale` (that of an image of the page). */
function filterUrl(type: string, scale = 1): string {
  const filter = (VISION[type] ?? '').replace('stdDeviation="2"', `stdDeviation="${2 * scale}"`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><filter id="f">${filter}</filter></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}#f")`;
}

/**
 * The CSS filter of the vision deficiency emulated, if any, for an image of the page drawn at
 * `scale` image pixels per CSS pixel: screenshots apply it too, as Chrome's do.
 */
export const visionFilter = (scale: number) => (emulated ? filterUrl(emulated, scale) : null);

function create(doc: Document): Mask {
  // The mask lives in a shadow root (top-layer.ts): the page does not see its toggle events.
  const set = (el: Element, name: string, value: string) => Reflect.apply(natives.setAttr, el, [name, value]);
  const mask = doc.createElement('div');
  // Closed: the page is not to reach the mask (the overlays' are open, for the tests).
  const layer = createTopLayer(doc, mask, 'vision', 'closed');
  set(layer.host, 'inert', '');
  const root = layer.popover.parentNode as ShadowRoot;
  const style = doc.createElement('style');
  const css = doc.createElement('style');
  css.textContent = MASK_STYLE;
  root.prepend(css, style);
  return { doc, layer, style };
}

/** Filters the top document with `type`'s filter, or stops ('none' or an unknown type). */
export function setVision(type: string): void {
  const filter = VISION[type];
  if (!filter) {
    emulated = null;
    if (!current) return;
    dropTopLayer(current.layer);
    current = null;
    return;
  }
  const doc = frames.top.document;
  if (current && current.doc !== doc) setVision('none');
  if (!current) current = create(doc);
  const url = filterUrl(type);
  emulated = type;
  current.style.textContent = `div { backdrop-filter: ${url}; -webkit-backdrop-filter: ${url}; }`;
  keepOnTop(current.layer, RANK.vision);
}
