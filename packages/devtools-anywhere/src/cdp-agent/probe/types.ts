import type { WorkerRegistry } from './workers';
import type { NativeTable } from './natives';
import type { CopyHolder } from './early-copy';

/** Global key the probe is installed under, so the CDP agent can find an earlier probe. */
export const PROBE_KEY = '__devtoolsAnywhereProbe__';

/** Values of `Runtime.consoleAPICalled` `type`. */
export type ConsoleType =
  | 'log'
  | 'debug'
  | 'info'
  | 'error'
  | 'warning'
  | 'dir'
  | 'dirxml'
  | 'table'
  | 'trace'
  | 'clear'
  | 'startGroup'
  | 'startGroupCollapsed'
  | 'endGroup'
  | 'assert'
  | 'count'
  | 'timeEnd';

export interface ConsoleEntry {
  kind: 'console';
  type: ConsoleType;
  args: unknown[];
  /** Milliseconds since epoch. */
  time: number;
  /** Raw `Error().stack` taken inside the console wrapper. */
  stack?: string | undefined;
  /** The same-origin iframe document whose console or window it came from; none for the top page. */
  inDocument?: Document | undefined;
}

export interface ExceptionEntry {
  kind: 'exception';
  text: string;
  error: unknown;
  time: number;
  stack?: string | undefined;
  /** The same-origin iframe document whose console or window it came from; none for the top page. */
  inDocument?: Document | undefined;
  url?: string;
  line?: number;
  column?: number;
}

export type LogEntry = ConsoleEntry | ExceptionEntry;

/**
 * A console call as the probe records it; the CDP agent turns it into a ConsoleEntry. Calls
 * that log nothing (no arguments, a passing assert, …) are not recorded.
 */
export interface ConsoleCall {
  kind: 'console';
  /** The console method called, or `debugger` for a `debugger` statement (shell mode). */
  type: string;
  /** Arguments as given; for count, countReset, time, timeLog and timeEnd, the label string first. */
  args: unknown[];
  /** `performance.now()` of the call. */
  time: number;
  /** Raw `Error().stack` taken inside the console wrapper. */
  stack?: string | undefined;
  /** The same-origin iframe document whose console or window it came from; none for the top page. */
  inDocument?: Document | undefined;
  /** count: the new count; timeLog and timeEnd: the timer's start, if it exists. */
  fact?: number | undefined;
}

/** What the probe records: console calls and uncaught exceptions, `time` being `performance.now()`. */
export type ProbeLog = ConsoleCall | ExceptionEntry;

/** CDP resource types of the requests the probe records. */
export type RequestType =
  | 'Fetch'
  | 'XHR'
  | 'Document'
  | 'Stylesheet'
  | 'Script'
  | 'Image'
  | 'Font'
  | 'Media'
  | 'Ping'
  | 'EventSource'
  | 'WebSocket'
  | 'Other';

/**
 * A request as the probe records it; the CDP agent turns it into a RequestRecord. Headers
 * are kept as the page gives them, and the response's MIME type and size come from them.
 */
export interface ProbeRequest extends Omit<
  RequestRecord,
  'requestHeaders' | 'responseHeaders' | 'mimeType' | 'encodedDataLength'
> {
  requestHeaders: Record<string, string> | Headers;
  /** From the shell's Service Worker (requests known from Resource Timing). */
  responseHeaders?: Record<string, string>;
  /** Response headers of fetch (Headers) and XHR (`getAllResponseHeaders()`). */
  headers?: Headers | string;
  /** Requests known from Resource Timing only. */
  mimeType?: string;
  /** Bytes on the wire; for fetch and XHR, the body's size, used when content-length is absent. */
  encodedDataLength?: number;
}

export interface RequestRecord {
  requestId: string;
  type: RequestType;
  /**
   * For requests the probe could not hook (documents, style sheets, scripts, images, …),
   * known only from their Resource Timing entry once they finished: the entry's
   * `initiatorType`. Headers and bodies of these requests are not available.
   */
  initiatorType?: string;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  postData?: string | undefined;
  /** The request has a body that is read afterwards: `postData` is set once it is. */
  hasPostData?: boolean;
  /** Stack of the code that started the request. */
  stack?: string | undefined;
  /** `performance.now()` at start, in milliseconds. */
  startTime: number;
  /** `Date.now()` at start. */
  wallTime: number;
  state: 'pending' | 'headers' | 'done' | 'failed';
  /** `performance.now()` when the response headers arrived. */
  responseTime?: number;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  /**
   * Response body: text, or the raw data of binary responses (decoded only when asked for);
   * absent when it was not captured (streaming or too large).
   */
  body?: string | Blob | undefined;
  /** The body was dropped to keep the total under the session's budget, like Chrome's eviction. */
  bodyEvicted?: boolean;
  encodedDataLength?: number;
  /** `performance.now()` when the response finished or failed. */
  endTime?: number;
  errorText?: string;
  /** Whether a failed request was stopped by the page (abort), not by an error. */
  canceled?: boolean;
  /** Why DevTools blocked the request (Network.setBlockedURLs). */
  blockedReason?: 'inspector';
  /** The same-origin iframe document that made the request; none for the top one's. */
  frame?: FrameTag;
  /** An EventSource's messages, oldest first; the oldest are dropped past `Probe.limits.socketEvents`. */
  messages?: EventSourceMessage[];
}

/** A message an EventSource received. */
export interface EventSourceMessage {
  /** `performance.now()` when it came. */
  time: number;
  name: string;
  id: string;
  data: string;
}

/**
 * Which document of a same-origin iframe a request belongs to, as the CDP agent names it: taken
 * when the request starts, so a request keeps the document that made it after a navigation.
 */
export interface FrameTag {
  frameId: string;
  loaderId: string;
  documentURL: string;
}

/** Something that happened on a WebSocket after it was created. */
export interface SocketEvent {
  type: 'sent' | 'received' | 'error';
  /** `performance.now()` when it happened. */
  time: number;
  /** Payload as given to `send()` or carried by the `message` event: a string, Blob, ArrayBuffer or view. */
  data?: unknown;
}

export interface SocketRecord {
  requestId: string;
  url: string;
  /** Stack of the code that created the socket. */
  stack?: string | undefined;
  /** `performance.now()` at creation. */
  startTime: number;
  /** `Date.now()` at creation. */
  wallTime: number;
  /** `performance.now()` when the connection opened. */
  openTime?: number;
  /** `performance.now()` when the connection closed. */
  closeTime?: number;
  /** Frames and errors, oldest first; the oldest are dropped past `Probe.limits.socketEvents`. */
  events: SocketEvent[];
  /** The net error DevTools failed the connection with (offline), without making it. */
  failed?: string | undefined;
}

export interface ListenerRecord {
  type: string;
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
  passive: boolean;
  once: boolean;
  /** The signal the listener was added with: once it is aborted, the browser has removed the listener. */
  signal: AbortSignal | undefined;
}

/**
 * What DevTools does to a request about to be made (Network.setBlockedURLs, setExtraHTTPHeaders,
 * setCacheDisabled, offline, the user agent): set by the agent. Headers and the cache apply to
 * fetch() and XHR only; sendBeacon(), EventSource and WebSocket are only failed.
 */
export interface Intercept {
  /** Fails the request without making it, with these fields in its record. */
  fail?: Partial<ProbeRequest>;
  /** Bypasses the HTTP cache (fetch() only). */
  noCache?: boolean;
}

/** @internal See {@link Probe.animation}. */
export interface AnimationNatives {
  play: Animation['play'];
  pause: Animation['pause'];
  rate: PropertyDescriptor | undefined;
  time: PropertyDescriptor | undefined;
}

/** @internal See {@link Probe.css}. */
export interface CssNatives {
  CSS: typeof CSS;
  supports: (typeof CSS)['supports'];
}

/** @internal See {@link Probe.top}. */
export interface TopNatives {
  show: HTMLElement['showPopover'] | undefined;
  hide: HTMLElement['hidePopover'] | undefined;
  listen: EventTarget['addEventListener'];
  unlisten: EventTarget['removeEventListener'];
  MO: typeof MutationObserver;
  observe: MutationObserver['observe'];
  disconnect: MutationObserver['disconnect'];
  takeRecords: MutationObserver['takeRecords'];
  attach: Element['attachShadow'];
  setAttr: Element['setAttribute'];
  matches: Element['matches'];
  raf: typeof requestAnimationFrame;
  timeout: typeof setTimeout;
  microtask: typeof queueMicrotask;
  computed: typeof getComputedStyle;
  /** `performance.now`, bound to `performance`. */
  now: () => number;
}

/** @internal */
export interface Probe extends CopyHolder {
  version: 1;
  /**
   * natives.ts's hide(): a proxy of a function of a window whose text Function.prototype.toString gives as
   * the browser's, through the one mask of that window, which the early bundle (another script) uses too.
   */
  mask: <F extends Function>(w: Window & typeof globalThis, target: F, handler: ProxyHandler<F>) => F;
  /** Console calls and uncaught exceptions. */
  logs: ProbeLog[];
  /** Fetch/XHR requests and the others seen by Resource Timing; records are updated in place. */
  requests: ProbeRequest[];
  /** WebSockets; records are updated in place. */
  sockets: SocketRecord[];
  /** Subscribes to new log entries. Returns an unsubscribe function. */
  onLog(listener: (entry: ProbeLog) => void): () => void;
  /** Subscribes to request creation and every later state change. */
  onRequest(listener: (record: ProbeRequest) => void): () => void;
  /** Subscribes to WebSocket creation and every later change. */
  onSocket(listener: (record: SocketRecord) => void): () => void;
  clearLogs(): void;
  /**
   * Captures the console calls and uncaught errors of a same-origin iframe's document, as for the
   * top page; entries name the document. Records its shadow roots too, as {@link shadowRoots}.
   * Once per window: called again for one already hooked (one kept across a navigation, as from
   * the initial about:blank), it does nothing. What the document logged before is not captured.
   */
  hookWindow(win: Window & typeof globalThis): void;
  /** Every shadow root attached since the probe ran, including closed ones. */
  shadowRoots: WeakMap<Element, ShadowRoot>;
  /** Subscribes to shadow roots being attached. */
  onShadowRoot(listener: (root: ShadowRoot) => void): () => void;
  /**
   * Subscribes to animations being made with `animate()` or `new Animation()`, played, paused,
   * cancelled, reversed, finished, or given a rate, a time or an effect; and to effects given another
   * timing or other keyframes, which are told of themselves.
   */
  onAnimation(listener: (changed: Animation | AnimationEffect) => void): () => void;
  /**
   * `Animation.prototype`'s own `play`, `pause` and accessors of `playbackRate` and `currentTime`,
   * taken before the probe's hooks and any the page added later: the Animation domain's changes are
   * not seen by the page, as in Chrome. Undefined without `Animation` (or from an older probe).
   */
  animation?: AnimationNatives | undefined;
  /**
   * The `CSS` namespace and its `supports`, taken before the page's code: the CSS domain asks it
   * whether a name the page gives setProperty() or removeProperty() is a property's, and which
   * commented-out declarations parse, whatever the page puts in `window.CSS` later.
   * Undefined without `CSS` (or from an older probe).
   */
  css?: CssNatives | undefined;
  /**
   * `showPopover`, `hidePopover`, `addEventListener`, `removeEventListener`, `MutationObserver` and its `observe`,
   * `disconnect` and `takeRecords`, `attachShadow`, `setAttribute`, `matches`, `requestAnimationFrame`,
   * `setTimeout`, `queueMicrotask`, `getComputedStyle` and `performance.now`, taken before the probe's hooks and
   * the page's code: the vision deficiency mask goes on top and follows the top layer without the page seeing or
   * changing it, and the agent's frames, timers and observers are not the page's. Undefined from an older probe.
   */
  top?: TopNatives | undefined;
  /**
   * The functions of the page's interfaces the agent calls (natives.ts), taken before the page's code, as `top`
   * is. Undefined from an older probe.
   */
  natives?: NativeTable | undefined;
  /**
   * What matchMedia() reports while media is emulated (Emulation.setEmulatedMedia): `set` gives the rewrite of
   * the page's media queries (null for none), and the query lists whose results change get a change event in
   * an animation frame callback of the next frame (Chrome dispatches its own before that frame's callbacks, see
   * media.ts). Hooked with the probe, in every window it hooks. Undefined from an older probe.
   */
  media?: { set(rewrite: ((text: string) => string) | null): void } | undefined;
  /**
   * Takes the records of the agent's own writes out of `records`, in place, before a mutation observer of the page's
   * gets them (its callback, which is not called when none are left, or `takeRecords()`); set by the agent. Asked in
   * every window the probe hooks. An older probe does not ask it.
   */
  onRecords?: ((records: MutationRecord[]) => void) | undefined;
  /** Event listeners currently registered with addEventListener, per target. */
  listeners: WeakMap<EventTarget, ListenerRecord[]>;
  /** URLs of devtools-anywhere's own resources (bundle, frontend), left out of the Network panel. */
  ownUrls: Set<string>;
  /** The page's fetch before it was hooked: DevTools' own requests stay out of the Network panel. */
  fetch: typeof fetch;
  /** Asked before each hooked request or WebSocket is made; set by the agent. */
  intercept?:
    | ((url: string, type: RequestType, setHeader: (name: string, value: string) => void) => Intercept | undefined)
    | undefined;
  /** The page's WebSocket before it was hooked: DevTools' own connections are not recorded. */
  WebSocket: typeof WebSocket;
  /**
   * Hooks the network APIs of a same-origin iframe's window like the top one's: its requests are
   * recorded here, tagged with what `frame` returns when each starts. Called again for a window
   * already hooked (one kept across a navigation), it only replaces `frame`.
   */
  hookNetwork(win: Window & typeof globalThis, frame: () => FrameTag): void;
  /**
   * The dedicated workers the page started with the worker agent in front of its script (workers.ts).
   * Undefined when the probe has no bundle next to it, or from an older probe.
   */
  workers?: WorkerRegistry | undefined;
  /** WebMCP tools registered with `document.modelContext.registerTool`, by name. */
  tools: Map<string, ToolRecord>;
  /**
   * How many entries each list keeps, the oldest dropped first, and how large a body is kept:
   * coarse bounds until a CDP session mounts and sets its own.
   */
  limits: ProbeLimits;
}

export interface ProbeLimits {
  logs: number;
  requests: number;
  sockets: number;
  /** Per WebSocket. */
  socketEvents: number;
  /** Bytes of one response body (or request body read afterwards); larger ones are not kept. */
  body: number;
}

export interface ToolRecord {
  /** Raw `Error().stack` taken inside the registerTool wrapper. */
  stack?: string | undefined;
  /**
   * What the tool's `execute` returned or threw, one entry per call in the order they
   * settled, taken by the invocation they belong to: the browser's `executeTool` gives
   * results as JSON text, and errors only as the fact that the tool failed.
   */
  outcomes: ToolOutcome[];
}

export interface ToolOutcome {
  threw: boolean;
  value: unknown;
}
