// The area screenshot's tool (Overlay.setInspectMode's captureAreaScreenshot), as Chrome's
// ScreenshotTool (inspect_tools.cc): Chrome's overlay page `screenshot` takes the mouse, draws the
// area dragged, and sends it on the release, when 5px or more either way; Blink makes it the
// page's (Overlay.screenshotRequested), and the frontend takes the screenshot with it as the clip.
// The tool stays till another mode. What reaches the page, measured in Chrome 159: nothing of a
// press, the left button's drag or a release; moves without the left button held, the wheel and
// the keys, but Escape pressed during a drag, which cancels it.
//
// The same page draws ours, in the drawing layer's iframe (drawing.ts), which takes the browser's
// own mouse there: over the whole viewport, it has the presses over the page's iframes too, and
// the page none of its moves or wheel events (docs/limitations.md). Input's mouse events (Input.dispatchMouseEvent)
// are handed to it, and the keys as to every tool (tool-keys.ts).
import type { Protocol } from 'devtools-protocol';
import { realmOf } from '../../../core/realm';
import { RANK } from '../../../core/top-layer';
import { OverlayDrawing, type InspectorOverlayLoader } from '../drawing';
import type { MouseInput } from './isolation-input';

const BUTTON: Record<string, number> = { left: 0, middle: 1, right: 2, back: 3, forward: 4 };

/** Each session's tool. Never removed: a session lives as long as the page. */
const tools = new Set<AreaScreenshot>();

/** Hands Input.dispatchMouseEvent's event to the area screenshot's tool on: whether it took it. */
export function screenshotTakesMouse(p: MouseInput & { buttons?: number | undefined }): boolean {
  let taken = false;
  for (const tool of tools) taken = tool.mouse(p) || taken;
  return taken;
}

/** One session's area screenshot tool. */
export class AreaScreenshot {
  private readonly drawing: OverlayDrawing;
  private on = false;
  /**
   * The overlay's window a press was taken in, till its release: the left button's moves are its.
   * Put back as a new document (drawing.ts), the overlay has no drag going.
   */
  private pressed: Window | null = null;
  private readonly requested: (viewport: Protocol.Page.Viewport) => void;

  /** `requested`: the area of a drag. */
  constructor(
    load: InspectorOverlayLoader | undefined,
    zIndex: number,
    requested: (viewport: Protocol.Page.Viewport) => void
  ) {
    this.requested = requested;
    this.drawing = new OverlayDrawing(
      load,
      zIndex,
      'overlay-screenshot',
      RANK.tools,
      'screenshot',
      message => this.dispatch(message),
      true
    );
    tools.add(this);
  }

  /** Whether the overlay's page is in and takes input (for the tests). */
  get ready(): boolean {
    return this.on && !!this.drawing.overlayWindow;
  }

  /** Turns the tool on or off: off, a drag going is dropped. */
  show(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    this.pressed = null;
    // Nothing to draw till a drag: the page draws its box on the input it takes.
    this.drawing.draw(on ? [['drawingFinished', '']] : []);
  }

  /**
   * ScreenshotTool::Dispatch: the area the page sent, in its viewport's CSS pixels, made the
   * document's by the layout viewport's scroll, floored as Chrome floors it. No emulation scale
   * here, the overlay being the page's own size.
   */
  private dispatch(message: unknown) {
    if (!message || typeof message !== 'object') return;
    const { x, y, width, height } = message as Record<string, unknown>;
    if (![x, y, width, height].every(v => typeof v === 'number' && Number.isFinite(v))) return;
    // The dictionary's longs: truncated toward zero.
    const [x1, y1, w, h] = [x, y, width, height].map(v => Math.trunc(v as number)) as [number, number, number, number];
    const sx = Math.floor(scrollX);
    const sy = Math.floor(scrollY);
    this.requested({
      x: x1 + sx,
      y: y1 + sy,
      width: w,
      height: h,
      scale: visualViewport?.scale ?? 1,
    });
  }

  /** Fires `event` at the overlay's document root, where the page listens: whether it was cancelled. */
  private fire(make: (win: Window & typeof globalThis) => Event): boolean {
    const win = this.drawing.overlayWindow;
    const root = win?.document.documentElement;
    if (!win || !root) return false;
    const event = make(realmOf(root) as Window & typeof globalThis);
    root.dispatchEvent(event);
    return event.defaultPrevented;
  }

  private fireMouse(type: string, x: number, y: number, button: number, buttons: number): boolean {
    return this.fire(
      win =>
        new win.MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          view: win,
          // Whole pixels, as Chrome's mouse events have them.
          clientX: Math.floor(x),
          clientY: Math.floor(y),
          button,
          buttons,
        })
    );
  }

  /** Input.dispatchMouseEvent's event: whether the overlay took it (see {@link screenshotTakesMouse}). */
  mouse(p: MouseInput & { buttons?: number | undefined }): boolean {
    if (!this.on || p.type === 'mouseWheel') return false;
    const button = BUTTON[p.button ?? 'none'] ?? 0;
    const buttons = p.buttons ?? (p.button && p.button !== 'none' && p.type !== 'mouseReleased' ? 1 << button : 0);
    switch (p.type) {
      case 'mousePressed': {
        const taken = this.fireMouse('mousedown', p.x, p.y, button, buttons);
        this.pressed = taken ? this.drawing.overlayWindow : null;
        return taken;
      }
      case 'mouseMoved':
        this.fireMouse('mousemove', p.x, p.y, button, buttons);
        // Measured: only the left button's drag stays the overlay's.
        return !!this.pressed && this.pressed === this.drawing.overlayWindow && (buttons & 1) === 1;
      case 'mouseReleased':
        this.pressed = null;
        return this.fireMouse('mouseup', p.x, p.y, button, buttons);
    }
    return false;
  }

  /** A key down for the overlay's page (tool-keys.ts): whether it took it, an Escape during a drag. */
  keyDown(key: string, code: string): boolean {
    return (
      this.on && this.fire(win => new win.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, code }))
    );
  }
}

/** Whether a session's area screenshot tool takes input yet (inspector-overlay.js in): for the tests. @internal */
export const screenshotReady = (): boolean => [...tools].some(tool => tool.ready);
