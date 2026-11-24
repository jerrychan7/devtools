// The emulation a reloaded page's first script sees. Chrome applies what it keeps across reloads (the
// time zone, locale, cookies disabled, touch with its event handlers, geolocation, default background)
// before any script of the new document runs (measured on 159), while here the relay re-sends them only
// once the new page instance has said hello. So a copy is kept in sessionStorage while any is set
// (EMULATION_KEY); the probe, seeing it, loads the bundle before the page's next script (probe.ts), and
// the bundle applies it at once (applyEarly), owned by no session until a session's re-sent command
// takes it over. A session that ends takes its settings out of the copy, as it does out of the page.
import type { Protocol } from 'devtools-protocol';
import { EMULATION_KEY } from '../../../probe/shell';
import { setDefaultBackground } from '../../page/render';
import { paintDefaultBackground } from '../paint/default-background';
import { cookiesDisabled, setCookieDisabled } from './cookies';
import { geolocationParams, setGeolocation } from './geolocation';
import { currentTimeLocale, setLocale, setTimeZone } from './time-locale';
import { setTouch, touchHandlers, touchPoints } from './touch';
import { EARLY } from './windows';

interface Copy {
  timeZone?: string;
  locale?: string;
  cookies?: true;
  touch?: number;
  geolocation?: Protocol.Emulation.SetGeolocationOverrideRequest;
  background?: Protocol.DOM.RGBA;
}

/** The default background color in effect (emulation.ts tells it). */
let background: Protocol.DOM.RGBA | undefined;

/** The CSS color of an RGBA, as Chrome paints it. */
export const cssColor = (c: Protocol.DOM.RGBA) => `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a ?? 1})`;

/** Sets the default background color, on screen and in screenshots, or with none, takes it away. */
export function setBackground(color: Protocol.DOM.RGBA | undefined): void {
  background = color;
  setDefaultBackground(color);
  paintDefaultBackground(color && cssColor(color));
}

/** Writes the copy of what is in effect now, or removes it when nothing is. */
export function persist(): void {
  const { timeZone, locale } = currentTimeLocale();
  const copy: Copy = {};
  if (timeZone) copy.timeZone = timeZone;
  if (locale) copy.locale = locale;
  if (cookiesDisabled()) copy.cookies = true;
  const points = touchPoints();
  if (points !== undefined) copy.touch = points;
  const geolocation = geolocationParams();
  if (geolocation) copy.geolocation = geolocation;
  if (background) copy.background = background;
  try {
    if (Object.keys(copy).length) sessionStorage.setItem(EMULATION_KEY, JSON.stringify(copy));
    else sessionStorage.removeItem(EMULATION_KEY);
  } catch {
    // Storage that throws (or is full): the next document starts without, until the relay re-sends.
  }
}

/** Applies the copy, if any, before the page's scripts: called when the bundle runs. */
export function applyEarly(): void {
  let copy: Copy;
  try {
    copy = JSON.parse(sessionStorage.getItem(EMULATION_KEY) ?? 'null') as Copy;
  } catch {
    return;
  }
  if (!copy || typeof copy !== 'object') return;
  try {
    if (copy.timeZone) setTimeZone(EARLY, copy.timeZone);
    if (copy.locale) setLocale(EARLY, copy.locale);
    if (copy.cookies) setCookieDisabled(EARLY, true);
    if (copy.touch) {
      setTouch(EARLY, { enabled: true, maxTouchPoints: copy.touch });
      touchHandlers();
    }
    if (copy.geolocation) setGeolocation(EARLY, copy.geolocation);
    if (copy.background) setBackground(copy.background);
  } catch {
    // A copy a script of the page changed: what it could apply stays.
  }
}
