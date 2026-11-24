// What the early bundle (early-entry.ts) leaves for the agent: the copy of the emulation Chrome keeps
// across reloads that both read, and the state of what the early bundle wrapped, which the agent's
// modules take over instead of wrapping again. Imports types only.
import type { GeoState } from './geolocation-realm';
import type { IdleState } from './idle-realm';
import type { TimeLocale } from './time-locale-realm';

/**
 * sessionStorage key of the emulation the page's scripts see that Chrome keeps across reloads (the
 * time zone, locale, cookies disabled, touch, geolocation, default background): with it, the probe
 * loads the early bundle before the page's scripts, which applies it (early.ts).
 *
 * @internal
 */
export const EMULATION_KEY = 'devtools-anywhere:emulation';

/** The copy kept in sessionStorage (early.ts writes it). */
export interface EmulationCopy {
  timeZone?: string;
  locale?: string;
  cookies?: true;
  touch?: number;
  geolocation?: {
    latitude?: number;
    longitude?: number;
    accuracy?: number;
    altitude?: number;
    altitudeAccuracy?: number;
    heading?: number;
    speed?: number;
  };
  background?: { r: number; g: number; b: number; a?: number };
}

/** The early bundle's states, on its window. */
export interface EarlyHandle {
  timeLocale?: { state: TimeLocale; undo: () => void };
  geolocation?: GeoState;
  idle?: IdleState;
}

/** The window's property holding the handle: a string, the same in both bundles. */
const HANDLE = '__devtoolsAnywhereEarly__';

/** The handle the early bundle left on `w`, if it ran there. */
export const earlyHandle = (w: object): EarlyHandle | undefined => Reflect.get(w, HANDLE) as EarlyHandle | undefined;

/** Leaves `handle` on `w`, out of the page's enumeration. */
export function leaveHandle(w: object, handle: EarlyHandle): void {
  Object.defineProperty(w, HANDLE, { value: handle, configurable: true });
}

/** The copy in sessionStorage, or null when there is none (or storage throws). */
export function readCopy(): EmulationCopy | null {
  try {
    const copy = JSON.parse(sessionStorage.getItem(EMULATION_KEY) ?? 'null') as unknown;
    return copy && typeof copy === 'object' ? (copy as EmulationCopy) : null;
  } catch {
    return null;
  }
}
