// The overlays' drawing layer: Chrome's own overlay drawing code (inspector_overlay, shipped as
// inspector-overlay.js: inspector-overlay/README.md), run in an iframe of its own over the page,
// which the overlay tells what to draw in the format Blink tells Chrome's (highlights/).
import { markOwn } from '../../core/nodes/nodes';
import { clipTo, createTopLayer, dropTopLayer, keepOnTop, unzoom, type TopLayer } from '../../core/top-layer';

/** What inspector-overlay.js exports. */
export interface InspectorOverlayModule {
  /** Runs the package in `win`, which then has its `dispatch`. */
  install(win: Window): void;
}

/** Loads inspector-overlay.js, on the first overlay it draws. @internal */
export type InspectorOverlayLoader = () => Promise<InspectorOverlayModule>;

/** A call to the package's dispatch: the name of a method of its overlay, and its argument. */
export type DrawCall = [name: string, argument: unknown];

/** The package's overlays we draw with (main.ts's names). */
type OverlayName = 'persistent' | 'highlight' | 'windowControlsOverlay' | 'viewportSize' | 'screenshot';

type Dispatch = (message: unknown[]) => void;

/** How long after a failed load to try again, in ms. */
const RETRY_AFTER = 3000;

/** What each session's layer drew last, by layer, in the order they last drew. */
const drawnBy = new Map<object, DrawCall[]>();

/**
 * The calls the layer that drew last still shows (none once every iframe is gone), for the tests'
 * bundle to expose: each session has a layer of its own. @internal
 */
export const drawnCalls = (): DrawCall[] => [...drawnBy.values()].pop() ?? [];

/**
 * Chrome's platform names, which the package styles its labels by: Chrome's is the one it was
 * built for (inspector_overlay_agent.cc), so it is read from the navigator of `win`, the iframe's
 * own, which an emulated user agent (Emulation.setUserAgentOverride) does not change as it does
 * the page's.
 */
function platform(win: Window): string {
  const name = win.navigator.platform;
  if (/^Mac|iPhone|iPad/.test(name)) return 'mac';
  if (name.startsWith('Win')) return 'windows';
  if (/Linux|Android|CrOS/.test(name)) return 'linux';
  return 'other';
}

/**
 * Every property that could hide, move, resize or tint the iframe, set inline and important: that
 * beats the page's style sheets, `!important` and `@layer` ones included. `color-scheme` keeps the
 * iframe transparent where the page's is dark (an iframe whose document's color scheme differs
 * from its own gets an opaque background).
 */
const FRAME_STYLE = (zIndex: number, takesInput: boolean) =>
  Object.entries({
    all: 'initial',
    display: 'block',
    position: 'fixed',
    inset: '0',
    width: '100%',
    height: '100%',
    'min-width': '0',
    'min-height': '0',
    'max-width': 'none',
    'max-height': 'none',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
    'color-scheme': 'normal',
    opacity: '1',
    visibility: 'visible',
    transform: 'none',
    filter: 'none',
    'clip-path': 'none',
    mask: 'none',
    zoom: '1',
    'pointer-events': takesInput ? 'auto' : 'none',
    overflow: 'visible',
    'z-index': String(zIndex),
  })
    .map(([property, value]) => `${property}:${value}!important`)
    .join(';');

/**
 * Chrome's persistent overlay in an iframe over the top page, in the top layer at its rank
 * (top-layer.ts): `draw` gives each frame's calls, which it makes after a reset to the viewport,
 * only when they or the viewport changed. The iframe is there while something is drawn; put back
 * when the page moved or removed it.
 */
export class OverlayDrawing {
  private frame: HTMLIFrameElement | null = null;
  private layer: TopLayer | null = null;
  private module: InspectorOverlayModule | null = null;
  private loading: Promise<void> | null = null;
  /** When loading last failed: tried again a while after, not on every frame. */
  private failed = -Infinity;
  private pending: DrawCall[] = [];
  private drawn = '';

  private readonly load: InspectorOverlayLoader | undefined;
  private readonly zIndex: number;
  /** The layer's OWN_ATTRIBUTE. */
  private readonly name: string;
  /** Its rank in the top layer (top-layer.ts's RANK). */
  private readonly rank: number;
  /**
   * Which of the package's overlays draws: the persistent one, the highlight's, which also
   * draws a highlight's flex parts (drawHighlight) and passes the persistent calls on, or the
   * window controls overlay's title bar, or the viewport size's label, or the area screenshot's
   * box, which it draws on the input it takes.
   */
  private readonly overlay: OverlayName;
  /**
   * What the package sends Chrome's backend (`InspectorOverlayHost.send`): an isolated element
   * resized, the area of a screenshot.
   */
  private readonly onMessage: (message: unknown) => void;
  /**
   * Whether the iframe takes the browser's own mouse, as the area screenshot's page does: over the
   * whole page, it has every press, the page's iframes' included.
   */
  private readonly takesInput: boolean;

  constructor(
    load: InspectorOverlayLoader | undefined,
    zIndex: number,
    name: string,
    rank: number,
    overlay: OverlayName = 'persistent',
    onMessage: (message: unknown) => void = () => {},
    takesInput = false
  ) {
    this.takesInput = takesInput;
    this.load = load;
    this.zIndex = zIndex;
    this.name = name;
    this.rank = rank;
    this.overlay = overlay;
    this.onMessage = onMessage;
  }

  /**
   * The window the package draws in, once installed: its listeners (the isolation resizers') are
   * on its document, which input is handed to (isolation-input.ts).
   */
  get overlayWindow(): Window | null {
    const win = this.layer && this.frame?.contentWindow;
    return win && 'dispatch' in win ? win : null;
  }

  private clipPath = '';

  /** Clips the iframe to `path` (a CSS clip-path; none for ''), now and whenever it is put back. */
  clip(path: string) {
    this.clipPath = path;
    if (this.frame) clipTo(this.frame, path);
  }

  /**
   * Installs the package anew in the iframe, at the next draw: what it kept of earlier draws goes
   * (the isolation resizers' paths, which it keeps by index and never drops otherwise).
   */
  restart() {
    this.removeFrame();
    this.drawn = '';
  }

  /** Takes the iframe out. */
  private removeFrame() {
    if (this.layer) dropTopLayer(this.layer);
    this.layer = null;
    this.frame = null;
    drawnBy.delete(this);
  }

  /**
   * Draws `calls` in place of what was drawn; none removes the iframe, unless `keep`: then an
   * iframe there is kept and drawn empty, for the next calls not to load the page anew (a hover
   * going from a grid to another element and back).
   */
  draw(calls: DrawCall[], keep = false) {
    this.pending = calls;
    if (!calls.length && (!keep || !this.frame)) {
      this.removeFrame();
      this.drawn = '';
      return;
    }
    if (this.module) this.render(this.module);
    else this.loadModule();
  }

  private loadModule() {
    if (this.loading || !this.load || performance.now() - this.failed < RETRY_AFTER) return;
    this.loading = this.load().then(
      module => {
        this.module = module;
        if (this.pending.length) this.render(module);
      },
      // Not to be had (the bundle's URL unknown, the file blocked or not served): nothing is
      // drawn, and the next draw after a while tries again.
      () => {
        this.loading = null;
        this.failed = performance.now();
      }
    );
  }

  /** The package's dispatch in a connected iframe of its own, installed there if not yet. */
  private dispatcher(module: InspectorOverlayModule): Dispatch | null {
    let frame = this.frame;
    if (!frame || !this.layer) {
      frame = document.createElement('iframe');
      markOwn(frame);
      frame.tabIndex = -1;
      frame.inert = !this.takesInput;
      frame.style.cssText = FRAME_STYLE(this.zIndex, this.takesInput);
      const layer = createTopLayer(document, frame, this.name);
      // Put back by the top layer: drawn again now, not at the next draw, which a layer drawn on
      // events (a hover, the title bar) gets only at the next scroll or resize.
      layer.onBack = () => {
        if (this.module && this.layer === layer) this.render(this.module);
      };
      this.layer = layer;
      this.frame = frame;
    }
    const { host } = this.layer;
    // Taken out of its shadow root, or the host out of the page: put back, as a new document.
    if (frame.parentNode !== host.shadowRoot) host.shadowRoot?.append(frame);
    // The host goes after the page's own iframes, which keep their indexes in `frames`.
    keepOnTop(this.layer, this.rank);
    unzoom(frame);
    clipTo(frame, this.clipPath);
    const win = frame.contentWindow;
    if (!win) return null;
    // A new document each time the iframe is inserted again: the package goes in anew.
    if (!('dispatch' in win)) {
      module.install(win);
      const onMessage = this.onMessage;
      Object.assign(win, { InspectorOverlayHost: { send: (message: unknown) => onMessage(message) } });
      const dispatch = Reflect.get(win, 'dispatch') as Dispatch;
      dispatch(['setPlatform', platform(win)]);
      dispatch(['setOverlay', this.overlay]);
      this.drawn = '';
    }
    return Reflect.get(win, 'dispatch') as Dispatch;
  }

  private render(module: InspectorOverlayModule) {
    let dispatch: Dispatch | null;
    try {
      dispatch = this.dispatcher(module);
    } catch {
      // The package would not install (a global it needs is gone, say): tried again a while
      // after, as a failed load is, rather than on every frame.
      // The iframe goes too: half installed, it would not be installed again.
      this.removeFrame();
      this.module = null;
      // The load that gave the module is over: the next draw after a while loads it again.
      this.loading = null;
      this.failed = performance.now();
      return;
    }
    const win = this.frame?.contentWindow;
    if (!dispatch || !win) return;
    const viewport = { width: win.innerWidth, height: win.innerHeight };
    const key = JSON.stringify([viewport, devicePixelRatio, this.pending]);
    if (key === this.drawn) return;
    this.drawn = key;
    drawnBy.delete(this);
    // A layer kept drawn empty (a hover over an element with nothing to draw) has no calls to tell.
    if (this.pending.length) drawnBy.set(this, this.pending);
    const reset = {
      viewportSize: viewport,
      viewportSizeForMediaQueries: viewport,
      deviceScaleFactor: devicePixelRatio,
      pageScaleFactor: 1,
      pageZoomFactor: 1,
      emulationScaleFactor: 1,
      scrollX,
      scrollY,
    };
    for (const message of [['reset', reset], ...this.pending]) {
      // One that the package cannot draw does not keep the others from being drawn.
      try {
        // A copy: the package takes the name off the array it is given.
        dispatch([...message]);
      } catch {}
    }
  }
}
