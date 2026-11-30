// The mouse on isolation mode's resizers. Chrome's overlay page gets the page's mouse input first,
// and the page only what the overlay's handlers do not cancel: its DragResizeHandler cancels a
// press on a resizer and the release that ends the drag, and while a press it took is held, the
// overlay has the mouse to itself (measured in Chrome 159). Ours hands the input to the same
// handler, in the drawing layer's iframe (drawing.ts), by synthetic events there: Input's
// (Input.dispatchMouseEvent) before it goes to the page, the browser's own from listeners on the top
// window. That iframe lets every pointer through; elements over each resizer give its cursor,
// and the browser's own mouse pressed on one goes to them, the page's iframes included.
import type { PathCommands } from './highlights/common';
import type { IsolatedHighlight } from './highlights/isolated';
import { realmOf } from '../../core/realm';
import { LAYER_STYLE, OwnLayer, RANK } from '../../core/top-layer';

/** A mouse event of Input.dispatchMouseEvent's, as far as the resizers go. */
export interface MouseInput {
  type: string;
  x: number;
  y: number;
  button?: string | undefined;
}

const BUTTON: Record<string, number> = { left: 0, middle: 1, right: 2, back: 3, forward: 4 };

/** Each session's resizers. */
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
  private drawn = '';
  /** The elements over the resizers. */
  private resizers: HTMLElement[] = [];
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
      this.drawn = '';
      this.resizers = [];
      this.listen(false);
      this.captured = false;
      return;
    }
    this.listen(true);
    if (!this.own.shown) this.drawn = '';
    const layer = this.own.show();
    const key = JSON.stringify(
      highlights.map(h => [h.widthResizerBorder, h.heightResizerBorder, h.bidirectionResizerBorder])
    );
    if (key === this.drawn) return;
    this.drawn = key;
    layer.replaceChildren();
    this.resizers = [];
    for (const h of highlights)
      for (const [type, path] of [
        ['width', h.widthResizerBorder],
        ['height', h.heightResizerBorder],
        ['bidirection', h.bidirectionResizerBorder],
      ] as const) {
        const div = layer.ownerDocument.createElement('div');
        div.style.cssText = `position:absolute;inset:0;pointer-events:auto;touch-action:none;cursor:${CURSOR[type]};
          clip-path:${polygon(path)}`;
        layer.append(div);
        this.resizers.push(div);
      }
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
        addEventListener(type, e => this.onEvent(e as MouseEvent), { capture: true, signal: this.listening.signal });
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
      else if (e.type === 'pointerdown' && e.button === 0 && this.fire('mousedown', e.clientX, e.clientY, 0, 1)) {
        this.captured = true;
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
    }
    swallow();
  }

  /** Stops taking input, for good. */
  dispose() {
    this.show([]);
    inputs.delete(this);
  }
}
