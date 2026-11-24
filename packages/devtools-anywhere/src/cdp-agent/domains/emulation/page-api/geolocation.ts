// Emulation.setGeolocationOverride: what navigator.geolocation gives the page's scripts. Its
// getCurrentPosition, watchPosition and clearWatch are shadowed on each window's Geolocation object
// while an override is set, and the browser's are back once it is cleared. As in Chrome (measured on
// 159): the page still needs the permission (denied, the error is PERMISSION_DENIED; not asked yet, the
// browser's API asks for it); an override without latitude, longitude and accuracy is a position that
// is unavailable (POSITION_UNAVAILABLE, no message); `timeout: 0` times out; the position is timestamped
// when it is given, and a watch gets the new position each time the override changes.
import type { Protocol } from 'devtools-protocol';
import { CdpError } from '../../../core/session';
import { onWindows, shadow, type PageWindow } from './windows';

/** The coordinates of the override, in the order Chrome's toJSON() gives them; null: unavailable. */
type Coords = Record<'accuracy' | 'latitude' | 'longitude', number> &
  Record<'altitude' | 'altitudeAccuracy' | 'heading' | 'speed', number | null>;

/** The override now in effect: undefined for none, null for a position that is unavailable. */
let override: Coords | null | undefined;
let owner: object | undefined;
/** The params of the override in effect, kept across reloads (early.ts). */
let params: Protocol.Emulation.SetGeolocationOverrideRequest | undefined;

/** The params of the override in effect, or undefined for none. */
export const geolocationParams = () => params;

const PERMISSION_DENIED = 1;
const POSITION_UNAVAILABLE = 2;
const TIMEOUT = 3;

interface Watch {
  w: PageWindow;
  success: PositionCallback;
  error: PositionErrorCallback | null | undefined;
}
/** The page's watches, by id: told each change of the override. */
const watches = new Map<number, Watch>();
let nextWatch = 1;

/** Non-enumerable own values, as the browser's are getters of the prototype (Object.keys gives none). */
function make(proto: object, values: Record<string, unknown>): object {
  const out = Object.create(proto) as object;
  for (const [key, value] of Object.entries(values)) Object.defineProperty(out, key, { value, configurable: true });
  return out;
}

function position(w: PageWindow, coords: Coords): GeolocationPosition {
  const c = make(w.GeolocationCoordinates.prototype, { ...coords, toJSON: () => ({ ...coords }) });
  const timestamp = Date.now();
  return make(w.GeolocationPosition.prototype, {
    coords: c,
    timestamp,
    toJSON: () => ({ timestamp, coords: { ...coords } }),
  }) as GeolocationPosition;
}

function error(w: PageWindow, code: number, message: string): GeolocationPositionError {
  return make(w.GeolocationPositionError.prototype, { code, message }) as GeolocationPositionError;
}

/** Calls the page's callback in a task of its own, so that what it throws is the page's uncaught error. */
const later = (fn: () => void) => void setTimeout(fn, 0);

/** Gives the current override to a request: the position, or the error it is. */
function deliver(w: PageWindow, success: PositionCallback, fail: PositionErrorCallback | null | undefined) {
  if (override === undefined) return;
  if (override) later(() => success(position(w, override as Coords)));
  else if (fail) later(() => fail(error(w, POSITION_UNAVAILABLE, '')));
}

/**
 * Whether the page may have the position, as the browser decides: granted, or asked now through the
 * browser's own API when not decided yet (`native`). Calls `then` with the error to give, or none.
 */
function permitted(w: PageWindow, native: Geolocation, then: (denied: boolean) => void) {
  const ask = () =>
    native.getCurrentPosition.call(
      native,
      () => then(false),
      e => then(e.code === PERMISSION_DENIED),
      { timeout: 0 }
    );
  w.navigator.permissions.query({ name: 'geolocation' }).then(
    status => (status.state === 'prompt' ? ask() : then(status.state === 'denied')),
    () => ask()
  );
}

const denied = (w: PageWindow, fail: PositionErrorCallback | null | undefined) =>
  fail && later(() => fail(error(w, PERMISSION_DENIED, 'User denied Geolocation')));

/** Checks the arguments as the browser's methods do, with their message. */
function required(method: string, args: unknown[]) {
  if (args.length < 1)
    throw new TypeError(`Failed to execute '${method}' on 'Geolocation': 1 argument required, but only 0 present.`);
  if (typeof args[0] !== 'function')
    throw new TypeError(`Failed to execute '${method}' on 'Geolocation': parameter 1 is not of type 'Function'.`);
}

function apply(w: PageWindow) {
  const geo = w.navigator.geolocation;
  if (!geo) return;
  if (override === undefined) {
    for (const key of ['getCurrentPosition', 'watchPosition', 'clearWatch']) shadow(geo, key, undefined);
    return;
  }
  const proto = w.Geolocation.prototype;
  // Named and sized as the browser's are.
  const methods = {
    getCurrentPosition(
      this: Geolocation,
      success: PositionCallback,
      fail?: PositionErrorCallback | null,
      options?: PositionOptions
    ) {
      // eslint-disable-next-line prefer-rest-params
      required('getCurrentPosition', [...arguments]);
      if (options?.timeout === 0) return void (fail && later(() => fail(error(w, TIMEOUT, 'Timeout expired'))));
      permitted(w, geo, no => (no ? denied(w, fail) : deliver(w, success, fail)));
    },
    watchPosition(
      this: Geolocation,
      success: PositionCallback,
      fail?: PositionErrorCallback | null,
      options?: PositionOptions
    ) {
      // eslint-disable-next-line prefer-rest-params
      required('watchPosition', [...arguments]);
      const id = nextWatch++;
      if (options?.timeout === 0) {
        if (fail) later(() => fail(error(w, TIMEOUT, 'Timeout expired')));
        return id;
      }
      permitted(w, geo, no => {
        if (no) return void denied(w, fail);
        watches.set(id, { w, success, error: fail });
        deliver(w, success, fail);
      });
      return id;
    },
    clearWatch(this: Geolocation, id: number) {
      watches.delete(id);
      proto.clearWatch.call(geo, id);
    },
  };
  for (const [key, value] of Object.entries(methods)) shadow(geo, key, { value, writable: true, enumerable: false });
}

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
    override =
      latitude === undefined || longitude === undefined || accuracy === undefined
        ? null
        : {
            accuracy,
            latitude,
            longitude,
            altitude: given.altitude ?? null,
            altitudeAccuracy: given.altitudeAccuracy ?? null,
            heading: given.heading ?? null,
            speed: given.speed ?? null,
          };
    owner = session;
  } else {
    override = undefined;
    owner = undefined;
    watches.clear();
  }
  params = given;
  onWindows('geolocation', apply);
  for (const watch of watches.values()) deliver(watch.w, watch.success, watch.error);
}

/** The session ends: its override goes. */
export function endGeolocation(session: object): void {
  if (owner === session) setGeolocation(session, undefined);
}
