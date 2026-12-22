// What the tests of matchMedia under an emulation share: a page that records the change events of the
// MediaQueryLists made in it, the emulations, and what reads the page.
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { openPage } from './conformance.ts';
import type { Env, Side, TestPage } from './conformance.ts';

/** The listeners a MediaQueryList gets: `add1` and `add2` are plain ones, `capture` is added with capture set. */
export type Listener = 'add1' | 'onchange' | 'capture' | 'add2';

export type Scheme = 'dark' | 'light';

/** A change event, as the listener that got it recorded it. */
export interface Change {
  /** The name the test gave the MediaQueryList. */
  label: string;
  listener: Listener;
  type: string;
  media: string;
  matches: boolean;
  /** The event's constructor's name: MediaQueryListEvent in Chrome. */
  event: string;
  /** Whether the event's target is the MediaQueryList the listener is on. */
  atTarget: boolean;
}

declare global {
  interface Window {
    /** The change events of the MediaQueryLists the tests make, in the order their listeners ran. */
    __mqChanges: Change[];
    /** Makes a MediaQueryList of `realm` (the page's own by default) for `query`, its events recorded as `label`. */
    __mqWatch(label: string, query: string, order?: Listener[], realm?: Window): void;
    /** The MediaQueryLists the tests watch, held here so that they do not depend on the garbage collector. */
    __mqKept: MediaQueryList[];
    /** What the listener of a MediaQueryList nobody holds got, as it wrote it. */
    __mqNoReference: [string, boolean][];
    /** A WeakRef to a MediaQueryList nobody holds: the garbage collector must take it, or the test proves nothing. */
    __mqControl: WeakRef<MediaQueryList>;
    /** Lets the page's frames go on, once inOneFrame has made its changes: gives whether one ran before that. */
    __resumeFrames(): Promise<boolean>;
  }
}

/** Installed in each test's page, once openPage has loaded the probe. */
function install(): void {
  const changes: Change[] = [];
  const kept: MediaQueryList[] = [];
  window.__mqChanges = changes;
  window.__mqKept = kept;
  window.__mqNoReference = [];
  window.__mqWatch = (label, query, order = ['add1', 'onchange', 'capture', 'add2'], realm = window) => {
    const mql = realm.matchMedia(query);
    kept.push(mql);
    const record = (listener: Listener) => (e: MediaQueryListEvent) => {
      changes.push({
        label,
        listener,
        type: e.type,
        media: e.media,
        matches: e.matches,
        event: e.constructor.name,
        atTarget: e.target === mql,
      });
    };
    for (const listener of order) {
      if (listener === 'onchange') mql.onchange = record(listener);
      else mql.addEventListener('change', record(listener), listener === 'capture');
    }
  };
}

/** A page of the test's own in `env`, with the probe loaded and the recorder installed. */
export async function openMediaPage(env: Env | undefined): Promise<TestPage> {
  assert.ok(env);
  const t = await openPage(env, []);
  await t.page.evaluate(install);
  return t;
}

/** Chrome's side, then ours: `run` emulates, measures and clears on the side it is given. */
export async function inTurn<T>(t: TestPage, run: (side: Side) => Promise<T>): Promise<{ chrome: T; ours: T }> {
  const chrome = await run(t.chrome);
  const ours = await run(t.ours);
  return { chrome, ours };
}

/**
 * Waits for three frames, by the end of which every change event of what was done before has come. The browser
 * evaluates the queries in a frame, after its callbacks at the latest, and fires their events before the callbacks of
 * the next one; ours come in the callbacks of the first frame, or with those events of the browser's.
 */
export const settle = (t: TestPage) =>
  t.page.evaluate(async () => {
    for (let i = 0; i < 3; i++) await new Promise(resolve => requestAnimationFrame(resolve));
  });

/** Whether each query matches in the page now. */
export const matchesNow = (t: TestPage, queries: string[]) =>
  t.page.evaluate(qs => qs.map(q => matchMedia(q).matches), queries);

/**
 * The color scheme the page does not have by default. Some machines' Chrome defaults to dark, others to light:
 * emulating the scheme the page already has changes nothing, so the tests emulate this one.
 */
export async function otherScheme(t: TestPage): Promise<Scheme> {
  const [darkNow] = await matchesNow(t, ['(prefers-color-scheme: dark)']);
  return darkNow ? 'light' : 'dark';
}

/** The change events recorded so far, taken out of the page. */
export const takeChanges = (t: TestPage) => t.page.evaluate(() => window.__mqChanges.splice(0));

/** Makes a MediaQueryList in the page, with its events recorded (see install). */
export const watch = (t: TestPage, label: string, query: string, order?: Listener[]) =>
  t.page.evaluate(
    (label: string, query: string, order?: Listener[]) => window.__mqWatch(label, query, order),
    label,
    query,
    order
  );

/** Each change as `label.listener=matches`, in the order it came. */
export const brief = (changes: Change[]) => changes.map(c => `${c.label}.${c.listener}=${c.matches}`);

/** The events of `label`'s listeners, in the order `order` names them, each with the matches it got. */
export const inOrder = (label: string, order: Listener[], matches: boolean) =>
  order.map(listener => `${label}.${listener}=${matches}`);

/** The four listeners of a MediaQueryList made by `watch`: in the order they were added, capture included. */
export const fourOf = (label: string, matches: boolean) =>
  inOrder(label, ['add1', 'onchange', 'capture', 'add2'], matches);

export const schemeEmulation = (scheme: Scheme): Protocol.Emulation.SetEmulatedMediaRequest => ({
  features: [{ name: 'prefers-color-scheme', value: scheme }],
});
export const DARK: Protocol.Emulation.SetEmulatedMediaRequest = {
  features: [{ name: 'prefers-color-scheme', value: 'dark' }],
};
export const LIGHT: Protocol.Emulation.SetEmulatedMediaRequest = {
  features: [{ name: 'prefers-color-scheme', value: 'light' }],
};
export const PRINT: Protocol.Emulation.SetEmulatedMediaRequest = { media: 'print' };
export const REDUCE: Protocol.Emulation.SetEmulatedMediaRequest = {
  features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
};
/** Emulates nothing: the page's own media again. */
export const NONE: Protocol.Emulation.SetEmulatedMediaRequest = {};
