// Emulation.setIdleOverride: the states IdleDetector gives. As in Chrome (measured on 159), a detector
// still needs the permission and start() to have them; once started, it reads the override's states,
// and gets a `change` event each time they change, when the override is set or cleared too, one
// started before the override as well. Done by the getters of IdleDetector.prototype and its start(),
// which notes the detectors started, replaced once the agent is loaded (watchIdleDetectors): the
// detectors started before that are not seen.
import type { Protocol } from 'devtools-protocol';
import { onWindows, type PageWindow } from './windows';

type States = { user: 'active' | 'idle'; screen: 'locked' | 'unlocked' };

interface Detector extends EventTarget {
  readonly userState: string | null;
  readonly screenState: string | null;
}

let override: States | undefined;
let owner: object | undefined;

/** The browser's descriptors of each window's prototype, put back when the override goes. */
const originals = new WeakMap<object, Record<string, PropertyDescriptor>>();
/** The detectors started, with the states they gave last. */
const started = new Map<Detector, [string | null, string | null]>();

const KEYS = ['userState', 'screenState', 'start'] as const;

/** The browser's value of `key` for `detector`. */
function native(detector: Detector, key: 'userState' | 'screenState'): string | null {
  for (let proto = Object.getPrototypeOf(detector) as object | null; proto; proto = Object.getPrototypeOf(proto)) {
    const get = originals.get(proto)?.[key]?.get;
    if (get) return get.call(detector) as string | null;
  }
  return Reflect.get(detector, key) as string | null;
}

/** What `detector` gives now: nothing before it is started (or after it is stopped), else the override's. */
function states(detector: Detector): [string | null, string | null] {
  const user = native(detector, 'userState');
  const screen = native(detector, 'screenState');
  if (user === null || !override) return [user, screen];
  return [override.user, override.screen];
}

function apply(w: PageWindow) {
  const ctor = (w as unknown as { IdleDetector?: { prototype: object } }).IdleDetector;
  if (!ctor) return;
  const proto = ctor.prototype;
  if (originals.has(proto)) return;
  const saved: Record<string, PropertyDescriptor> = {};
  for (const key of KEYS) {
    const d = Object.getOwnPropertyDescriptor(proto, key);
    if (d) saved[key] = d;
  }
  originals.set(proto, saved);
  const start = saved['start']?.value as ((this: Detector, ...args: unknown[]) => Promise<void>) | undefined;
  const replaced = {
    userState: {
      get(this: Detector) {
        return states(this)[0];
      },
    },
    screenState: {
      get(this: Detector) {
        return states(this)[1];
      },
    },
    start: {
      value: {
        start(this: Detector, ...args: unknown[]) {
          const result = (start as NonNullable<typeof start>).apply(this, args);
          started.set(this, [null, null]);
          return result;
        },
      }.start,
    },
  };
  for (const key of KEYS) {
    const d = saved[key];
    if (d) Object.defineProperty(proto, key, { ...d, ...replaced[key] });
  }
}

/** Fires `change` on the started detectors whose states changed. */
function notify() {
  for (const [detector, last] of started) {
    const now = states(detector);
    if (now[0] === null) {
      // Stopped (its signal aborted): no longer told.
      if (last[0] !== null) started.delete(detector);
      continue;
    }
    if (now[0] === last[0] && now[1] === last[1]) continue;
    started.set(detector, now);
    detector.dispatchEvent(new Event('change'));
  }
}

/** Sets the override or, with undefined, clears it. */
export function setIdle(session: object, params: Protocol.Emulation.SetIdleOverrideRequest | undefined): void {
  // The states the detectors gave, read before the getters change.
  for (const detector of started.keys()) started.set(detector, states(detector));
  override = params && {
    user: params.isUserActive ? 'active' : 'idle',
    screen: params.isScreenUnlocked ? 'unlocked' : 'locked',
  };
  owner = params ? session : undefined;
  notify();
}

/**
 * Notes the detectors the page starts from now on, in each of its windows, so that an override set
 * later changes them too, as in Chrome (measured on 159: a detector started before the override reads
 * it and gets a change event). Without an override, they give the browser's states.
 */
export function watchIdleDetectors(): void {
  onWindows('idle', apply);
}

/** The session ends: its override goes. */
export function endIdle(session: object): void {
  if (owner === session) setIdle(session, undefined);
}
