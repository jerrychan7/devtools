// Emulation.setTouchEmulationEnabled: what the page sees of its pointing device. As in Chrome (measured
// on 159), navigator.maxTouchPoints is the touch points given (1 by default; 0 is refused), and the
// `pointer`, `any-pointer`, `hover` and `any-hover` media features are a touch screen's, in style sheets
// and matchMedia(). A document loaded while it is on also has the touch event handlers (`ontouchstart`
// and the others) and document.createEvent('TouchEvent'), until it is unloaded: given here to the
// documents of a page loaded with it on (early.ts, touchHandlers). Touches from the mouse are
// Emulation.setEmitTouchEventsForMouse (input.ts).
import type { Protocol } from 'devtools-protocol';
import { CdpError } from '../../../core/session';
import { touchRewrite } from '../media';
import { rewriteMedia } from '../rewrite/rewrite';
import { addHandlers, shadowTouchPoints } from './touch-realm';
import { onWindows, type PageWindow } from './windows';

/** The touch points emulated, or undefined when touch is not. */
let points: number | undefined;
let owner: object | undefined;

/** The touch points emulated, or undefined when touch is not. */
export const touchPoints = () => points;

const switchedOn = new Set<() => void>();

/** Calls `fn` each time touch emulation is switched on, already on or not (input.ts); returns its removal. */
export function onTouchSwitchedOn(fn: () => void): () => void {
  switchedOn.add(fn);
  return () => switchedOn.delete(fn);
}

const apply = (w: PageWindow) => shadowTouchPoints(w, points);

export function setTouch(
  session: object,
  params: Protocol.Emulation.SetTouchEmulationEnabledRequest | undefined
): void {
  if (params?.enabled) {
    const n = params.maxTouchPoints ?? 1;
    if (n < 1) throw new CdpError('Touch points must be greater than 0');
    points = n;
    owner = session;
  } else {
    points = undefined;
    owner = undefined;
  }
  onWindows('touch', apply);
  rewriteMedia('touch', points === undefined ? null : touchRewrite());
  if (params?.enabled) for (const fn of switchedOn) fn();
}

/** The session ends: its touch emulation goes. */
export function endTouch(session: object): void {
  if (owner === session) setTouch(session, undefined);
}

/** Gives the page's documents, those of its iframes that come later too, the touch event API (early.ts). */
export function touchHandlers(): void {
  onWindows('touchHandlers', addHandlers);
}
