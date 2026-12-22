// The Rendering panel's "Frame rendering stats", simplified: Chrome's compositor draws, in the top
// left corner, the frame rate and a graph of the last 180 frames (HeadsUpDisplayLayerImpl::
// DrawFrameThroughputDisplay), then the GPU raster status and memory, which the page cannot know.
// The page sees its frames through requestAnimationFrame only: a frame is counted as presented
// when a callback runs, as dropped for each refresh interval a callback missed. Chrome counts the
// compositor's frames, so an idle page reads near 0 fps there and at the refresh rate here.
import { LAYER_STYLE, OwnLayer, RANK } from '../../../core/top-layer';
import { listenNative, nextFrame } from '../../../core/natives';

/** FrameSorter's ring buffer: the frames the graph and the rate are of. */
const HISTORY = 180;
// DrawFrameThroughputDisplay's layout, in CSS px.
const PADDING = 4;
const GAP = 6;
const TITLE_FONT = 13;
const FONT = 12;
const GRAPH_HEIGHT = 40;
const WIDTH = HISTORY + 4 * PADDING;
const HEIGHT = TITLE_FONT + FONT + GRAPH_HEIGHT + 6 * PADDING + 2;
/** How many gaps the refresh interval is estimated from. */
const GAPS = 60;
/** How often the rate's text changes, in ms ("so text is readable"). */
const TEXT_EVERY = 250;
// DebugColors.
const BACKGROUND = 'rgba(0,0,0,0.851)';
const TITLE = 'rgb(232,232,232)';
const TEXT = 'rgb(0,255,0)';
const SEPARATOR = 'rgba(0,255,0,0.25)';
const PRESENTED = 'rgba(174,221,255,0.749)';
const DROPPED = 'rgb(202,91,29)';

/** Shows and hides the frame rate meter, in the top left corner in a layer of ours. */
export function fpsMeter(zIndex: number) {
  const layer = new OwnLayer('overlay-fps-meter', RANK.fpsMeter, LAYER_STYLE(zIndex));
  /** The last frames, oldest first: whether each was presented. */
  let history: boolean[] = [];
  /** The last gaps between callbacks, in ms. */
  let gaps: number[] = [];
  /**
   * The refresh interval, in ms: the lower quartile of the last gaps, which a stray short gap does
   * not move and dropped frames do not, until most frames are dropped.
   */
  let interval = 0;
  let last = 0;
  let textAt = -Infinity;
  let text = 'n/a';
  /** Cancels the next frame's tick, while the meter is shown. */
  let cancelTick: (() => void) | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let visibility: AbortController | null = null;

  const draw = (canvas: HTMLCanvasElement) => {
    const ratio = canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    const width = Math.round(WIDTH * ratio);
    const height = Math.round(HEIGHT * ratio);
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, WIDTH, HEIGHT);
    g.fillStyle = BACKGROUND;
    g.fillRect(0, 0, WIDTH, HEIGHT);
    const titleBottom = PADDING + TITLE_FONT;
    const textBottom = titleBottom + 2 * PADDING + FONT;
    const graphTop = textBottom + 2 * PADDING;
    g.font = `${TITLE_FONT}px sans-serif`;
    g.textAlign = 'left';
    g.fillStyle = TITLE;
    g.fillText('Frame Rate', PADDING, titleBottom);
    g.font = `${FONT}px sans-serif`;
    g.textAlign = 'right';
    g.fillStyle = TEXT;
    g.fillText(text, PADDING + HISTORY + GAP + 2, textBottom);
    g.lineWidth = 1;
    g.strokeStyle = SEPARATOR;
    g.beginPath();
    for (const y of [graphTop - 1, graphTop + GRAPH_HEIGHT]) {
      g.moveTo(PADDING, y + 0.5);
      g.lineTo(PADDING + HISTORY, y + 0.5);
    }
    g.stroke();
    // The newest frame at the right.
    const offset = HISTORY - history.length;
    for (const presented of [true, false]) {
      g.strokeStyle = presented ? PRESENTED : DROPPED;
      g.beginPath();
      history.forEach((p, i) => {
        if (p !== presented) return;
        const x = PADDING + offset + i + 0.5;
        g.moveTo(x, graphTop);
        g.lineTo(x, graphTop + GRAPH_HEIGHT);
      });
      g.stroke();
    }
  };

  const tick = (now: number) => {
    // By the browser's own requestAnimationFrame: the page's wrappers (zone.js) do not see the loop.
    cancelTick = nextFrame(tick);
    if (last) {
      const gap = now - last;
      if (gap > 0) {
        gaps = [...gaps.slice(1 - GAPS), gap];
        interval = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 4)] ?? gap;
      }
      const missed = interval ? Math.max(0, Math.round(gap / interval) - 1) : 0;
      for (let i = 0; i < Math.min(missed, HISTORY); i++) history.push(false);
    }
    last = now;
    history.push(true);
    if (history.length > HISTORY) history = history.slice(-HISTORY);
    if (now - textAt > TEXT_EVERY && interval) {
      textAt = now;
      // FrameSorter::GetAverageThroughput: the presented share of the whole buffer, truncated.
      const throughput = Math.trunc((100 * history.filter(p => p).length) / HISTORY);
      text = `${(throughput / (100 * (interval / 1000))).toFixed(1).padStart(5)} fps`;
    }
    // Put back if the page took the layer out.
    const root = layer.show();
    if (!canvas) return;
    if (canvas.parentNode !== root) root.replaceChildren(canvas);
    draw(canvas);
  };

  return (show: boolean) => {
    if (!show) {
      cancelTick?.();
      cancelTick = null;
      history = [];
      gaps = [];
      interval = 0;
      last = 0;
      visibility?.abort();
      visibility = null;
      textAt = -Infinity;
      text = 'n/a';
      canvas = null;
      layer.remove();
      return;
    }
    if (cancelTick) return;
    const root = layer.show();
    canvas = root.ownerDocument.createElement('canvas');
    canvas.setAttribute('style', `position:absolute;left:0;top:0;width:${WIDTH}px;height:${HEIGHT}px`);
    root.replaceChildren(canvas);
    draw(canvas);
    cancelTick = nextFrame(tick);
    // A hidden page has no frames, Chrome's none either: the time hidden is not counted as dropped.
    visibility = new AbortController();
    listenNative(
      root.ownerDocument,
      'visibilitychange',
      () => {
        last = 0;
      },
      { signal: visibility.signal }
    );
  };
}
