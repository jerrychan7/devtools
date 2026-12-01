// The Rendering panel's "Layout shift regions": Chrome's compositor flashes, in blue, where the
// top document's layout shifted (LayoutShiftTracker::SendLayoutShiftRectsToHud; an iframe's shifts
// are not shown, measured in Chrome 159: its frame view has no root layer to reach the HUD by).
// The page has the shifts
// as `layout-shift` performance entries, with up to five of the shifted nodes' rects: an
// approximation of the region Chrome draws, which covers every shifted node.
import { frames } from '../../../core/frames/frames';
import { rectQuad } from '../../../core/frames/geometry';
import { LAYER_STYLE, OwnLayer, RANK } from '../../../core/top-layer';
import { nextFrame } from '../../../core/natives';

/** Chrome's DebugColors::kFadeSteps: a shift shows for that many frames, fading out. */
const FADE_STEPS = 50;
/** The fill's alpha at the first step, out of 255 (DebugColors::LayoutShiftRectFillColor). */
const FILL_ALPHA = 60;

const SVG = 'http://www.w3.org/2000/svg';

interface LayoutShiftSource {
  previousRect: DOMRectReadOnly;
  currentRect: DOMRectReadOnly;
}
interface LayoutShift extends PerformanceEntry {
  hadRecentInput: boolean;
  sources: readonly LayoutShiftSource[];
}

/** Whether this browser gives layout-shift entries (Chromium's do). */
export const layoutShiftsObservable = () =>
  typeof PerformanceObserver === 'function' && (PerformanceObserver.supportedEntryTypes ?? []).includes('layout-shift');

/** Shows and hides the layout shift regions, over the page in a layer of ours. */
export function layoutShiftRegions(zIndex: number) {
  const layer = new OwnLayer('overlay-layout-shifts', RANK.layoutShifts, LAYER_STYLE(zIndex));
  let observer: PerformanceObserver | null = null;
  /** The shifts showing, with their step: drawn at it, then one less each frame, gone at 0. */
  const shown = new Map<SVGSVGElement, number>();
  /** Cancels the next frame's fade, while shifts show. */
  let cancelFade: (() => void) | null = null;

  /** Fills a shift at `step`, and counts the frame it shows for. */
  const paint = (svg: SVGSVGElement, step: number) => {
    // Integer arithmetic, as Chrome's FadedBlue.
    const alpha = Math.trunc((step * FILL_ALPHA) / FADE_STEPS) / 255;
    svg.firstElementChild?.setAttribute('fill', `rgba(0,0,255,${alpha})`);
    shown.set(svg, step - 1);
  };

  const fade = () => {
    cancelFade = null;
    for (const [svg, step] of shown) {
      if (step > 0) {
        paint(svg, step);
        continue;
      }
      svg.remove();
      shown.delete(svg);
    }
    // The layer stays while the switch is on, empty between shifts, as Chrome's HUD does.
    // By the browser's own requestAnimationFrame: the page's wrappers (zone.js) do not see the loop.
    if (shown.size) cancelFade = nextFrame(fade);
  };

  /** Draws a shift's rects, in the top viewport: their union, as Chrome's region. */
  const draw = (quads: number[][]) => {
    const root = layer.show();
    const doc = root.ownerDocument;
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;overflow:visible');
    const path = doc.createElementNS(SVG, 'path');
    // Nonzero fill of rects all wound the same way: overlaps are filled once.
    path.setAttribute(
      'd',
      quads.map(q => `M${q[0]},${q[1]}L${q[2]},${q[3]}L${q[4]},${q[5]}L${q[6]},${q[7]}Z`).join('')
    );
    svg.append(path);
    root.append(svg);
    // At the first step in the next frame, as Chrome's; the others showing go on fading.
    paint(svg, FADE_STEPS);
    cancelFade ??= nextFrame(fade);
  };

  /** Draws each shift of the top document's, but those right after input, as Chrome. */
  const onShifts = (list: PerformanceObserverEntryList) => {
    for (const entry of list.getEntries() as LayoutShift[]) {
      if (entry.hadRecentInput || !entry.sources?.length) continue;
      const quads: number[][] = [];
      for (const { previousRect: was, currentRect: now } of entry.sources)
        for (const r of [was, now])
          if (r.width && r.height) quads.push(rectQuad({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
      if (quads.length) draw(quads);
    }
  };

  const hide = () => {
    observer?.disconnect();
    observer = null;
    cancelFade?.();
    cancelFade = null;
    shown.clear();
    layer.remove();
  };

  return (show: boolean) => {
    if (!show) return hide();
    if (observer) return;
    // The top page's realm: the agent may run in another one (an isolated world's).
    const win = frames.top.window as Window & typeof globalThis;
    observer = new win.PerformanceObserver(onShifts);
    observer.observe({ type: 'layout-shift' });
  };
}
