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
import { earlyHandle, maskOf, linkedTimeLocale, openerTells, publishTimeLocale } from './early-handle';
import { knownLocale, knownTimeZone, wrapTimeLocale, type TimeLocale } from './time-locale-realm';

/** The early bundle's wrapping of the top window, taken over (early-handle.ts). */
const early = earlyHandle(globalThis)?.timeLocale;
/** The page's window, which the agent runs in. */
const page = globalThis as Window & typeof globalThis;
/** The opener's overrides, which this tab shares (early-handle.ts), if any. */
const shared = linkedTimeLocale(page);
/** The overrides in effect, which the wrappers read: the opener's, else the early bundle's, when it wrapped first. */
const state: TimeLocale = shared ?? early?.state ?? {};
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
 * The tellers (tell) of the documents sharing this state: this one's, its opener's and the other tabs
 * sharing them, of the same origin. A change any of them makes is told to all their workers before the
 * command returns, as Chrome's are given it at once (measured on 159); a word on a BroadcastChannel would
 * come after the next message to a worker. Joined from the opener's handle, else this document's own.
 */
let tells: Set<() => void> = (shared && openerTells(page)) || new Set();
tells.add(tell);
publishTimeLocale(globalThis, state, tells);
// A document gone (reloaded, navigated, closed) is told no more; one restored from the back/forward
// cache is again.
addEventListener('pagehide', () => tells.delete(tell));
addEventListener('pageshow', () => tells.add(tell));

/** Joins the tellers of the opener's document of the moment, once it reloaded or navigated. */
function rejoin() {
  if (!shared) return;
  const now = openerTells(page);
  if (!now || now === tells) return;
  tells.delete(tell);
  tells = now;
  tells.add(tell);
}

/**
 * The same-origin tabs' word that a time zone or locale changed: the tabs of a reloaded opener join its
 * new document's tellers then, and tell their workers of its first change after this word, not before the
 * command returns. The others find no change. Not said when a document starts: a page in the
 * back/forward cache that hears it is evicted (Chrome 159).
 */
const CHANNEL = 'devtools-anywhere:time-locale';
let channel: BroadcastChannel | undefined;
try {
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = () => {
    rejoin();
    tell();
  };
} catch {
  // No BroadcastChannel: the tabs of a reloaded opener tell their workers of their own changes only.
}

function changed() {
  onWindows('timeLocale', apply);
  rejoin();
  for (const teller of tells) {
    try {
      teller();
    } catch {
      // A document gone.
      tells.delete(teller);
    }
  }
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
