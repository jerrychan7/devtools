// Entry of devtools-anywhere-early.iife.js: the emulation a reloaded page's scripts see that Chrome
// keeps across reloads (early.ts), applied before them. The probe loads it while the document is
// parsed when the agent left a copy in sessionStorage; it applies the time zone, the locale, cookies
// disabled, geolocation and touch (navigator.maxTouchPoints and the touch event API) to the top
// window, puts IdleDetector's wrapping in place, and leaves its states for the agent to take over
// (early-handle.ts). What only the agent does (style sheets and matchMedia() for touch, the default
// background, iframes) waits for it. Only the realm parts are bundled, to keep it small.
import { applyCookies } from './cookies-realm';
import { leaveHandle, maskOf, openerTimeLocale, readCopy, type EarlyHandle } from './early-handle';
import { applyGeolocation, coordsOf, geoState } from './geolocation-realm';
import { idleState, wrapIdle } from './idle-realm';
import { knownLocale, knownTimeZone, wrapTimeLocale } from './time-locale-realm';
import { addHandlers, shadowTouchPoints } from './touch-realm';

// The top page's window: the probe loads this script there only.
const w = globalThis as Window & typeof globalThis;
const copy = readCopy();
if (copy && !Reflect.has(w, 'DevtoolsAnywhere')) {
  const handle: EarlyHandle = {};
  try {
    const timeZone = copy.timeZone && knownTimeZone(copy.timeZone) ? copy.timeZone : undefined;
    const locale = copy.locale && knownLocale(copy.locale) ? copy.locale : undefined;
    // A tab the page opened reads its opener's, live, as in Chrome.
    const shared = openerTimeLocale(w);
    if (shared || timeZone || locale) {
      const state = shared ?? { timeZone, locale };
      handle.timeLocale = { state, undo: wrapTimeLocale(w, state, maskOf(w)) };
    }
    if (copy.cookies) applyCookies(w, true);
    if (copy.geolocation) {
      const state = geoState();
      state.override = coordsOf(copy.geolocation);
      applyGeolocation(w, state);
      handle.geolocation = state;
    }
    if (copy.touch) {
      shadowTouchPoints(w, copy.touch);
      addHandlers(w);
    }
    const idle = idleState();
    wrapIdle(w, idle);
    handle.idle = idle;
  } catch {
    // A copy a script of the page changed: what could be applied stays.
  }
  leaveHandle(w, handle);
}
