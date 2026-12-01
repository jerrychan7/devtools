/**
 * The page's own functions that the agent calls past the page's wrappers. A page may replace a method
 * the agent calls (`getAttribute`, a CSSOM method) or a window function it calls (`requestAnimationFrame`)
 * with a wrapper of its own, which would then see the agent's calls and the values they carry: so the agent
 * calls the function the browser has instead. The probe takes them before the page's code runs
 * (probe/natives.ts), and `useNatives` gives them to the agent; the functions found when this module loads
 * stay in use where there is no probe (an older one, or a page that ran code before the agent loaded).
 * Here, so that the agent's core can call them as well as its domains.
 */
import { captureNatives, captureTop, type Native, type NativeTable, type Part } from '../probe/natives';
import type { Probe, TopNatives } from '../probe/types';

export type { Native };

/** The page's interfaces' functions in use: the probe's, else those found when this module loaded. */
let table: NativeTable = captureNatives();
/** The window's functions in use (`windowOf`): none outside a browser (a unit test of a module importing this one). */
let top: TopNatives | undefined = typeof MutationObserver === 'function' ? captureTop() : undefined;
/** The native function found for each prototype and `part:name` (null: none). */
let nativeCache = new WeakMap<object, Map<string, Native | null>>();

/**
 * Takes the functions the probe saved before the page's code (`probe.natives`, `probe.top`), where it has them.
 * Also how a script loaded later with its own copy of this module (accessibility.js) takes the agent's (`nativesInUse`).
 */
export function useNatives(probe: Pick<Probe, 'natives' | 'top'>): void {
  if (probe.natives) {
    table = probe.natives;
    nativeCache = new WeakMap();
  }
  if (probe.top) top = probe.top;
}

/** The functions in use, for a script loaded later to take (`useNatives`) rather than those it would find then. */
export const nativesInUse = (): Pick<Probe, 'natives' | 'top'> => ({ natives: table, top });

/** The window's functions the agent calls: frames, timers, the clock, the observers and the listeners. */
export function windowOf(): TopNatives {
  if (!top) throw new TypeError('the window natives are not there: this is not a browser');
  return top;
}

/**
 * Calls `fn` in a microtask, queued by the browser's own function. Outside a browser (a unit test of a module
 * importing this one) there are no natives, and the global one is called.
 */
export function microtask(fn: () => void): void {
  if (top) Reflect.apply(top.microtask, globalThis, [fn]);
  else queueMicrotask(fn);
}

/**
 * Calls `fn` at the next animation frame of the top window, by the browser's own
 * requestAnimationFrame, which a page's wrapper (zone.js's) does not see; returns what cancels it.
 */
export function nextFrame(fn: (now: number) => void): () => void {
  let live = true;
  Reflect.apply(windowOf().raf, globalThis, [(now: number) => live && fn(now)]);
  return () => {
    live = false;
  };
}

/**
 * Adds `listener` to `target` by the browser's own addEventListener, past the page's wrappers;
 * `options.signal` takes it back, or `unlistenNative`.
 */
export const listenNative = (
  target: EventTarget,
  type: string,
  listener: (e: Event) => void,
  options?: AddEventListenerOptions | boolean
): void => void Reflect.apply(windowOf().listen, target, [type, listener, options]);

/** Removes a listener added by `listenNative`, by the browser's own removeEventListener. */
export const unlistenNative = (
  target: EventTarget,
  type: string,
  listener: (e: Event) => void,
  options?: EventListenerOptions | boolean
): void => void Reflect.apply(windowOf().unlisten, target, [type, listener, options]);

/** A mutation observer made by the browser's own constructor, whatever the page has put over `MutationObserver`. */
export const newObserver = (callback: MutationCallback): MutationObserver => new (windowOf().MO)(callback);

/** `observer.observe(target, options)`, by the browser's own function. */
export const observe = (observer: MutationObserver, target: Node, options: MutationObserverInit): void =>
  void Reflect.apply(windowOf().observe, observer, [target, options]);

/** `observer.takeRecords()`, by the browser's own function. */
export const takeRecords = (observer: MutationObserver): MutationRecord[] =>
  Reflect.apply(windowOf().takeRecords, observer, []);

/** `observer.disconnect()`, by the browser's own function. */
export const disconnect = (observer: MutationObserver): void => void Reflect.apply(windowOf().disconnect, observer, []);

/**
 * The computed style of `el`, by the browser's own `getComputedStyle`, called on the window of the element's
 * document: Web IDL takes the window the function is called on, whichever realm the function is of.
 */
export const computedStyle = (el: Element): CSSStyleDeclaration =>
  Reflect.apply(windowOf().computed, el.ownerDocument.defaultView ?? globalThis, [el]);

/**
 * The native function `self`'s `part:name` is, up its prototypes: the top window's own, or, in another
 * realm, the top window's of the interface the prototype names (`Symbol.toStringTag`), if it has `name`
 * of its own. The page may rename a prototype: a function that then refuses `self` is given up (`viaNative`).
 */
function nativeOf(self: object, key: string): Native | null {
  const proto: unknown = Object.getPrototypeOf(self);
  if (typeof proto !== 'object' || proto === null) return null;
  let cached = nativeCache.get(proto);
  if (!cached) nativeCache.set(proto, (cached = new Map()));
  let fn = cached.get(key);
  if (fn !== undefined) return fn;
  fn = null;
  const [part, prop] = key.split(':') as [Part, string];
  for (let p: unknown = proto; !fn && typeof p === 'object' && p !== null; p = Object.getPrototypeOf(p)) {
    const found = table.byProto.get(p);
    if (found) {
      fn = found.get(key) ?? null;
      continue;
    }
    if (typeof Object.getOwnPropertyDescriptor(p, prop)?.[part] !== 'function') continue;
    const tag: unknown = Object.getOwnPropertyDescriptor(p, Symbol.toStringTag)?.value;
    fn = (typeof tag === 'string' && table.byName.get(tag)?.get(key)) || null;
  }
  cached.set(key, fn);
  return fn;
}

/**
 * Runs `native` with `self`'s native function for `key`, or `otherwise` when there is none, or when it
 * refuses `self` (a TypeError: an interface the page renamed).
 */
export function viaNative<T>(self: object, key: string, native: (fn: Native) => T, otherwise: () => T): T {
  const fn = nativeOf(self, key);
  if (fn)
    try {
      return native(fn);
    } catch (e) {
      if (!(e instanceof TypeError) && (e as { name?: unknown } | null)?.name !== 'TypeError') throw e;
      nativeCache.get(Object.getPrototypeOf(self) as object)?.set(key, null);
    }
  return otherwise();
}

/**
 * Calls `self`'s method `name` with `args`, the page's native one: past the page's wrappers. Where no
 * native function is known for it, the method the page has is called.
 */
export function nativeCall<T>(self: object, name: string, ...args: unknown[]): T {
  return viaNative(
    self,
    `value:${name}`,
    fn => Reflect.apply(fn, self, args) as T,
    () => Reflect.apply(Reflect.get(self, name) as Native, self, args) as T
  );
}

/** `self`'s `name` read through the page's native getter, like `nativeCall`. */
export function nativeGet<T>(self: object, name: string): T {
  return viaNative(
    self,
    `get:${name}`,
    fn => Reflect.apply(fn, self, []) as T,
    () => Reflect.get(self, name) as T
  );
}

/** `self`'s `name` assigned through the page's native setter, like `nativeCall`. */
export function nativeSet(self: object, name: string, value: unknown): void {
  viaNative(
    self,
    `set:${name}`,
    fn => void Reflect.apply(fn, self, [value]),
    () => void Reflect.set(self, name, value)
  );
}
