// Our layers over the page (the vision deficiency mask, the overlays) in the top layer: Chrome draws
// its mask and overlays over everything the page shows, a modal dialog, a popover or a full-screen
// element included. Each layer is a manual popover, in a shadow root of its own so that its toggle
// events do not reach the page (they are not composed). The page's top-layer elements opened after
// ours go above them: ours are shown again then, by rank, and our own popovers (the panel) above
// them again, so that, as in Chrome, DevTools stays on top.
import { frames } from './frames/frames';
import { OWN_ATTRIBUTE, closestOwn, isOwn, markOwn, ownPopovers } from './nodes/nodes';
import type { ShadowRootTracker } from './nodes/shadow-roots';
import { captureTop } from '../probe/natives';
import type { TopNatives } from '../probe/types';

/**
 * The browser's own functions: the probe's (taken before the page's code and the probe's own
 * hooks, so that our listeners are not listed as the page's either), else those found when this
 * module loaded.
 */
let natives: TopNatives = captureTop();

/** The shadow roots of the frames' documents, whose popovers and dialogs the page toggles too. */
let shadowRoots: ShadowRootTracker | undefined;

/** Takes the probe's natives (undefined from an older probe) and the shadow root tracker. */
export function useTopLayerContext(top: TopNatives | undefined, tracker: ShadowRootTracker): void {
  if (top) natives = top;
  shadowRoots = tracker;
}

/** Whether the browser has popovers: without them, the layers stay where their z-index puts them. */
export const hasTopLayer = () => typeof natives.show === 'function' && typeof natives.hide === 'function';

/** The ranks of our layers, from the lowest. */
export const RANK = {
  vision: 0,
  /** The elements over the isolation resizers, which take the mouse through the layers above. */
  tools: 1,
  /** The highlight, drawn by Chrome's overlay code. */
  highlightDrawing: 3,
  /**
   * The persistent overlays, which Chrome draws after the highlight, over it (measured in Chrome
   * 159: a grid's gaps and isolation's mask cover highlightNode's boxes).
   */
  drawing: 4,
  /** The hinge and display cutout, which Chrome draws after the highlight. */
  device: 5,
  viewportSize: 6,
  /** Chrome's compositor draws its debug rects over everything the page and the overlay draw. */
  layoutShifts: 7,
  /** The scrolling performance issues, debug rects as well. */
  scrollBottlenecks: 7,
  /** Chrome's HUD draws its frame rate over its debug rects. */
  fpsMeter: 8,
} as const;

/** One of our layers: the popover, and the element holding it in the page (its shadow host). */
export interface TopLayer {
  host: HTMLElement;
  popover: HTMLElement;
  /**
   * Called once the layer's host, which the page took out, is put back: an iframe in it has a new
   * document then, which its owner fills again rather than waiting for its next draw.
   */
  onBack?: () => void;
}

/** The layers kept on top, with their ranks. */
const layers = new Map<TopLayer, number>();

const EVENTS = ['toggle', 'fullscreenchange'];

interface Listening {
  doc: Document;
  onEvent: (e: Event) => void;
  observer: MutationObserver;
  /** The shadow roots listened to: their toggle events do not reach the document. */
  roots: Set<ShadowRoot>;
  stop: () => void;
}

let listening: Listening | null = null;

const on = (target: EventTarget, listener: (e: Event) => void) => {
  for (const t of EVENTS) Reflect.apply(natives.listen, target, [t, listener, true]);
};
const off = (target: EventTarget, listener: (e: Event) => void) => {
  for (const t of EVENTS) Reflect.apply(natives.unlisten, target, [t, listener, true]);
};

const isOpen = (el: Element) => Reflect.apply(natives.matches, el, [':popover-open']) as boolean;

/** Listens to the shadow roots of the document not listened to yet. */
function listenToRoots(l: Listening) {
  for (const root of shadowRoots?.roots() ?? []) {
    if (l.roots.has(root) || root.host.ownerDocument !== l.doc || closestOwn(root.host)) continue;
    l.roots.add(root);
    on(root, l.onEvent);
  }
}

function listen(doc: Document) {
  const onEvent = (e: Event) => {
    if (e.type === 'toggle' && (e as ToggleEvent).newState !== 'open') return;
    // Ours (a full-screen panel, retargeted to its host): not put under the layers.
    if (isOwn(e.target as Node)) return;
    raise();
  };
  // Dialogs opened by the page with show() or showModal() before toggle events fired for them.
  // Also a layer the page took out of the document or moved, which is no longer shown.
  const observer = new natives.MO(records => {
    if (
      [...layers.keys()].some(l => !l.host.isConnected || (hasTopLayer() && !isOpen(l.popover))) ||
      records.some(r => r.attributeName === 'open' && (r.target as HTMLDialogElement).open)
    )
      raise();
  });
  const l: Listening = (listening = { doc, onEvent, observer, roots: new Set(), stop: () => {} });
  on(doc, onEvent);
  Reflect.apply(natives.observe, observer, [doc, { subtree: true, childList: true, attributeFilter: ['open'] }]);
  if (shadowRoots) {
    const release = shadowRoots.acquire();
    const unsubscribe = shadowRoots.onStale(() => listening === l && listenToRoots(l));
    l.stop = () => {
      unsubscribe();
      release();
    };
    listenToRoots(l);
  }
}

function unlisten() {
  const l = listening;
  if (!l) return;
  listening = null;
  off(l.doc, l.onEvent);
  for (const root of l.roots) off(root, l.onEvent);
  l.stop();
  Reflect.apply(natives.disconnect, l.observer, []);
}

/** Whether the layers were raised during this frame, and whether to raise them again at the next. */
let raised = false;
let pending = false;

/**
 * Puts our layers back on top of the top layer by rank, then our own popovers above them. At most
 * once a frame for the page's toggles, so that a page opening a popover whenever another toggles
 * cannot loop with us; at once for a layer of ours shown (`now`).
 */
function raise(now = false) {
  const { show, hide } = natives;
  if (!layers.size || !show || !hide) return;
  if (raised && !now) {
    pending = true;
    return;
  }
  if (!raised) {
    raised = true;
    Reflect.apply(natives.raf, frames.top.window, [
      () => {
        raised = false;
        if (pending) {
          pending = false;
          raise();
        }
      },
    ]);
  }
  const ranked = [...layers].sort((a, b) => a[1] - b[1]).map(([layer]) => layer);
  const back: TopLayer[] = [];
  for (const layer of ranked) {
    const { host, popover } = layer;
    // A host the page took out (`documentElement.innerHTML = ''`, a new <html>) goes back.
    if (!host.isConnected) {
      host.ownerDocument.documentElement?.append(host);
      if (host.isConnected) back.push(layer);
    }
    // Showing fails only out of the document (no <html> to put the host in).
    if (!host.isConnected) continue;
    if (isOpen(popover)) Reflect.apply(hide, popover, []);
    Reflect.apply(show, popover, []);
  }
  for (const el of ownPopovers) {
    if (!isOpen(el)) continue;
    Reflect.apply(hide, el, []);
    Reflect.apply(show, el, []);
  }
  // Once every layer is back in its place.
  for (const layer of back) layer.onBack?.();
}

/**
 * Wraps `popover` (made a manual popover) in a new shadow host of `doc` named `name`, laid out as
 * nothing. The page's styles reach the host alone: of what it gives the popover, the popover's own
 * style undoes the inherited properties, and the host's undoes its zoom. Not in the page yet.
 */
export function createTopLayer(
  doc: Document,
  popover: HTMLElement,
  name: string,
  mode: ShadowRootMode = 'open'
): TopLayer {
  const set = (el: Element, attr: string, value: string) => Reflect.apply(natives.setAttr, el, [attr, value]);
  const host = doc.createElement('div');
  markOwn(host);
  set(host, OWN_ATTRIBUTE, name);
  set(host, 'aria-hidden', 'true');
  host.style.cssText = 'display:contents!important;zoom:1!important';
  // The browser's attachShadow: the page's (or the probe's hook) would see the root.
  const root = Reflect.apply(natives.attach, host, [{ mode }]) as ShadowRoot;
  if (hasTopLayer()) set(popover, 'popover', 'manual');
  root.append(popover);
  return { host, popover };
}

/**
 * Puts `layer` in the page, after the page's own nodes, and keeps it on top of the page's top
 * layer at `rank`, until {@link dropTopLayer}.
 */
export function keepOnTop(layer: TopLayer, rank: number): void {
  // Already there: nothing to do, as on every frame an overlay is drawn.
  if (layers.get(layer) === rank && layer.host.isConnected && (!hasTopLayer() || isOpen(layer.popover))) return;
  const doc = layer.host.ownerDocument;
  // No root (the page took it out): raise() below leaves the layer out until it is back.
  if (!layer.host.isConnected) doc.documentElement?.append(layer.host);
  layers.set(layer, rank);
  if (listening && listening.doc !== doc) unlisten();
  if (!listening && hasTopLayer()) listen(doc);
  raise(true);
}

/** Takes `layer` out of the page and stops keeping it on top. */
export function dropTopLayer(layer: TopLayer): void {
  layers.delete(layer);
  layer.host.remove();
  if (!layers.size) unlisten();
}

/**
 * Undoes the zoom of the page's root on `popover`, which inherits it though it is in the top layer:
 * its own zoom becomes 1 over the root's. Called on each draw, as the page may change the root's.
 */
/** The zoom each layer was given last. */
const unzoomed = new WeakMap<HTMLElement, string>();

export function unzoom(popover: HTMLElement): void {
  const root = popover.ownerDocument.documentElement as (HTMLElement & { currentCSSZoom?: number }) | null;
  const zoom = root?.currentCSSZoom ?? 1;
  const value = String(1 / (zoom > 0 ? zoom : 1));
  // Against what was written last, not what the style reads back (rounded): no write each frame.
  if (unzoomed.get(popover) === value) return;
  unzoomed.set(popover, value);
  popover.style.setProperty('zoom', value, 'important');
}

/**
 * The browser's popover style undone on a layer, inline and important so that the page's styles
 * do not apply either: fixed over the whole viewport, transparent, letting every event through.
 */
export const LAYER_STYLE = (zIndex: number) =>
  `all:initial!important;display:block!important;position:fixed!important;inset:0!important;
  width:auto!important;height:auto!important;max-width:none!important;max-height:none!important;
  margin:0!important;padding:0!important;border:0!important;overflow:visible!important;
  background:transparent!important;pointer-events:none!important;z-index:${zIndex}!important`;

/** The clip-path each element was given last, as written. */
const clipped = new WeakMap<HTMLElement, string>();

/** Sets an element of ours' clip-path, inline and important as the rest of its style; none for ''. */
export function clipTo(el: HTMLElement, path: string): void {
  const value = path || 'none';
  // Against what was written last, not what the style reads back (serialized otherwise: numbers,
  // spaces): no write each frame.
  if (clipped.get(el) === value) return;
  clipped.set(el, value);
  el.style.setProperty('clip-path', value, 'important');
}

/**
 * A div layer of ours named `name`, kept on top at `rank` while shown: made on the first
 * {@link OwnLayer.show}, put back when the page took it out, gone on {@link OwnLayer.remove}.
 */
export class OwnLayer {
  private layer: TopLayer | null = null;
  private readonly name: string;
  private readonly rank: number;
  private readonly style: string;

  constructor(name: string, rank: number, style: string) {
    this.name = name;
    this.rank = rank;
    this.style = style;
  }

  /** Whether it is in the page. */
  get shown(): boolean {
    return !!this.layer?.host.isConnected && this.layer.popover.parentNode === this.layer.host.shadowRoot;
  }

  /** The layer's element, in the page and on top. */
  show(): HTMLDivElement {
    if (!this.layer) {
      // In the top page, over which the overlays are drawn.
      const doc = frames.top.document;
      const div = doc.createElement('div');
      markOwn(div);
      div.style.cssText = this.style;
      this.layer = createTopLayer(doc, div, this.name);
    }
    const { host, popover } = this.layer;
    if (popover.parentNode !== host.shadowRoot) host.shadowRoot?.append(popover);
    keepOnTop(this.layer, this.rank);
    unzoom(popover);
    clipTo(popover, this.clipPath);
    return popover as HTMLDivElement;
  }

  private clipPath = '';

  /** Clips the layer to `path` (a CSS clip-path; none for ''), now and whenever it is shown. */
  clip(path: string): void {
    this.clipPath = path;
    if (this.layer) clipTo(this.layer.popover, path);
  }

  remove(): void {
    if (this.layer) dropTopLayer(this.layer);
    this.layer = null;
  }
}
