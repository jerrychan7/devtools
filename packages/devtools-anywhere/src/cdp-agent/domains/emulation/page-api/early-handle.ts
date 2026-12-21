// What the early bundle (early-entry.ts) leaves for the agent: the copy of the emulation Chrome keeps
// across reloads that both read, and the state of what the early bundle wrapped, which the agent's
// modules take over instead of wrapping again. Imports a constant and types only.
import { takeCopy, type CopyHolder } from '../../../probe/early-copy';
import { PROBE_KEY } from '../../../probe/types';
import type { GeoState } from './geolocation-realm';
import type { IdleState } from './idle-realm';
import type { Mask, TimeLocale } from './time-locale-realm';

export { EMULATION_KEY } from '../../../probe/early-copy';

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
  /** The time zone and locale the wrappers read, and the early bundle's undo of its wrapping. */
  timeLocale?: {
    state: TimeLocale;
    undo?: (() => void) | undefined;
    /** The agent's tellers of the documents sharing that state (time-locale.ts), to tell them all of a change at once. */
    tells?: Set<() => void>;
  };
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

/** The holder of the copy (the probe), or a holder of its own without one. */
export function copyHolder(): CopyHolder {
  // The top page's window is meant: the copy is the page document's (the early bundle and the agent's top).
  const page = globalThis as Window & typeof globalThis;
  const holder = (Reflect.get(page, PROBE_KEY) as CopyHolder | undefined) ?? (ownHolder ??= {});
  takeCopy(page, holder);
  return holder;
}
let ownHolder: CopyHolder | undefined;

/**
 * The copy (probe/early-copy.ts), or null when there is none. In a tab the page opened, the opener's is cut
 * to what Chrome gives such a tab (measured on 159: the time zone and locale, which a renderer's pages
 * share; not cookies, touch nor geolocation), and kept so for its reloads.
 */
export function readCopy(): EmulationCopy | null {
  const holder = copyHolder();
  try {
    let copy = JSON.parse(holder.emulation ?? 'null') as EmulationCopy | null;
    if (!copy || typeof copy !== 'object') return null;
    if (holder.emulationOfOpener) {
      const { timeZone, locale } = copy;
      copy = {};
      if (timeZone) copy.timeZone = timeZone;
      if (locale) copy.locale = locale;
      holder.emulation = Object.keys(copy).length ? JSON.stringify(copy) : null;
      holder.emulationOfOpener = false;
    }
    return copy;
  } catch {
    return null;
  }
}

/**
 * The probe's mask of `w`'s functions (Probe.mask), shared by the early bundle and the agent; a plain
 * proxy without a probe, whose text is then its own.
 */
export function maskOf(w: object): Mask {
  const probe = Reflect.get(w, PROBE_KEY) as { mask?: Mask } | undefined;
  return probe?.mask ?? ((_w, target, handler) => new Proxy(target, handler));
}

/**
 * The time zone and locale of the page that opened this tab with an opener (window.open()), when it is
 * of this origin and has them: Chrome gives the two pages the same ones, live, whichever sets them
 * (measured on 159: they are its renderer's), so this tab's wrappers read the same object.
 */
export function openerTimeLocale(w: object): TimeLocale | undefined {
  try {
    const opener = Reflect.get(w, 'opener') as object | null;
    return opener ? earlyHandle(opener)?.timeLocale?.state : undefined;
  } catch {
    // Another origin's.
    return undefined;
  }
}

/** The tellers the opener of `w` shares its time zone and locale with (publishTimeLocale), if any. */
export function openerTells(w: object): Set<() => void> | undefined {
  try {
    const opener = Reflect.get(w, 'opener') as object | null;
    return opener ? earlyHandle(opener)?.timeLocale?.tells : undefined;
  } catch {
    // Another origin's.
    return undefined;
  }
}

/**
 * Leaves the state the wrappers of `w` read on its handle, for the tabs it opens (openerTimeLocale), with
 * the tellers of the documents sharing it (openerTells).
 */
export function publishTimeLocale(w: object, state: TimeLocale, tells: Set<() => void>): void {
  const handle = earlyHandle(w) ?? {};
  handle.timeLocale = { state, undo: handle.timeLocale?.undo, tells };
  leaveHandle(w, handle);
}

/**
 * The opener's time zone and locale (openerTimeLocale), followed across the opener's documents: an object
 * whose fields read and write those of the opener's document of the moment, as Chrome's opened tab follows
 * a reloaded or navigated opener (measured on 159). While the opener's new document has none yet, or once
 * it is closed, the last ones stay. Undefined when this tab was not opened by such a page.
 */
export function linkedTimeLocale(w: object): TimeLocale | undefined {
  let last = openerTimeLocale(w);
  if (!last) return undefined;
  const current = (): TimeLocale => (last = openerTimeLocale(w) ?? (last as TimeLocale));
  return {
    get timeZone() {
      return current().timeZone;
    },
    set timeZone(value) {
      current().timeZone = value;
    },
    get locale() {
      return current().locale;
    },
    set locale(value) {
      current().locale = value;
    },
  };
}
