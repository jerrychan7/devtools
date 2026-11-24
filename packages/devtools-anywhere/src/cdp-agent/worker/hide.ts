// The worker agent's hooks of the worker's own functions, as the page's probe hooks the page's
// (probe/natives.ts, hide): proxies whose name, length and text are the browser's, put where the
// browser's are, with their attributes.
import { hide } from '../probe/natives';

/** A hook of the worker's function `target` (natives.ts, hide). */
export const hideIn = <F extends Function>(target: F, handler: ProxyHandler<F>): F =>
  hide(self as unknown as Window & typeof globalThis, target, handler);

/**
 * Replaces the method `name` of `object` where it is defined, on `object` or along its prototypes
 * (`fetch` and `importScripts` are WorkerGlobalScope.prototype's, `close` the global's own), with
 * the same attributes; returns the browser's, or undefined if there is none.
 */
export function replaceMethod<F extends Function>(
  object: object,
  name: string,
  hook: (native: F) => ProxyHandler<F>
): F | undefined {
  for (let owner: object | null = object; owner; owner = Object.getPrototypeOf(owner) as object | null) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, name);
    if (!descriptor) continue;
    const native: unknown = descriptor.value;
    if (typeof native !== 'function') return undefined;
    Object.defineProperty(owner, name, { ...descriptor, value: hideIn(native as F, hook(native as F)) });
    return native as F;
  }
  return undefined;
}
