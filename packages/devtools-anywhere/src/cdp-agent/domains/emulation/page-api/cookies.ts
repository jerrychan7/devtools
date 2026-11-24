// Emulation.setDocumentCookieDisabled: as in Chrome (measured on 159), document.cookie reads as empty
// and setting it does nothing, and navigator.cookieEnabled is false, in each of the page's documents;
// the cookies stay, requests still send them, and cookieStore still reads and sets them. Shadowed by
// own properties of each document and navigator, deleted when it is turned off.
import { onWindows, shadow, type PageWindow } from './windows';

let disabled = false;
let owner: object | undefined;

/** Whether document.cookie is disabled. */
export const cookiesDisabled = () => disabled;

function apply(w: PageWindow) {
  shadow(
    w.document,
    'cookie',
    disabled
      ? {
          get: () => '',
          set: () => {},
          enumerable: false,
        }
      : undefined
  );
  shadow(w.navigator, 'cookieEnabled', disabled ? { get: () => false, enumerable: false } : undefined);
}

export function setCookieDisabled(session: object, value: boolean): void {
  disabled = value;
  owner = value ? session : undefined;
  onWindows('cookies', apply);
}

/** The session ends: what it disabled is enabled again. */
export function endCookieDisabled(session: object): void {
  if (owner === session) setCookieDisabled(session, false);
}
