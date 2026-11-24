// Emulation.setTouchEmulationEnabled: what the page sees of its pointing device. As in Chrome (measured
// on 159), navigator.maxTouchPoints is the touch points given (1 by default; 0 is refused), and the
// `pointer`, `any-pointer`, `hover` and `any-hover` media features are a touch screen's, in style sheets
// and matchMedia(). Chrome also gives a document loaded afterwards the touch event handlers
// (`ontouchstart`) and document.createEvent('TouchEvent'): not done here. Touches from the mouse are
// Emulation.setEmitTouchEventsForMouse (input.ts).
import type { Protocol } from 'devtools-protocol';
import { CdpError } from '../../../core/session';
import { touchRewrite } from '../media';
import { rewriteMedia } from '../rewrite/rewrite';
import { onWindows, shadow, type PageWindow } from './windows';

/** The touch points emulated, or undefined when touch is not. */
let points: number | undefined;
let owner: object | undefined;

function apply(w: PageWindow) {
  const n = points;
  shadow(w.navigator, 'maxTouchPoints', n === undefined ? undefined : { get: () => n, enumerable: false });
}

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
}

/** The session ends: its touch emulation goes. */
export function endTouch(session: object): void {
  if (owner === session) setTouch(session, undefined);
}
