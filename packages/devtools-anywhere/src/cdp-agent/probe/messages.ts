// Messages between the agent and shell mode's Service Worker (service-worker.ts). No DOM types: the worker is
// type-checked with the WebWorker library.
/** Type of the message shell mode's Service Worker posts the page with what it saw of a request. */
export const RESPONSE_DETAILS = 'devtools-anywhere:response';
/** That message: the headers and status the page's fetch/XHR hooks cannot read themselves. */
export interface ResponseDetails {
  type: typeof RESPONSE_DETAILS;
  url: string;
  requestHeaders: Record<string, string>;
  status: number;
  statusText: string;
  responseHeaders: Record<string, string>;
  /** Set when the worker failed the request (DevTools blocked it, or has the page offline), as Chrome reports it. */
  errorText?: string;
  blockedReason?: 'inspector';
  /** The failed request is the navigation of the frame of the document told, which it made itself. */
  navigation?: boolean;
}

/**
 * Type of the message the agent posts shell mode's Service Worker with what DevTools changes about the page's
 * requests (Network.setBlockedURLs, offline, setExtraHTTPHeaders, setCacheDisabled): the worker applies it to the
 * requests it sees, which the probe's fetch() and XHR hooks do not (sw-conditions.ts).
 */
export const NETWORK_CONDITIONS = 'devtools-anywhere:network-conditions';

/** What one DevTools session blocks and has offline. */
export interface SessionConditions {
  /** setBlockedURLs' `urlPatterns`: URLPattern strings, the first match deciding. */
  patterns: { urlPattern: string; block: boolean }[];
  /** setBlockedURLs' `urls`, as the sources of regular expressions. */
  wildcards: string[];
  /** Offline for every request (true), for those matching a rule's URLPattern (the first match deciding), or not. */
  offline: boolean | { urlPattern?: string | undefined; offline: boolean }[];
}

/** That message: every session's conditions, the headers they add, and whether one disabled the cache. */
export interface NetworkConditions {
  type: typeof NETWORK_CONDITIONS;
  sessions: SessionConditions[];
  headers: Record<string, string>;
  cacheDisabled: boolean;
  /** devtools-anywhere's own URLs (the probe, the bundle, the worker agent): left alone, as DevTools' are in Chrome. */
  own: string[];
  /** The tab whose DevTools these are (probe/shell.ts, tabId): other tabs' shells keep theirs, as in Chrome. */
  tab: string;
}

/**
 * Type of the message each document under shell mode posts the worker as it starts, with its tab's id (`tab`): the
 * worker finds the conditions of a request by the tab of the document that made it.
 */
export const CLIENT_TAB = 'devtools-anywhere:client-tab';
