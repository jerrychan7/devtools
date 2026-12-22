// The mouse on isolation mode's resizers. Chrome's overlay page gets the page's mouse input first,
// and the page only what the overlay's handlers do not cancel: its DragResizeHandler cancels a
// press on a resizer and the release that ends the drag, and while a press it took is held, the
// overlay has the mouse to itself (measured in Chrome 159). Ours hands the input to the same
// handler, in the drawing layer's iframe (drawing.ts), by synthetic events there: Input's
// (Input.dispatchMouseEvent) before it goes to the page, the browser's own from listeners on the top
// window. That iframe lets every pointer through; elements over each resizer give its cursor,
// and the browser's own mouse pressed on one goes to them, the page's iframes included.
import type { PathCommands } from '../highlights/common';
import type { IsolatedHighlight } from '../highlights/isolated';
import { realmOf } from '../../../core/realm';
import { listenNative } from '../../../core/natives';
import { LAYER_STYLE, OwnLayer, RANK } from '../../../core/top-layer';

/** A mouse event of Input.dispatchMouseEvent's, as far as the resizers go. */
export interface MouseInput {
  type: string;
  x: number;
  y: number;
  button?: string | undefined;
}

const BUTTON: Record<string, number> = { left: 0, middle: 1, right: 2, back: 3, forward: 4 };

/**
 * Each session's resizers. Never removed: a session lives as long as the page (it has no end, only
 * resets, which take its resizers out, so that it takes no input till they are shown again).
 */
const inputs = new Set<IsolationInput>();

/**
 * Hands Input.dispatchMouseEvent's mouse event to the isolation resizers shown: whether one took
 * it, so that the page must not get it.
 */
export function resizersTakeMouse(p: MouseInput): boolean {
  let taken = false;
  for (const input of inputs) taken = input.input(p) || taken;
  return taken;
}

/** The events of the browser's own mouse that the page does not get while the overlay has the mouse. */
const POINTER_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'pointerover',
  'pointerout',
  'pointerenter',
  'pointerleave',
  'gotpointercapture',
  'lostpointercapture',
  'mousedown',
  'mousemove',
  'mouseup',
  'mouseover',
  'mouseout',
  'mouseenter',
  'mouseleave',
  'click',
  'auxclick',
  'dblclick',
  'contextmenu',
];

const CURSOR = { width: 'ew-resize', height: 'ns-resize', bidirection: 'nwse-resize' } as const;

/** A path's points, as a CSS polygon. */
const polygon = (path: PathCommands) => {
  const numbers = path.filter((v): v is number => typeof v === 'number');
  const points: string[] = [];
  for (let i = 0; i + 1 < numbers.length; i += 2) points.push(`${numbers[i]}px ${numbers[i + 1]}px`);
  return `polygon(${points.join(',')})`;
};

/** One session's isolation resizers: the input they get, and the elements giving their cursor. */
export class IsolationInput {
  /** A press the overlay took, till its release: the page gets nothing of the browser's own mouse. */
  private captured = false;
  /** Whether Input's last point was in the viewport: one out of it is the mouse leaving the overlay. */
  private inside = true;
  /** Right after the overlay's drag ended: the release's click and the boundary events go too. */
  private ending = false;
  private listening: AbortController | null = null;
  private readonly own: OwnLayer;
  /** The elements over the resizers, and the clip-path each was given last. */
  private resizers: HTMLElement[] = [];
  private clips: string[] = [];
  /** Where the browser's own mouse was last seen in a drag. */
  private last = { x: 0, y: 0 };
  private readonly win: () => Window | null;

  /** `win`: the drawing layer's window, where the package listens. */
  constructor(win: () => Window | null, zIndex: number) {
    this.win = win;
    this.own = new OwnLayer('overlay-tools', RANK.tools, LAYER_STYLE(zIndex));
    inputs.add(this);
  }

  /** Shows the resizers of the isolated elements drawn (none takes them out). */
  show(highlights: IsolatedHighlight[]) {
    if (!highlights.length) {
      this.own.remove();
      this.resizers = [];
      this.clips = [];
      this.listen(false);
      this.captured = false;
      return;
    }
    this.listen(true);
    const layer = this.own.show();
    const paths = highlights.flatMap(
      h =>
        [
          ['width', h.widthResizerBorder],
          ['height', h.heightResizerBorder],
          ['bidirection', h.bidirectionResizerBorder],
        ] as const
    );
    // As many as drawn last: the same elements, moved. Made anew, the one pressed would lose its
    // pointer capture, the moves of a drag going into the page's iframe under it.
    if (paths.length !== this.resizers.length || this.resizers.some(r => r.parentNode !== layer)) {
      layer.replaceChildren();
      this.resizers = paths.map(([type]) => {
        const div = layer.ownerDocument.createElement('div');
        div.dataset['resizer'] = type;
        div.style.cssText = `position:absolute;inset:0;pointer-events:auto;touch-action:none;cursor:${CURSOR[type]}`;
        div.addEventListener('lostpointercapture', e => this.lost(e));
        layer.append(div);
        return div;
      });
      this.clips = [];
    }
    paths.forEach(([, path], i) => {
      const clip = polygon(path);
      const div = this.resizers[i];
      if (!div || this.clips[i] === clip) return;
      this.clips[i] = clip;
      div.style.setProperty('clip-path', clip);
    });
  }

  /**
   * A resizer's pointer capture lost with the button held (its element taken out of the page, say):
   * the moves go elsewhere now, the release too, so the overlay's drag ends here.
   */
  private lost(e: PointerEvent) {
    if (!this.captured || !e.buttons) return;
    this.fire('mouseup', this.last.x, this.last.y);
    this.captured = false;
  }

  /**
   * Ends a drag the overlay's package can no longer see (installed anew): the browser's own mouse
   * is the page's again.
   */
  endDrag() {
    this.captured = false;
    this.ending = false;
  }

  /** Fires a mouse event in the overlay's document: whether its handlers cancelled it. */
  private fire(type: string, x: number, y: number, button = 0, buttons = 0): boolean {
    const win = this.win();
    const body = win?.document.body;
    if (!win || !body) return false;
    // At the point as it is, fractions included, as Chrome's overlay gets it (measured: the size
    // it sets from drags by fractions of a pixel, the package rounding the press's point).
    const event = new (realmOf(body).MouseEvent)(type, {
      bubbles: true,
      cancelable: true,
      view: win,
      clientX: x,
      clientY: y,
      button,
      buttons,
    });
    body.dispatchEvent(event);
    return event.defaultPrevented;
  }

  /** Input.dispatchMouseEvent's event: whether the overlay took it (see {@link resizersTakeMouse}). */
  input(p: MouseInput): boolean {
    const win = this.win();
    if (!win || !this.listening) {
      this.captured = false;
      return false;
    }
    const inside = p.x >= 0 && p.y >= 0 && p.x < win.innerWidth && p.y < win.innerHeight;
    const button = BUTTON[p.button ?? 'none'] ?? 0;
    const held = (p.button ?? 'none') !== 'none';
    const left = this.inside && !inside;
    this.inside = inside;
    switch (p.type) {
      case 'mouseMoved':
        // Leaving the viewport, the mouse leaves the overlay's window, which ends a drag.
        if (left) this.fire('mouseout', p.x, p.y);
        else if (inside) this.fire('mousemove', p.x, p.y, button, held ? 1 : 0);
        return this.captured && held;
      case 'mousePressed': {
        if (!inside) return false;
        const taken = this.fire('mousedown', p.x, p.y, button, 1);
        if (taken) this.captured = true;
        return taken;
      }
      case 'mouseReleased':
        this.captured = false;
        return inside && this.fire('mouseup', p.x, p.y, button);
    }
    return false;
  }

  private listen(on: boolean) {
    if (on && !this.listening) {
      this.listening = new AbortController();
      for (const type of POINTER_EVENTS)
        // By the browser's own addEventListener: the page's wrappers (zone.js) do not see ours.
        listenNative(globalThis, type, e => this.onEvent(e as MouseEvent), {
          capture: true,
          signal: this.listening.signal,
        });
    } else if (!on && this.listening) {
      this.listening.abort();
      this.listening = null;
    }
  }

  /** The browser's own mouse, on the top window before the page: the overlay's while it has the mouse. */
  private onEvent(e: MouseEvent) {
    // The page's own events, and Input's (handed over by resizersTakeMouse), are not the user's.
    if (!e.isTrusted) return;
    const swallow = () => {
      e.stopImmediatePropagation();
      if (e.cancelable) e.preventDefault();
    };
    if (!this.captured) {
      if (this.ending) swallow();
      // A touch's press does not start a drag: Chrome's overlay listens to mouse events, of which a
      // touch drag makes none (a tap's come after its release), and this one would never end. A
      // pen's does, as a mouse's: it makes mouse events (measured in Chrome 159).
      else if (
        e.type === 'pointerdown' &&
        e.button === 0 &&
        (e as PointerEvent).pointerType !== 'touch' &&
        this.fire('mousedown', e.clientX, e.clientY, 0, 1)
      ) {
        this.captured = true;
        this.last = { x: e.clientX, y: e.clientY };
        // Pressed on a resizer's element (the event's target is our layer's host), the moves are
        // its till the release: over an iframe of the page, they would go into it otherwise.
        const target = e.composedPath()[0];
        const resizer = this.resizers.find(r => r === target);
        if (resizer && 'pointerId' in e)
          try {
            resizer.setPointerCapture((e as PointerEvent).pointerId);
          } catch {}
        // Not cancelled, so that its mouse events come, any button's release among them.
        e.stopImmediatePropagation();
      }
      return;
    }
    switch (e.type) {
      case 'mousemove':
        this.last = { x: e.clientX, y: e.clientY };
        this.fire('mousemove', e.clientX, e.clientY, e.button, e.buttons);
        break;
      case 'mouseout':
        // Out of the window: the overlay's drag ends, the press stays the overlay's.
        if (!e.relatedTarget) this.fire('mouseout', e.clientX, e.clientY);
        break;
      case 'mouseup':
        this.fire('mouseup', e.clientX, e.clientY, e.button, e.buttons);
        this.captured = false;
        this.ending = true;
        setTimeout(() => {
          this.ending = false;
        });
        break;
      case 'pointercancel':
        this.captured = false;
        break;
      case 'lostpointercapture':
        this.lost(e as PointerEvent);
        break;
    }
    swallow();
  }
}
