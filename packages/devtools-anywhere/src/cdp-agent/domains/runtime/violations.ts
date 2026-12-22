import type { Protocol } from 'devtools-protocol';
import { CdpError, type CdpSession } from '../../core/session';

/** What a `long-animation-frame` entry tells of one script it ran (lib.dom lacks the type). */
interface ScriptTiming {
  invokerType: string;
  invoker: string;
  duration: number;
  startTime: number;
  forcedStyleAndLayoutDuration: number;
  sourceURL: string;
  /** Where the invoked function starts in its script, in characters; -1 when unknown. */
  sourceCharPosition?: number;
  /** The invoked function's name; '' for an anonymous one. */
  sourceFunctionName?: string;
}

function isScriptTiming(value: unknown): value is ScriptTiming {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof Reflect.get(value, 'invoker') === 'string' &&
    typeof Reflect.get(value, 'duration') === 'number'
  );
}

/** Handlers Chrome holds to the recurring threshold: called over and over, each run must be short. */
const RECURRING = new Set([
  'requestAnimationFrame',
  'setInterval',
  'scroll',
  'wheel',
  'mousemove',
  'pointermove',
  'touchmove',
  'resize',
]);

/**
 * The name Chrome gives a script's handler: `'setTimeout' handler took 249ms`. A
 * `TimerHandler:setTimeout` callback is its timer's, an event listener (`BODY.onclick`) its
 * event's; scripts that ran on their own (a parsed `<script>`, a promise reaction) are not handlers.
 */
function handlerName({ invokerType, invoker }: ScriptTiming): string | undefined {
  if (invokerType === 'event-listener') return /\.on([^.]+)$/.exec(invoker)?.[1];
  if (invokerType !== 'user-callback') return undefined;
  if (invoker.startsWith('TimerHandler:')) return invoker.slice('TimerHandler:'.length);
  if (invoker === 'FrameRequestCallback') return 'requestAnimationFrame';
  if (invoker === 'IdleRequestCallback') return 'requestIdleCallback';
  return undefined;
}

/** Reads a source the page loaded, without showing on Network; rejects when it cannot. */
export type SourceLoader = (url: string) => Promise<string>;

/**
 * The page's controlling Service Worker, read through the browser's own getters (taken now), not
 * properties the page may have replaced; null when there is none or it cannot be read.
 */
function controllerReader(win: Window): () => ServiceWorker | null {
  const realm = win as Window & typeof globalThis;
  const container = Object.getOwnPropertyDescriptor(realm.Navigator?.prototype ?? {}, 'serviceWorker')?.get;
  const controller = Object.getOwnPropertyDescriptor(realm.ServiceWorkerContainer?.prototype ?? {}, 'controller')?.get;
  return () => {
    try {
      const sw: unknown = container?.call(win.navigator);
      return sw ? ((controller?.call(sw) as ServiceWorker | null | undefined) ?? null) : null;
    } catch {
      return null;
    }
  };
}

/**
 * A {@link SourceLoader} that only reads the HTTP cache, with `fetch` (the probe's unhooked one): a
 * miss fails rather than asking the server again. `only-if-cached` needs a same-origin request, so
 * another origin's script fails too. The cache mode only applies after the page's Service Worker:
 * a page it controls gets a fetch event for the request, which the worker may answer from the
 * network (with the user's cookies). While `win` has a controller, nothing is read.
 */
export function cachedSource(fetch: (url: string, init: RequestInit) => Promise<Response>, win: Window): SourceLoader {
  const controller = controllerReader(win);
  return async url => {
    if (controller()) throw new Error('The page is controlled by a Service Worker');
    const res = await fetch(url, { cache: 'only-if-cached', mode: 'same-origin', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.text();
  };
}

/** How long an entry waits for its script's source before it goes out without a line. */
const LOAD_TIMEOUT = 1000;
/** Sources whose line starts are kept, the least recently used dropped first. */
const MAX_SOURCES = 8;

interface Source {
  text: string;
  starts: number[];
}

const withoutFragment = (url: string) => url.replace(/#.*$/s, '');

/** Where each line starts in a source, in characters. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** The 0-based line holding character `offset`. */
function lineAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? Infinity) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * `Log.startViolationsReport`: Chrome's `[Violation]` console messages for slow handlers and forced
 * reflows, from the scripts `long-animation-frame` entries attribute their time to. Like Chrome, a
 * handler over its threshold is `'<name>' handler took <n>ms`, a reflow `Forced reflow while
 * executing JavaScript took <n>ms`. A handler's entry carries, as in Chrome, its script's URL and the
 * 0-based line its function starts on (see lineOf): the entry's character offset mapped through the
 * script's text, read with `loadSource` (the last few kept). Without it (no loader, not cached, a
 * load slower than LOAD_TIMEOUT, an inline script that cannot be told apart, an offset of -1) the
 * entry has the URL alone, or nothing. Chrome puts no location on a forced reflow, nor a stack trace
 * on either.
 */
export function registerViolations(session: CdpSession, win: Window, loadSource?: SourceLoader) {
  let observer: PerformanceObserver | null = null;
  session.onReset(() => {
    observer?.disconnect();
    observer = null;
  });

  /** Text and line starts per source URL, the most recently used last; null when it cannot be read. */
  const sources = new Map<string, Promise<Source | null>>();
  /** Entries go out in the order they were seen, each waiting at most LOAD_TIMEOUT for a source. */
  let queue: Promise<unknown> = Promise.resolve();
  /** Bumped on reset: entries still waiting then are dropped. */
  let generation = 0;
  session.onReset(() => {
    sources.clear();
    generation++;
  });

  /** The document's URL when it loaded, without fragment: a history change does not move its scripts. */
  const navigation = win.performance.getEntriesByType('navigation')[0];
  const documentUrl = withoutFragment(navigation?.name || win.location.href);

  function sourceOf(url: string): Promise<Source | null> {
    let source = sources.get(url);
    if (source) sources.delete(url);
    else
      source = loadSource
        ? loadSource(url).then(
            text => ({ text, starts: lineStarts(text) }),
            () => null
          )
        : Promise.resolve(null);
    sources.set(url, source);
    for (const old of sources.keys()) {
      if (sources.size <= MAX_SOURCES) break;
      sources.delete(old);
    }
    return source;
  }

  /**
   * The inline script (no `src`) an offset of a handler named `name` is into: the only one whose text
   * has a parameter list there, right after that name (`function name(`) unless anonymous.
   */
  function inlineScript(offset: number, name: string): HTMLScriptElement | undefined {
    const candidates = [...win.document.scripts].filter(
      el =>
        !el.src &&
        // The offset is at the function's parameter list.
        el.text[offset] === '(' &&
        (!name || el.text.slice(offset - name.length, offset) === name)
    );
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /**
   * Like Chrome, the 0-based line the handler starts on: in its file for a script file; in the
   * document for a script parsed with it (whose URL is the document's at load, without fragment);
   * in its own text for an added one (which has no URL).
   */
  async function lineOf(script: ScriptTiming): Promise<number | undefined> {
    const { sourceURL: url, sourceCharPosition: offset, sourceFunctionName: name = '' } = script;
    if (typeof offset !== 'number' || offset < 0) return undefined;
    if (!url) {
      const el = inlineScript(offset, name);
      return el ? lineAt(lineStarts(el.text), offset) : undefined;
    }
    if (url === documentUrl) {
      const el = inlineScript(offset, name);
      if (!el) return undefined;
      const html = await sourceOf(url);
      const at = html ? html.text.indexOf(el.text) : -1;
      // A text found twice in the document cannot be placed.
      if (!html || at < 0 || html.text.includes(el.text, at + 1)) return undefined;
      return lineAt(html.starts, at + offset);
    }
    const source = await sourceOf(url);
    return source ? lineAt(source.starts, offset) : undefined;
  }

  /** Emits a `[Violation]` entry; with `script`, at that script's handler, as Chrome does. */
  function report(text: string, end: number, script?: ScriptTiming) {
    const at = generation;
    const emit = (lineNumber?: number) => {
      if (at !== generation) return;
      session.emit('Log.entryAdded', {
        entry: {
          source: 'violation',
          level: 'verbose',
          text,
          timestamp: win.performance.timeOrigin + end,
          ...(script?.sourceURL ? { url: script.sourceURL } : {}),
          ...(lineNumber !== undefined ? { lineNumber } : {}),
        },
      } satisfies Protocol.Log.EntryAddedEvent);
    };
    const line = script ? lineOf(script) : undefined;
    const timeout = () => new Promise<undefined>(resolve => win.setTimeout(resolve, LOAD_TIMEOUT));
    queue = queue.then(() => (line ? Promise.race([line, timeout()]) : undefined)).then(emit, () => emit());
  }

  session.register('Log', {
    startViolationsReport({ config }: Protocol.Log.StartViolationsReportRequest) {
      if (!PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
        throw new CdpError('Not supported in the page: the browser does not time long animation frames');
      }
      const threshold = (name: Protocol.Log.ViolationSetting['name']) =>
        config.find(setting => setting.name === name)?.threshold ?? -1;
      // A one-off handler Chrome holds to the handler threshold, else to the long task one.
      const handler = threshold('handler') > 0 ? threshold('handler') : threshold('longTask');
      const recurring = threshold('recurringHandler');
      const layout = threshold('longLayout');
      observer?.disconnect();
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const scripts: unknown = Reflect.get(entry, 'scripts');
          if (!Array.isArray(scripts)) continue;
          for (const script of scripts) {
            if (!isScriptTiming(script)) continue;
            const end = script.startTime + script.duration;
            const name = handlerName(script);
            const limit = name && RECURRING.has(name) ? recurring : handler;
            if (name && limit > 0 && script.duration >= limit) {
              report(`'${name}' handler took ${Math.round(script.duration)}ms`, end, script);
            }
            const reflow = script.forcedStyleAndLayoutDuration;
            if (layout > 0 && reflow >= layout) {
              report(`Forced reflow while executing JavaScript took ${Math.round(reflow)}ms`, end);
            }
          }
        }
      });
      observer.observe({ type: 'long-animation-frame' });
    },

    stopViolationsReport() {
      observer?.disconnect();
      observer = null;
    },
  });
}
