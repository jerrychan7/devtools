// Emulation.setTimezoneOverride and Emulation.setLocaleOverride: the time zone and the locale the page's
// scripts get by default. As in Chrome (measured on 159):
// - the time zone is Intl.DateTimeFormat's default, and Date's local time: its getters and setters, the
//   offset, toString() and the dates it makes from local fields or a string without a zone;
// - the locale is every Intl constructor's default, and that of toLocaleString() and the like,
//   localeCompare() and toLocaleLowerCase()/toLocaleUpperCase(); navigator.language stays, and Date's
//   toString() names the zone in the locale;
// - an unknown time zone is ignored, the one before it staying; an unknown locale is an error.
// Done by wrapping, in each of the page's windows, the Intl constructors and Date (proxies, so that
// instanceof and the prototypes stay) and the prototype methods that use the defaults; the wrappers read
// the overrides when called, and the browser's are put back once neither is set (time-locale-realm.ts).
// Dedicated workers get them through timeLocaleListeners, from the workers' agent. A tab the page opens
// shares them, live, as Chrome's do (early-handle.ts's openerTimeLocale).
import { CdpError } from '../../../core/session';
import { EARLY, onWindows, type PageWindow } from './windows';
import { earlyHandle, maskOf, linkedTimeLocale, publishTimeLocale } from './early-handle';
import { knownLocale, knownTimeZone, wrapTimeLocale, type TimeLocale } from './time-locale-realm';

/** The early bundle's wrapping of the top window, taken over (early-handle.ts). */
const early = earlyHandle(globalThis)?.timeLocale;
/** The opener's overrides, which this tab shares (early-handle.ts), if any. */
const shared = linkedTimeLocale(globalThis);
/** The overrides in effect, which the wrappers read: the opener's, else the early bundle's, when it wrapped first. */
const state: TimeLocale = shared ?? early?.state ?? {};
publishTimeLocale(globalThis, state);
const owners: { timeZone?: object | undefined; locale?: object | undefined } = {};

/** The function unwrapping each window wrapped. */
const unwrap = new WeakMap<PageWindow, () => void>();
// The agent's own window is the top page's, which the early bundle wrapped.
if (early?.undo) unwrap.set(globalThis as PageWindow, early.undo);

function apply(w: PageWindow) {
  // Sharing the opener's, the windows stay wrapped: its changes apply at once.
  const on = shared !== undefined || state.timeZone !== undefined || state.locale !== undefined;
  const undo = unwrap.get(w);
  if (on && !undo) unwrap.set(w, wrapTimeLocale(w, state, maskOf(globalThis)));
  else if (!on && undo) {
    undo();
    unwrap.delete(w);
  }
}

/** Told each change of the overrides (time-locale-realm.ts's state): what the workers are given. */
export const timeLocaleListeners = new Set<(state: Readonly<TimeLocale>) => void>();

/** What the listeners were told last, to tell them only of a change. */
let told = '';

/** Tells the listeners (the workers) of the overrides, if they changed since they were last told. */
function tell() {
  const now = { ...state };
  const text = JSON.stringify(now);
  if (text === told) return;
  told = text;
  for (const listener of timeLocaleListeners) listener(now);
}

/**
 * The same-origin tabs' word that a time zone or locale changed: one sharing them with this one (its
 * opener's, or a tab it opened) changed what this one's state reads, which its workers are told of then.
 * The others find no change.
 */
const CHANNEL = 'devtools-anywhere:time-locale';
let channel: BroadcastChannel | undefined;
try {
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = tell;
} catch {
  // No BroadcastChannel: the workers of tabs sharing them are not told.
}

function changed() {
  onWindows('timeLocale', apply);
  tell();
  channel?.postMessage(0);
}

/** Whether this tab shares its opener's time zone and locale, which are then not this tab's own to apply. */
export const sharesOpener = () => shared !== undefined;

/** The overrides now in effect, for a worker that starts. */
export const currentTimeLocale = (): Readonly<TimeLocale> => ({ ...state });

/** Sets (or with '' clears) the time zone of `session`. An unknown one is ignored, as in Chrome. */
export function setTimeZone(session: object, id: string): void {
  // Another session's zone holds, as in Chrome (measured on 159): setting one fails, clearing does nothing.
  const other = owners.timeZone !== undefined && owners.timeZone !== session && owners.timeZone !== EARLY;
  if (other && id) throw new CdpError('Timezone override is already in effect');
  if (other) return;
  if (id && !knownTimeZone(id)) return;
  state.timeZone = id || undefined;
  owners.timeZone = id ? session : undefined;
  changed();
}

/** Sets (or with none, clears) the locale. */
export function setLocale(session: object, tag: string | undefined): void {
  // Another session's locale holds, as in Chrome: setting or clearing one fails.
  if (owners.locale !== undefined && owners.locale !== session && owners.locale !== EARLY)
    throw new CdpError('Another locale override is already in effect');
  if (tag && !knownLocale(tag)) throw new CdpError('Invalid locale name');
  state.locale = tag || undefined;
  owners.locale = tag ? session : undefined;
  changed();
}

/** The session ends: what it set goes. */
export function endTimeLocale(session: object): void {
  if (owners.timeZone === session) setTimeZone(session, '');
  if (owners.locale === session) setLocale(session, undefined);
}
