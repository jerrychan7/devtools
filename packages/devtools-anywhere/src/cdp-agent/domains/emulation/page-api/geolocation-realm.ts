// Emulation.setGeolocationOverride: what navigator.geolocation gives a window's scripts. Its
// getCurrentPosition, watchPosition and clearWatch are shadowed on each window's Geolocation object
// while an override is set, and the browser's are back once it is cleared. As in Chrome (measured on
// 159): the page still needs the permission (denied, the error is PERMISSION_DENIED; not asked yet, the
// browser's API asks for it); an override without latitude, longitude and accuracy is a position that
// is unavailable (POSITION_UNAVAILABLE, no message); `timeout: 0` times out; the position is timestamped
// when it is given, and a watch gets the new position each time the override changes.
// This part imports nothing, so that the early bundle (early-entry.ts) applies it before the page's
// scripts, and the agent takes its state over (geolocation.ts).

/** A window, with its own globals. */
type Realm = Window & typeof globalThis;

/** The coordinates of the override, in the order Chrome's toJSON() gives them; null: unavailable. */
export type Coords = Record<'accuracy' | 'latitude' | 'longitude', number> &
  Record<'altitude' | 'altitudeAccuracy' | 'heading' | 'speed', number | null>;

const PERMISSION_DENIED = 1;
const POSITION_UNAVAILABLE = 2;
const TIMEOUT = 3;

interface Watch {
  w: Realm;
  success: PositionCallback;
  error: PositionErrorCallback | null | undefined;
}

/** What the wrapped methods read: shared by the early bundle and the agent, which takes it over. */
export interface GeoState {
  /** The override now in effect: undefined for none, null for a position that is unavailable. */
  override: Coords | null | undefined;
  /** The page's watches, by id: told each change of the override. */
  watches: Map<number, Watch>;
  nextWatch: number;
}

/** A state with no override. */
export const geoState = (): GeoState => ({ override: undefined, watches: new Map(), nextWatch: 1 });

/** Non-enumerable own values, as the browser's are getters of the prototype (Object.keys gives none). */
function make(proto: object, values: Record<string, unknown>): object {
  const out = Object.create(proto) as object;
  for (const [key, value] of Object.entries(values)) Object.defineProperty(out, key, { value, configurable: true });
  return out;
}

function position(w: Realm, coords: Coords): GeolocationPosition {
  const c = make(w.GeolocationCoordinates.prototype, { ...coords, toJSON: () => ({ ...coords }) });
  const timestamp = Date.now();
  return make(w.GeolocationPosition.prototype, {
    coords: c,
    timestamp,
    toJSON: () => ({ timestamp, coords: { ...coords } }),
  }) as GeolocationPosition;
}

function error(w: Realm, code: number, message: string): GeolocationPositionError {
  return make(w.GeolocationPositionError.prototype, { code, message }) as GeolocationPositionError;
}

/** Calls the page's callback in a task of its own, so that what it throws is the page's uncaught error. */
const later = (fn: () => void) => void setTimeout(fn, 0);

/** Gives the current override to a request: the position, or the error it is. */
export function deliver(
  state: GeoState,
  w: Realm,
  success: PositionCallback,
  fail: PositionErrorCallback | null | undefined
) {
  const { override } = state;
  if (override === undefined) return;
  if (override) later(() => success(position(w, override)));
  else if (fail) later(() => fail(error(w, POSITION_UNAVAILABLE, '')));
}

/**
 * Whether the page may have the position, as the browser decides: granted, or asked now through the
 * browser's own API when not decided yet (`native`). Calls `then` with the error to give, or none.
 */
function permitted(w: Realm, native: Geolocation, then: (denied: boolean) => void) {
  // The browser's method: the object's own is ours.
  const ask = () =>
    w.Geolocation.prototype.getCurrentPosition.call(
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

const denied = (w: Realm, fail: PositionErrorCallback | null | undefined) =>
  fail && later(() => fail(error(w, PERMISSION_DENIED, 'User denied Geolocation')));

/** Checks the arguments as the browser's methods do, with their message. */
function required(method: string, args: unknown[]) {
  if (args.length < 1)
    throw new TypeError(`Failed to execute '${method}' on 'Geolocation': 1 argument required, but only 0 present.`);
  if (typeof args[0] !== 'function')
    throw new TypeError(`Failed to execute '${method}' on 'Geolocation': parameter 1 is not of type 'Function'.`);
}

/** Puts the state's override on `w`'s navigator.geolocation, or with none, the browser's methods back. */
export function applyGeolocation(w: Realm, state: GeoState) {
  const geo = w.navigator.geolocation;
  if (!geo) return;
  if (state.override === undefined) {
    for (const key of ['getCurrentPosition', 'watchPosition', 'clearWatch']) Reflect.deleteProperty(geo, key);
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
      permitted(w, geo, no => (no ? denied(w, fail) : deliver(state, w, success, fail)));
    },
    watchPosition(
      this: Geolocation,
      success: PositionCallback,
      fail?: PositionErrorCallback | null,
      options?: PositionOptions
    ) {
      // eslint-disable-next-line prefer-rest-params
      required('watchPosition', [...arguments]);
      const id = state.nextWatch++;
      if (options?.timeout === 0) {
        if (fail) later(() => fail(error(w, TIMEOUT, 'Timeout expired')));
        return id;
      }
      permitted(w, geo, no => {
        if (no) return void denied(w, fail);
        state.watches.set(id, { w, success, error: fail });
        deliver(state, w, success, fail);
      });
      return id;
    },
    clearWatch(this: Geolocation, id: number) {
      state.watches.delete(id);
      proto.clearWatch.call(geo, id);
    },
  };
  for (const [key, value] of Object.entries(methods))
    Object.defineProperty(geo, key, { value, writable: true, configurable: true, enumerable: false });
}

/** The coordinates of an override's params, or null when one of the three needed is missing. */
export function coordsOf(given: {
  latitude?: number;
  longitude?: number;
  accuracy?: number;
  altitude?: number;
  altitudeAccuracy?: number;
  heading?: number;
  speed?: number;
}): Coords | null {
  const { latitude, longitude, accuracy } = given;
  return latitude === undefined || longitude === undefined || accuracy === undefined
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
}
