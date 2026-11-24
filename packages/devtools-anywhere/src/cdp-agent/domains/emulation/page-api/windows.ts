// The page's windows that an emulation of what scripts see is put on: the top one and the same-origin
// iframes' the frame registry finds, those that come or load another document later too, as Chrome's
// emulation applies to every frame of the target.
import { frames } from '../../../core/frames/frames';

/** A window of the page, with its own globals. */
export type PageWindow = Window & typeof globalThis;

/** Each emulation's function putting what it now emulates (or nothing) on a window. */
const appliers = new Map<string, (w: PageWindow) => void>();

let watching = false;

/** Runs `apply` on each of the page's windows. An emulation's own failure leaves the others' windows alone. */
function applyAll(apply: (w: PageWindow) => void) {
  for (const frame of frames) {
    const w = frame.document.defaultView as PageWindow | null;
    if (!w) continue;
    try {
      apply(w);
    } catch {
      // A window that went away meanwhile.
    }
  }
}

/**
 * Puts the emulation `name` on the page's windows as `apply` does it, now and on each window that comes
 * later. `apply` reads the emulation's state: it puts the emulated values on the window, or takes them
 * away when nothing is emulated. Called again with the same name after the state changes.
 */
export function onWindows(name: string, apply: (w: PageWindow) => void): void {
  appliers.set(name, apply);
  applyAll(apply);
  if (watching) return;
  watching = true;
  frames.onChange(({ type, frame }) => {
    if (type === 'detached') return;
    const w = frame.document.defaultView as PageWindow | null;
    if (!w) return;
    for (const apply of appliers.values())
      try {
        apply(w);
      } catch {
        // As in applyAll.
      }
  });
}

/**
 * Defines `key` on `target` as an own property shadowing the prototype's, or with `descriptor`
 * undefined, deletes it, which shows the prototype's again.
 */
export function shadow(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, { configurable: true, ...descriptor });
  else Reflect.deleteProperty(target, key);
}

/**
 * The owner of what a reloaded page applies before its scripts (early.ts): no session's, which any
 * session's command takes over.
 */
export const EARLY: object = {};
