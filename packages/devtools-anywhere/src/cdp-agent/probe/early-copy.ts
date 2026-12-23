// The copy of the emulation Chrome keeps across reloads (domains/emulation/page-api/early.ts), out of the
// page's sight. It lives in sessionStorage only between two documents of the tab: the first script of a
// document (the probe, else the agent) takes it out of sessionStorage into memory, and it is written back
// when the document is hidden for good or for the back/forward cache (pagehide; `unload` does not run in
// Chrome 159), and taken out again when a document comes back from that cache (pageshow), each before the
// page's own listeners. Measured on Chrome 159: the page sees no key in sessionStorage during its life,
// while the next document's first script reads it after a reload, a navigation, a form post or going back
// or forward. A renderer that crashes loses it: the agent applies the settings when it loads then. The
// page's own pagehide listeners, which run after ours, see it.
import { PROBE_KEY } from './types';

/**
 * sessionStorage key of the emulation the page's scripts see that Chrome keeps across reloads (the
 * time zone, locale, cookies disabled, touch, geolocation, default background): with it, the probe
 * loads the early bundle before the page's scripts, which applies it (page-api/early.ts).
 *
 * @internal
 */
export const EMULATION_KEY = 'devtools-anywhere:emulation';

/** Where the copy is kept while the document lives: on the probe, which the agent reads and writes. */
export interface CopyHolder {
  /** The copy as JSON, or null for none; undefined until taken. */
  emulation?: string | null | undefined;
  /** Whether it is the opener's (a tab the page opened), of which this tab takes the time zone and locale. */
  emulationOfOpener?: boolean;
}

/**
 * The window that opened the tab of `w`, a page's window, if any. In shell mode the page lives in the shell's
 * iframe, which has no opener: the tab's top window has it (the opener's page iframe, when the opener is in
 * shell mode too: window.open() was called there).
 */
export const tabOpener = (w: Window): Window | null =>
  (w.opener as Window | null) ?? (w.top === w ? null : ((w.top?.opener as Window | null | undefined) ?? null));

/** Takes the copy out of `w`'s sessionStorage into `holder`, once, and keeps it in sessionStorage between documents. */
export function takeCopy(w: Window, holder: CopyHolder): void {
  if (holder.emulation !== undefined) return;
  let storage: Storage;
  try {
    storage = w.sessionStorage;
    holder.emulation = storage.getItem(EMULATION_KEY);
    storage.removeItem(EMULATION_KEY);
  } catch {
    holder.emulation = null;
    return;
  }
  // A tab the page opened has none of its own: its opener's, kept in memory there (same origin only).
  if (!holder.emulation)
    try {
      const opener = tabOpener(w);
      const theirs = opener && (Reflect.get(opener, PROBE_KEY) as CopyHolder | undefined)?.emulation;
      if (theirs) {
        holder.emulation = theirs;
        holder.emulationOfOpener = true;
      }
    } catch {
      // No opener, or of another origin.
    }
  // Capturing, on the window, added before any of the page's.
  w.addEventListener(
    'pagehide',
    () => {
      try {
        if (holder.emulation) storage.setItem(EMULATION_KEY, holder.emulation);
      } catch {
        // Full or gone: the next document starts without it.
      }
    },
    true
  );
  w.addEventListener(
    'pageshow',
    event => {
      if (!event.persisted) return;
      try {
        storage.removeItem(EMULATION_KEY);
      } catch {
        // As above.
      }
    },
    true
  );
}
