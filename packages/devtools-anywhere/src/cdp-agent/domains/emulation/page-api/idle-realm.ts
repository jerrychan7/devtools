// The IdleDetector wrapping of Emulation.setIdleOverride (idle.ts). This part imports nothing, so
// that the early bundle (early-entry.ts) puts it in place before the page's scripts, and the agent
// takes its state over: the detectors those scripts start are then seen.

export type States = { user: 'active' | 'idle'; screen: 'locked' | 'unlocked' };

export interface Detector extends EventTarget {
  readonly userState: string | null;
  readonly screenState: string | null;
}

/** What the wrapped getters read: shared by the early bundle and the agent, which takes it over. */
export interface IdleState {
  override: States | undefined;
  /** The browser's descriptors of each window's prototype. */
  originals: WeakMap<object, Record<string, PropertyDescriptor>>;
  /** The detectors started, with the states they gave last. */
  started: Map<Detector, [string | null, string | null]>;
}

/** A state with no override and no detector. */
export const idleState = (): IdleState => ({ override: undefined, originals: new WeakMap(), started: new Map() });

const KEYS = ['userState', 'screenState', 'start'] as const;

/** The browser's value of `key` for `detector`. */
function native(state: IdleState, detector: Detector, key: 'userState' | 'screenState'): string | null {
  for (let proto = Object.getPrototypeOf(detector) as object | null; proto; proto = Object.getPrototypeOf(proto)) {
    const get = state.originals.get(proto)?.[key]?.get;
    if (get) return get.call(detector) as string | null;
  }
  return Reflect.get(detector, key) as string | null;
}

/** What `detector` gives now: nothing before it is started (or after it is stopped), else the override's. */
export function states(state: IdleState, detector: Detector): [string | null, string | null] {
  const user = native(state, detector, 'userState');
  const screen = native(state, detector, 'screenState');
  const { override } = state;
  if (user === null || !override) return [user, screen];
  return [override.user, override.screen];
}

/** Replaces the getters and start() of `w`'s IdleDetector.prototype, once. */
export function wrapIdle(w: Window, state: IdleState) {
  const ctor = (w as unknown as { IdleDetector?: { prototype: object } }).IdleDetector;
  if (!ctor) return;
  const proto = ctor.prototype;
  if (state.originals.has(proto)) return;
  const saved: Record<string, PropertyDescriptor> = {};
  for (const key of KEYS) {
    const d = Object.getOwnPropertyDescriptor(proto, key);
    if (d) saved[key] = d;
  }
  state.originals.set(proto, saved);
  const start = saved['start']?.value as ((this: Detector, ...args: unknown[]) => Promise<void>) | undefined;
  const replaced = {
    userState: {
      get(this: Detector) {
        return states(state, this)[0];
      },
    },
    screenState: {
      get(this: Detector) {
        return states(state, this)[1];
      },
    },
    start: {
      value: {
        start(this: Detector, ...args: unknown[]) {
          const result = (start as NonNullable<typeof start>).apply(this, args);
          state.started.set(this, [null, null]);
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
