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
 * The worker agent's word that the page's script failed, `{ [HELLO]: FAILED, failed }` (see
 * {@link PortMessage.failed}), posted as the worker's own: after the worker's messages before it
 * and before those after it, as the browser's error event comes (the probe's listener takes it).
 */
export const FAILED = 'failed';

/**
 * After the kind in the hash: the page's client asked to hold the worker till it is told to run
 * (Target.setAutoAttach's waitForDebuggerOnStart), as Chrome holds a new worker.
 */
export const WAIT = 'w';

/**
 * After the page's script's URL in the hash: `&ua=` and the page's user agent override as JSON
 * ({@link PageUserAgent}), which Chrome gives the workers started while it is on.
 */
export const UA_PARAM = '&ua=';

/**
 * After the page's script's URL in the hash: `&offline=` and what the page's sessions have offline
 * (PortMessage.pageOffline) as JSON, so that the worker's first requests fail as Chrome's would.
 */
export const OFFLINE_PARAM = '&offline=';

/**
 * After the page's script's URL in the hash: `&timelocale=` and the page's time zone and locale
 * overrides as JSON (PortMessage.timeLocale), which Chrome gives its workers too.
 */
export const TIME_LOCALE_PARAM = '&timelocale=';

/** The page's user agent override, as a worker started under it sees it. */
export interface PageUserAgent {
  userAgent: string;
  /** The override's client hints platform, brands and mobile, if it had any. */
  meta?: { platform: string; mobile: boolean; brands: { brand: string; version: string }[] } | undefined;
}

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
   * Probe → worker, on its own port: what the page's sessions have offline, each as
   * Network.emulateNetworkConditions(ByRule) set it (probe/sw-conditions.ts, offlineFor).
   */
  pageOffline?: (boolean | { urlPattern?: string | undefined; offline?: boolean | undefined }[])[];
  /** Probe → worker, on its own port: the page's time zone and locale overrides, as they change. */
  timeLocale?: { timeZone?: string | undefined; locale?: string | undefined };
  /**
   * Worker → page, with {@link FAILED} as the worker's own message, not on a port: the page's
   * script failed, as the browser tells the page with an error event on the Worker: a plain Event
   * (the script failed to load, or a module to parse), or an ErrorEvent of these fields.
   */
  failed?: { message?: string; filename?: string; lineno?: number; colno?: number };
}
