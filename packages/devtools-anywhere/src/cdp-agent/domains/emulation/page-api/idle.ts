// Emulation.setIdleOverride: the states IdleDetector gives. As in Chrome (measured on 159), a detector
// still needs the permission and start() to have them; once started, it reads the override's states,
// and gets a `change` event each time they change, when the override is set or cleared too, one
// started before the override as well. Done by the getters of IdleDetector.prototype and its start(),
// which notes the detectors started, replaced once the agent is loaded (watchIdleDetectors), or
// before the page's scripts by the early bundle when it runs (idle-realm.ts): the detectors started
// before either are not seen.
import type { Protocol } from 'devtools-protocol';
import { earlyHandle } from './early-handle';
import { idleState, states, wrapIdle } from './idle-realm';
import { onWindows, type PageWindow } from './windows';

/** What the getters read: the early bundle's, when it wrapped them before the agent. */
const state = earlyHandle(globalThis)?.idle ?? idleState();
let owner: object | undefined;

const apply = (w: PageWindow) => wrapIdle(w, state);

/** Fires `change` on the started detectors whose states changed. */
function notify() {
  for (const [detector, last] of state.started) {
    const now = states(state, detector);
    if (now[0] === null) {
      // Stopped (its signal aborted): no longer told.
      if (last[0] !== null) state.started.delete(detector);
      continue;
    }
    if (now[0] === last[0] && now[1] === last[1]) continue;
    state.started.set(detector, now);
    detector.dispatchEvent(new Event('change'));
  }
}

/** Sets the override or, with undefined, clears it. */
export function setIdle(session: object, params: Protocol.Emulation.SetIdleOverrideRequest | undefined): void {
  // The states the detectors gave, read before the getters change.
  for (const detector of state.started.keys()) state.started.set(detector, states(state, detector));
  state.override = params && {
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
