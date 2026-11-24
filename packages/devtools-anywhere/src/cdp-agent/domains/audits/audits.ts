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

/** How many issues Chrome keeps for a client enabling the domain later. */
const LIMIT = 1000;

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
  /**
   * The issues found, so a client enabling the domain later gets them, as in Chrome: each one,
   * repeats included, up to Chrome's 1000, the oldest going first.
   */
  const found: Issue[] = [];
  const keys = new Set<string>();
  let enabled = false;
  let mutations: MutationObserver | null = null;
  let scan = 0;

  /** Adds an issue; one with a key only once. */
  function add(key: string | null, issue: Issue) {
    if (key !== null) {
      if (keys.has(key)) return;
      keys.add(key);
    }
    found.push(issue);
    if (found.length > LIMIT) found.shift();
    if (enabled) session.emit('Audits.issueAdded', { issue } satisfies Protocol.Audits.IssueAddedEvent);
  }

  /** The documents already watched: each document a frame loads has its own events. */
  const watched = new WeakSet<Document>();
  /**
   * The windows already observed, with how many of their violations are accounted for: a window
   * keeps a report of each, in order. A frame's initial `about:blank` hands its window to the
   * same-origin document that replaces it, reports and all.
   */
  const observed = new WeakMap<Window, { taken: number }>();

  // Like Chrome, issues are found from the start, not only while a client listens, in every
  // frame the agent reaches (same-origin iframes included).
  function watch(frame: Frame) {
    const doc = frame.document;
    // The document's own window: the frame's may already show the next document.
    const view = doc.defaultView;
    if (!view || watched.has(doc)) return;
    watched.add(doc);
    const state = observed.get(view) ?? { taken: 0 };
    doc.addEventListener('securitypolicyviolation', event => {
      state.taken++;
      violation(event, isNode(event.target) && isElement(event.target) ? event.target : null);
    });
    const Observer = Reflect.get(view, 'ReportingObserver') as typeof ReportingObserver | undefined;
    if (typeof Observer !== 'function') return;
    if (!observed.has(view)) {
      observed.set(view, state);
      new Observer(reports => deprecations(frame, view, reports), { types: ['deprecation'], buffered: true }).observe();
    }
    // A frame's document is found when it loads, after the violations of its parsing, whose events
    // are gone. Their reports are kept: those not accounted for yet are taken now, at once (a
    // buffered observer has them before its callback), so that no later event is mistaken for one.
    const buffered = new Observer(() => {}, { types: ['csp-violation'], buffered: true });
    buffered.observe();
    const reports = buffered.takeRecords();
    buffered.disconnect();
    for (const { body } of reports.slice(state.taken)) {
      if (!body) continue;
      const text = (name: string) => {
        const value: unknown = Reflect.get(body, name);
        return typeof value === 'string' ? value : '';
      };
      const number = (name: string) => {
        const value: unknown = Reflect.get(body, name);
        return typeof value === 'number' ? value : 0;
      };
      violation(
        {
          blockedURI: text('blockedURL'),
          effectiveDirective: text('effectiveDirective'),
          disposition: text('disposition') === 'report' ? 'report' : 'enforce',
          sourceFile: fullUrl(text('sourceFile'), view.document.URL),
          lineNumber: number('lineNumber'),
          columnNumber: number('columnNumber'),
        },
        null
      );
    }
    state.taken = Math.max(state.taken, reports.length);
  }

  function violation(event: Violation, element: Element | null) {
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
    add(null, {
      code: 'ContentSecurityPolicyIssue',
      details: { contentSecurityPolicyIssueDetails: issue },
    });
  }

  function deprecations(frame: Frame, view: Window, reports: Report[]) {
    for (const { body } of reports) {
      if (!body) continue;
      const id: unknown = Reflect.get(body, 'id');
      if (typeof id !== 'string') continue;
      const url: unknown = Reflect.get(body, 'sourceFile');
      const line: unknown = Reflect.get(body, 'lineNumber');
      const column: unknown = Reflect.get(body, 'columnNumber');
      add(null, {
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
