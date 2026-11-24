import type { Protocol } from 'devtools-protocol';
import type { FrameRegistry } from '../../core/frames/frames';
import type { CdpSession } from '../../core/session';

type Entry = Protocol.Log.LogEntry;

/** Entries kept for a client enabling the domain later, as Chrome keeps console messages. */
const LIMIT = 1000;

/**
 * `Log`: the browser's interventions (`[Intervention]` console messages) in every frame the agent
 * reaches, from the `intervention` reports of `ReportingObserver`. Like Chrome (an error, the
 * report's message as text, at the line of the script that caused it), kept from the start and
 * sent on `Log.enable`, forgotten on `Log.clear`. Unlike it, without a stack trace: a report gives
 * only the script's URL, line and column.
 */
export function registerInterventions(session: CdpSession, frames: FrameRegistry) {
  const entries: Entry[] = [];
  let enabled = false;
  /** A frame's initial `about:blank` hands its window to the same-origin document replacing it. */
  const observed = new WeakSet<Window>();

  function watch(view: Window | null) {
    if (!view || observed.has(view)) return;
    observed.add(view);
    const Observer = Reflect.get(view, 'ReportingObserver') as typeof ReportingObserver | undefined;
    if (typeof Observer !== 'function') return;
    new Observer(
      reports => {
        for (const { body } of reports) {
          if (!body) continue;
          const message: unknown = Reflect.get(body, 'message');
          if (typeof message !== 'string') continue;
          const url: unknown = Reflect.get(body, 'sourceFile');
          const line: unknown = Reflect.get(body, 'lineNumber');
          const entry: Entry = {
            source: 'intervention',
            level: 'error',
            text: message,
            timestamp: Date.now(),
            ...(typeof url === 'string' && url ? { url: fullUrl(url, view.document.URL) } : {}),
            ...(typeof line === 'number' && line > 0 ? { lineNumber: line - 1 } : {}),
          };
          entries.push(entry);
          if (entries.length > LIMIT) entries.shift();
          if (enabled) session.emit('Log.entryAdded', { entry } satisfies Protocol.Log.EntryAddedEvent);
        }
      },
      { types: ['intervention'], buffered: true }
    ).observe();
  }

  for (const frame of frames) watch(frame.document.defaultView);
  frames.onChange(({ type, frame }) => {
    if (type !== 'detached') watch(frame.document.defaultView);
  });

  session.onReset(() => {
    enabled = false;
  });

  session.register('Log', {
    enable() {
      if (enabled) return;
      enabled = true;
      for (const entry of entries) session.emit('Log.entryAdded', { entry });
    },
    disable() {
      enabled = false;
    },
    clear() {
      entries.length = 0;
    },
  });
}

/**
 * A report gives a URL that is not http(s) as its scheme alone (`about` for `about:srcdoc`), where
 * Chrome gives it in full: the document's, when it has that scheme.
 */
const fullUrl = (url: string, documentUrl: string) =>
  !url.includes(':') && documentUrl.startsWith(`${url}:`) ? documentUrl : url;
