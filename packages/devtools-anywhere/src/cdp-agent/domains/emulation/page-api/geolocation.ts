// Emulation.setGeolocationOverride: what navigator.geolocation gives the page's scripts. Its
// getCurrentPosition, watchPosition and clearWatch are shadowed on each window's Geolocation object
// while an override is set, and the browser's are back once it is cleared. As in Chrome (measured on
// 159): the page still needs the permission (denied, the error is PERMISSION_DENIED; not asked yet, the
// browser's API asks for it); an override without latitude, longitude and accuracy is a position that
// is unavailable (POSITION_UNAVAILABLE, no message); `timeout: 0` times out; the position is timestamped
// when it is given, and a watch gets the new position each time the override changes.
import type { Protocol } from 'devtools-protocol';
import { CdpError } from '../../../core/session';
import { earlyHandle } from './early-handle';
import { applyGeolocation, coordsOf, deliver, geoState } from './geolocation-realm';
import { onWindows, type PageWindow } from './windows';

/** What the methods read: the early bundle's, when it applied an override before the agent. */
const state = earlyHandle(globalThis)?.geolocation ?? geoState();
let owner: object | undefined;
/** The params of the override in effect, kept across reloads (early.ts). */
let params: Protocol.Emulation.SetGeolocationOverrideRequest | undefined;

/** The params of the override in effect, or undefined for none. */
export const geolocationParams = () => params;

const apply = (w: PageWindow) => applyGeolocation(w, state);

const inRange = (v: number, limit: number) => v >= -limit && v <= limit;

/** Sets the override (`given`) or, with undefined, clears it. */
export function setGeolocation(
  session: object,
  given: Protocol.Emulation.SetGeolocationOverrideRequest | undefined
): void {
  if (given) {
    const { latitude, longitude, accuracy } = given;
    // Chrome checks the three it needs, and none of the others.
    if (
      (latitude !== undefined && !inRange(latitude, 90)) ||
      (longitude !== undefined && !inRange(longitude, 180)) ||
      (accuracy !== undefined && accuracy < 0)
    )
      throw new CdpError('Invalid geolocation');
    state.override = coordsOf(given);
    owner = session;
  } else {
    state.override = undefined;
    owner = undefined;
    state.watches.clear();
  }
  params = given;
  onWindows('geolocation', apply);
  for (const watch of state.watches.values()) deliver(state, watch.w, watch.success, watch.error);
}

/** The session ends: its override goes. */
export function endGeolocation(session: object): void {
  if (owner === session) setGeolocation(session, undefined);
}
