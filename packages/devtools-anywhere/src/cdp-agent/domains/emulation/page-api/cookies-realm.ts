// What Emulation.setDocumentCookieDisabled changes in a window (cookies.ts). This part imports
// nothing, so that the early bundle (early-entry.ts) applies it before the page's scripts.

/** Disables `w`'s document.cookie and navigator.cookieEnabled, or puts the browser's back. */
export function applyCookies(w: Window, disabled: boolean) {
  const own = (target: object, key: string, descriptor: PropertyDescriptor) => {
    if (disabled) Object.defineProperty(target, key, { configurable: true, enumerable: false, ...descriptor });
    else Reflect.deleteProperty(target, key);
  };
  // Own properties of the document and navigator shadow their prototypes' getters.
  own(w.document, 'cookie', { get: () => '', set: () => {} });
  own(w.navigator, 'cookieEnabled', { get: () => false });
}
