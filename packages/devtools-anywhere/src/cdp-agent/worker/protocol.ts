/**
 * The contract between the page and its dedicated workers' agents (docs/design.md, "Dedicated
 * workers"): the probe starts each same-origin worker with the worker agent's script
 * ({@link WORKER_SCRIPT}) in front of the page's, and hands it a MessagePort, over which the
 * page's agent opens a CDP session for each client that attaches the worker's target.
 */

/** The worker agent's script, built next to the bundle (build.ts). */
export const WORKER_SCRIPT = 'devtools-anywhere-worker.js';

/** The key of the first message the page posts to a worker it started: `{ [HELLO]: 1 }`, with the port. */
export const HELLO = '__devtoolsAnywhereWorker';

/**
 * What the worker agent's URL carries after `#`: `c` or `m` (a classic or a module worker), then the
 * URL of the page's script, encoded.
 */
/**
 * The worker agent's first message to the page, `{ [HELLO]: UP }`, posted as the worker's own as
 * soon as it runs: the worker started (the probe's listener takes it before the page's).
 */
export const UP = 'up';

/**
 * After the kind in the hash: the page's client asked to hold the worker till it is told to run
 * (Target.setAutoAttach's waitForDebuggerOnStart), as Chrome holds a new worker.
 */
export const WAIT = 'w';

export const CLASSIC = 'c';
export const MODULE = 'm';

/** A message over the port, both ways. */
export interface PortMessage {
  /** The session: one per client that attaches the target. */
  s?: string;
  /** A CDP message on the session (without `sessionId`). */
  m?: string;
  /** Page → worker: opens the session `s`. */
  open?: 1;
  /** Page → worker: ends the session `s`, as when a client leaves Chrome. */
  close?: 1;
  /** Worker → page: the page's script was loaded (a blob URL it was given may be revoked now). */
  loaded?: 1;
  /** Worker → page: the worker closed itself. */
  closed?: 1;
  /** Worker → page: the worker was told to run (Runtime.runIfWaitingForDebugger). */
  resumed?: 1;
  /**
   * Worker → page: the page's script failed, as the browser tells the page with an error event on
   * the Worker: a plain Event (the script failed to load, or a module to parse), or an ErrorEvent
   * of these fields.
   */
  failed?: { message?: string; filename?: string; lineno?: number; colno?: number };
}
