// The overlays' drawing layer: Chrome's own overlay drawing code (inspector_overlay, shipped as
// inspector-overlay.js: inspector-overlay/README.md), run in an iframe of its own over the page,
// which the overlay tells what to draw in the format Blink tells Chrome's (highlights/).
import { OWN_ATTRIBUTE, markOwn } from '../../core/nodes/nodes';

/** What inspector-overlay.js exports. */
export interface InspectorOverlayModule {
  /** Runs the package in `win`, which then has its `dispatch`. */
  install(win: Window): void;
}

/** Loads inspector-overlay.js, on the first overlay it draws. @internal */
export type InspectorOverlayLoader = () => Promise<InspectorOverlayModule>;

/** A call to the package's dispatch: the name of a method of its overlay, and its argument. */
export type DrawCall = [name: string, argument: unknown];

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

/** Chrome's platform names, which the package styles its labels by. */
function platform(): string {
  const name = navigator.platform;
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
const FRAME_STYLE = (zIndex: number) =>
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
    'pointer-events': 'none',
    'z-index': String(zIndex),
  })
    .map(([property, value]) => `${property}:${value}!important`)
    .join(';');

/**
 * Chrome's persistent overlay in an iframe over the top page: `draw` gives each frame's calls, which
 * it makes after a reset to the viewport, only when they or the viewport changed. The iframe is
 * there while something is drawn; made again when the page moved or removed it.
 */
export class OverlayDrawing {
  private frame: HTMLIFrameElement | null = null;
  private module: InspectorOverlayModule | null = null;
  private loading: Promise<void> | null = null;
  /** When loading last failed: tried again a while after, not on every frame. */
  private failed = -Infinity;
  private pending: DrawCall[] = [];
  private drawn = '';

  private readonly load: InspectorOverlayLoader | undefined;
  private readonly zIndex: number;
  /** The iframe's OWN_ATTRIBUTE. */
  private readonly name: string;
  /** Whether the iframe goes over the highlight's layer (the highlight's own grid), not under. */
  private readonly above: boolean;

  constructor(load: InspectorOverlayLoader | undefined, zIndex: number, name: string, above = false) {
    this.load = load;
    this.zIndex = zIndex;
    this.name = name;
    this.above = above;
  }

  /** Draws `calls` in place of what was drawn; none removes the iframe. */
  draw(calls: DrawCall[]) {
    this.pending = calls;
    if (!calls.length) {
      this.frame?.remove();
      this.frame = null;
      this.drawn = '';
      drawnBy.delete(this);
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
    const frame = this.frame ?? document.createElement('iframe');
    if (!frame.isConnected) {
      frame.setAttribute(OWN_ATTRIBUTE, this.name);
      markOwn(frame);
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.inert = true;
      frame.style.cssText = FRAME_STYLE(this.zIndex);
      // After the page's own iframes, which keep their indexes in `frames`, and before the
      // highlight's layer, which goes above it at the same z-index.
      // The highlight's grid goes last, over the highlight's layer, as Chrome draws it after the boxes.
      const root = document.documentElement;
      root.insertBefore(frame, this.above ? null : root.querySelector(`:scope > [${OWN_ATTRIBUTE}="overlay"]`));
      this.frame = frame;
      this.drawn = '';
    }
    const win = frame.contentWindow;
    if (!win) return null;
    // A new document each time the iframe is inserted again: the package goes in anew.
    if (!('dispatch' in win)) {
      module.install(win);
      Object.assign(win, { InspectorOverlayHost: { send() {} } });
      const dispatch = Reflect.get(win, 'dispatch') as Dispatch;
      dispatch(['setPlatform', platform()]);
      dispatch(['setOverlay', 'persistent']);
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
      this.frame?.remove();
      this.frame = null;
      drawnBy.delete(this);
      this.module = null;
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
    drawnBy.set(this, this.pending);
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
