import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import type { Frame } from '../../core/frames/frames';
import { isElement, isNode } from '../../core/realm';
import { findFormIssues } from './forms';

type Issue = Protocol.Audits.InspectorIssue;
type FormError = Protocol.Audits.GenericIssueErrorType;

/** What a `securitypolicyviolation` event and a `csp-violation` report both tell. */
type Violation = Pick<
  SecurityPolicyViolationEvent,
  'blockedURI' | 'effectiveDirective' | 'disposition' | 'sourceFile' | 'lineNumber' | 'columnNumber'
>;

/**
 * A report gives a URL that is not http(s) as its scheme alone (`about` for `about:srcdoc`), where
 * the event and Chrome give it in full: the document's, when it has that scheme.
 */
const fullUrl = (url: string, documentUrl: string) =>
  url && !url.includes(':') && documentUrl.startsWith(`${url}:`) ? documentUrl : url;

const keyOf = (v: Violation) =>
  JSON.stringify([v.blockedURI, v.effectiveDirective, v.disposition, v.sourceFile, v.lineNumber, v.columnNumber]);

/** Doctypes that put a document in limited-quirks mode (HTML's "limited-quirks mode" doctypes). */
const LIMITED_QUIRKS = [/^-\/\/W3C\/\/DTD XHTML 1\.0 (Frameset|Transitional)\/\//i];
const LIMITED_QUIRKS_WITH_SYSTEM_ID = [/^-\/\/W3C\/\/DTD HTML 4\.01 (Frameset|Transitional)\/\//i];

function isLimitedQuirks(doc: Document): boolean {
  const type = doc.doctype;
  if (!type || doc.compatMode !== 'CSS1Compat') return false;
  return (
    LIMITED_QUIRKS.some(re => re.test(type.publicId)) ||
    (!!type.systemId && LIMITED_QUIRKS_WITH_SYSTEM_ID.some(re => re.test(type.publicId)))
  );
}

/**
 * Audits: the Issues panel's issues a page can find on its own, worded as Chrome's. Content
 * Security Policy violations (`securitypolicyviolation`), deprecations (`ReportingObserver`),
 * quirks mode documents and form issues (from the DOM, as Chrome's autofill finds them). Cookie,
 * CORS and mixed content issues are the browser's alone.
 */
export function registerAudits({ session, nodes, frames }: Context) {
  const top = frames.top;
  const win = top.window;
  /** Every issue found, so a client enabling the domain later gets them, as in Chrome. */
  const found: Issue[] = [];
  const keys = new Set<string>();
  let enabled = false;
  let mutations: MutationObserver | null = null;
  let scan = 0;

  function add(key: string, issue: Issue) {
    if (keys.has(key)) return;
    keys.add(key);
    found.push(issue);
    if (enabled) session.emit('Audits.issueAdded', { issue } satisfies Protocol.Audits.IssueAddedEvent);
  }

  /** The documents already watched: each document a frame loads has its own events. */
  const watched = new WeakSet<Document>();
  /**
   * The windows already observed, with the violations their buffered reports gave, by key, for
   * the event to be skipped. A frame's initial `about:blank` hands its window to the same-origin
   * document that replaces it, reports and all: a window is observed once.
   */
  const observed = new WeakMap<Window, Map<string, number>>();

  // Like Chrome, issues are found from the start, not only while a client listens, in every
  // frame the agent reaches (same-origin iframes included).
  function watch(frame: Frame) {
    const doc = frame.document;
    // The document's own window: the frame's may already show the next document.
    const view = doc.defaultView;
    if (!view || watched.has(doc)) return;
    watched.add(doc);
    const reported = observed.get(view) ?? new Map<string, number>();
    doc.addEventListener('securitypolicyviolation', event => {
      const key = keyOf(event);
      const left = reported.get(key) ?? 0;
      if (left > 1) reported.set(key, left - 1);
      else if (left) reported.delete(key);
      else violation(event, isNode(event.target) && isElement(event.target) ? event.target : null);
    });
    if (observed.has(view)) return;
    observed.set(view, reported);
    const Observer = Reflect.get(view, 'ReportingObserver') as typeof ReportingObserver | undefined;
    if (typeof Observer !== 'function') return;
    new Observer(reports => deprecations(frame, view, reports), { types: ['deprecation'], buffered: true }).observe();
    // A frame's document is found when it loads, after the violations of its parsing, whose events
    // are gone: their reports are kept for an observer created later. Only that first batch is
    // taken; a violation's report comes before its event, which is then skipped.
    const buffered = new Observer(
      reports => {
        buffered.disconnect();
        for (const { body } of reports) {
          if (!body) continue;
          const text = (name: string) => {
            const value: unknown = Reflect.get(body, name);
            return typeof value === 'string' ? value : '';
          };
          const number = (name: string) => {
            const value: unknown = Reflect.get(body, name);
            return typeof value === 'number' ? value : 0;
          };
          const fields: Violation = {
            blockedURI: text('blockedURL'),
            effectiveDirective: text('effectiveDirective'),
            disposition: text('disposition') === 'report' ? 'report' : 'enforce',
            sourceFile: fullUrl(text('sourceFile'), view.document.URL),
            lineNumber: number('lineNumber'),
            columnNumber: number('columnNumber'),
          };
          const key = violation(fields, null);
          reported.set(key, (reported.get(key) ?? 0) + 1);
        }
      },
      { types: ['csp-violation'], buffered: true }
    );
    buffered.observe();
  }

  /** Adds a violation's issue; returns its key. */
  function violation(event: Violation, element: Element | null): string {
    const inline = event.blockedURI === 'inline' || event.blockedURI === 'eval';
    const issue: Protocol.Audits.ContentSecurityPolicyIssueDetails = {
      ...(inline ? {} : { blockedURL: event.blockedURI }),
      violatedDirective: event.effectiveDirective,
      isReportOnly: event.disposition === 'report',
      contentSecurityPolicyViolationType:
        event.blockedURI === 'eval' ? 'kEvalViolation' : inline ? 'kInlineViolation' : 'kURLViolation',
      // Without a source file Chrome 159 gives no location.
      ...(event.sourceFile
        ? {
            sourceCodeLocation: {
              url: event.sourceFile,
              lineNumber: event.lineNumber - 1,
              columnNumber: event.columnNumber - 1,
            },
          }
        : {}),
      ...(element && inline ? { violatingNodeId: nodes.backendIdOf(element) } : {}),
    };
    add(`csp ${found.length}`, {
      code: 'ContentSecurityPolicyIssue',
      details: { contentSecurityPolicyIssueDetails: issue },
    });
    return keyOf(event);
  }

  function deprecations(frame: Frame, view: Window, reports: Report[]) {
    for (const { body } of reports) {
      if (!body) continue;
      const id: unknown = Reflect.get(body, 'id');
      if (typeof id !== 'string') continue;
      const url: unknown = Reflect.get(body, 'sourceFile');
      const line: unknown = Reflect.get(body, 'lineNumber');
      const column: unknown = Reflect.get(body, 'columnNumber');
      add(`deprecation ${found.length}`, {
        code: 'DeprecationIssue',
        details: {
          deprecationIssueDetails: {
            affectedFrame: { frameId: frame.id },
            sourceCodeLocation: {
              // A script without a URL (inline, inserted) has a line but no source file: Chrome gives
              // an empty URL then. A report without either gives the page.
              url:
                typeof url === 'string'
                  ? fullUrl(url, view.document.URL)
                  : typeof line === 'number'
                    ? ''
                    : view.document.URL,
              lineNumber: typeof line === 'number' ? line - 1 : 0,
              columnNumber: typeof column === 'number' ? column - 1 : 0,
            },
            type: id,
          },
        },
      });
    }
  }

  for (const frame of frames) watch(frame);
  frames.onChange(({ type, frame }) => {
    if (type !== 'detached') watch(frame);
  });

  function quirks(frame: Frame) {
    const doc = frame.document;
    const limited = isLimitedQuirks(doc);
    if (doc.compatMode !== 'BackCompat' && !limited) return;
    const documentNodeId = nodes.backendIdOf(doc);
    add(`quirks ${documentNodeId}`, {
      code: 'QuirksModeIssue',
      details: {
        quirksModeIssueDetails: {
          isLimitedQuirksMode: limited,
          documentNodeId,
          url: doc.URL,
          frameId: frame.id,
          loaderId: frame.loaderId,
        },
      },
    });
  }

  function form(errorType: FormError, el: Element, attribute: string) {
    const violatingNodeId = nodes.backendIdOf(el);
    add(`${errorType} ${violatingNodeId}`, {
      code: 'GenericIssue',
      details: { genericIssueDetails: { errorType, violatingNodeId, violatingNodeAttribute: attribute } },
    });
  }

  function check() {
    scan = 0;
    for (const frame of frames) {
      watch(frame);
      quirks(frame);
      findFormIssues(frame.document, form);
    }
  }

  session.onReset(() => {
    enabled = false;
    mutations?.disconnect();
    mutations = null;
  });

  session.register('Audits', {
    enable() {
      if (enabled) return;
      for (const issue of found) session.emit('Audits.issueAdded', { issue });
      enabled = true;
      check();
      // Re-checks after the DOM changes, in one go for a burst of changes.
      mutations = new MutationObserver(() => {
        scan ||= win.setTimeout(check, 50);
      });
      mutations.observe(win.document, { subtree: true, childList: true, attributes: true });
    },

    disable() {
      enabled = false;
      mutations?.disconnect();
      mutations = null;
      win.clearTimeout(scan);
      scan = 0;
    },
  });
}
