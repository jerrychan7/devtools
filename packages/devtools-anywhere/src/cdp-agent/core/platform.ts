// The platform the browser runs on, for what Chrome does differently on each (measured): read from
// the Navigator prototype, past a user agent the page or Emulation.setUserAgentOverride puts on
// the navigator itself.

export type Platform = 'mac' | 'windows' | 'linux' | 'other';

/** The platform of the browser running `win`, by Chrome's names for them. */
export function platformOf(win: Window): Platform {
  const get = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(win.navigator), 'platform')?.get;
  const name = String(get ? get.call(win.navigator) : win.navigator.platform);
  if (/^Mac|iPhone|iPad/.test(name)) return 'mac';
  if (name.startsWith('Win')) return 'windows';
  if (/Linux|CrOS/.test(name) && !/Android/.test(name)) return 'linux';
  return 'other';
}
