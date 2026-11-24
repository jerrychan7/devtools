// Emulation.setTouchEmulationEnabled: what the page sees of its pointing device. As in Chrome (measured
// on 159), navigator.maxTouchPoints is the touch points given (1 by default; 0 is refused), and the
// `pointer`, `any-pointer`, `hover` and `any-hover` media features are a touch screen's, in style sheets
// and matchMedia(). A document loaded while it is on also has the touch event handlers (`ontouchstart`
// and the others) and document.createEvent('TouchEvent'), until it is unloaded: given here to the
// documents of a page loaded with it on (early.ts, touchHandlers). Touches from the mouse are
// Emulation.setEmitTouchEventsForMouse (input.ts).
import type { Protocol } from 'devtools-protocol';
import { CdpError } from '../../../core/session';
import { touchRewrite } from '../media';
import { rewriteMedia } from '../rewrite/rewrite';
import { onWindows, shadow, type PageWindow } from './windows';

/** The touch points emulated, or undefined when touch is not. */
let points: number | undefined;
let owner: object | undefined;

/** The touch points emulated, or undefined when touch is not. */
export const touchPoints = () => points;

function apply(w: PageWindow) {
  const n = points;
  shadow(w.navigator, 'maxTouchPoints', n === undefined ? undefined : { get: () => n, enumerable: false });
}

export function setTouch(
  session: object,
  params: Protocol.Emulation.SetTouchEmulationEnabledRequest | undefined
): void {
  if (params?.enabled) {
    const n = params.maxTouchPoints ?? 1;
    if (n < 1) throw new CdpError('Touch points must be greater than 0');
    points = n;
    owner = session;
  } else {
    points = undefined;
    owner = undefined;
  }
  onWindows('touch', apply);
  rewriteMedia('touch', points === undefined ? null : touchRewrite());
}

/** The session ends: its touch emulation goes. */
export function endTouch(session: object): void {
  if (owner === session) setTouch(session, undefined);
}

const HANDLERS = ['ontouchstart', 'ontouchend', 'ontouchmove', 'ontouchcancel'];

/** Each target's handlers, by name, with the listener calling each. */
const handlers = new WeakMap<object, Map<string, [unknown, EventListener]>>();

/**
 * The event handler properties as Chrome defines them (measured on 159: on Document.prototype,
 * HTMLElement.prototype, SVGElement.prototype, MathMLElement.prototype and the window itself, getters
 * and setters, enumerable), and createEvent('TouchEvent').
 */
function addHandlers(w: PageWindow) {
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

/** Marks our createEvent. */
const TOUCH_EVENT = Symbol('touch');

/** Gives the page's documents, those of its iframes that come later too, the touch event API (early.ts). */
export function touchHandlers(): void {
  onWindows('touchHandlers', addHandlers);
}
