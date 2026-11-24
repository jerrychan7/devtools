// The touch event API of a document loaded with touch emulation on (touch.ts). This part imports
// nothing, so that the early bundle (early-entry.ts) adds it before the page's scripts; added once,
// the agent leaves it as it is.

const HANDLERS = ['ontouchstart', 'ontouchend', 'ontouchmove', 'ontouchcancel'];

/** Each target's handlers, by name, with the listener calling each. */
const handlers = new WeakMap<object, Map<string, [unknown, EventListener]>>();

/**
 * The event handler properties as Chrome defines them (measured on 159: on Document.prototype,
 * HTMLElement.prototype, SVGElement.prototype, MathMLElement.prototype and the window itself, getters
 * and setters, enumerable), and createEvent('TouchEvent').
 */
export function addHandlers(w: Window & typeof globalThis) {
  const descriptor = (name: string): PropertyDescriptor => ({
    get(this: object) {
      return handlers.get(this)?.get(name)?.[0] ?? null;
    },
    set(this: EventTarget, value: unknown) {
      let own = handlers.get(this);
      if (!own) handlers.set(this, (own = new Map()));
      const before = own.get(name);
      if (before) this.removeEventListener(name.slice(2), before[1]);
      own.delete(name);
      if (typeof value !== 'function') return;
      const listener: EventListener = function (this: EventTarget, event) {
        if ((value as (e: Event) => unknown).call(this, event) === false) event.preventDefault();
      };
      own.set(name, [value, listener]);
      this.addEventListener(name.slice(2), listener);
    },
    enumerable: true,
    configurable: true,
  });
  const protos = [
    w.Document,
    w.HTMLElement,
    w.SVGElement,
    (w as { MathMLElement?: { prototype: object } }).MathMLElement,
  ]
    .map(c => c?.prototype)
    .filter((p): p is object => !!p);
  for (const target of [...protos, w])
    for (const name of HANDLERS)
      if (!Object.getOwnPropertyDescriptor(target, name)) Object.defineProperty(target, name, descriptor(name));
  const create = w.Document.prototype.createEvent;
  if (Reflect.get(create, TOUCH_EVENT) === true) return;
  const createEvent = {
    createEvent(this: Document, type: string) {
      // The event is initialized here, unlike Chrome's: a page cannot make one that is not.
      if (String(type).toLowerCase() === 'touchevent') return new w.TouchEvent('');
      return create.call(this, type);
    },
  }.createEvent;
  Object.defineProperty(createEvent, TOUCH_EVENT, { value: true });
  Object.defineProperty(w.Document.prototype, 'createEvent', {
    value: createEvent,
    writable: true,
    configurable: true,
    enumerable: true,
  });
}

/** Marks our createEvent, the early bundle's or the agent's: a string, the same in both. */
const TOUCH_EVENT = '__devtoolsAnywhereTouch__';

/** Puts `points` as navigator.maxTouchPoints of `w`, or with undefined, the browser's back. */
export function shadowTouchPoints(w: Window, points: number | undefined) {
  if (points === undefined) Reflect.deleteProperty(w.navigator, 'maxTouchPoints');
  else
    Object.defineProperty(w.navigator, 'maxTouchPoints', { get: () => points, enumerable: false, configurable: true });
}
