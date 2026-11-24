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

/** Loads a script's text again, without showing on Network; rejects when it cannot. */
export type SourceLoader = (url: string) => Promise<string>;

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
 * 0-based line its function starts on: the entry's character offset mapped through the script's text,
 * loaded once per URL with `loadSource`. Without it (no loader, the load fails, an inline script
 * whose text the page cannot place, an offset of -1) the entry has the URL alone, or nothing. Chrome
 * puts no location on a forced reflow, nor a stack trace on either.
 */
export function registerViolations(session: CdpSession, win: Window, loadSource?: SourceLoader) {
  let observer: PerformanceObserver | null = null;
  session.onReset(() => {
    observer?.disconnect();
    observer = null;
  });

  /** Line starts per script URL; null when the source cannot be read. Kept for the page's lifetime. */
  const lines = new Map<string, Promise<number[] | null>>();
  /** Entries go out in the order they were seen, whether or not a source had to be loaded first. */
  let queue: Promise<unknown> = Promise.resolve();

  async function lineOf(script: ScriptTiming): Promise<number | undefined> {
    const { sourceURL: url, sourceCharPosition: offset } = script;
    // An inline script's URL is its document's: its offset is into a text the page cannot place.
    if (!url || !loadSource || typeof offset !== 'number' || offset < 0 || url === win.location.href) return undefined;
    let starts = lines.get(url);
    if (!starts) {
      starts = loadSource(url).then(lineStarts, () => null);
      lines.set(url, starts);
    }
    const table = await starts;
    return table ? lineAt(table, offset) : undefined;
  }

  /** Emits a `[Violation]` entry; with `script`, at that script's handler, as Chrome does. */
  function report(text: string, end: number, script?: ScriptTiming) {
    const emit = (lineNumber?: number) =>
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
    const line = script ? lineOf(script) : Promise.resolve(undefined);
    queue = queue.then(() => line).then(emit, () => emit());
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
