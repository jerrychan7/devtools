import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { diffSubset, launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import type { Protocol } from 'devtools-protocol';

let env: Env | undefined;
setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  for (const start = Date.now(); Date.now() - start < 5000; await new Promise(r => setTimeout(r, 20))) {
    const value = await read();
    if (value !== undefined) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The `data-k` of the node a backend node id names on one side, for comparing the two. */
async function keyOf(side: Side, backendNodeId: number | undefined): Promise<string | undefined> {
  if (backendNodeId === undefined) return undefined;
  const { object } = await side.send('DOM.resolveNode', { backendNodeId });
  if (!object.objectId) return undefined;
  const { result } = await side.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: 'function () { return this.dataset?.k ?? this.nodeName; }',
    returnByValue: true,
  });
  return String(result.value);
}

/** One side's issues of a code, each with the node it names as its `data-k`, in a stable order. */
async function issuesOf(side: Side, code: Protocol.Audits.InspectorIssueCode, count: number) {
  const issues = await until(async () => {
    const all = (await side.events('Audits.issueAdded')).map(e => e.issue).filter(i => i.code === code);
    return all.length >= count ? all : undefined;
  }, `${count} ${code}`);
  const keyed = [];
  for (const issue of issues) {
    const generic = issue.details.genericIssueDetails;
    const node = generic?.violatingNodeId;
    keyed.push({ issue, node: await keyOf(side, node) });
  }
  return keyed
    .map(({ issue, node }) => ({ ...issue, node }))
    .sort((a, b) => JSON.stringify([a.node, a.details]).localeCompare(JSON.stringify([b.node, b.details])));
}

const VOLATILE_DETAILS = (issues: unknown[]) =>
  JSON.parse(
    JSON.stringify(issues, (key, value: unknown) =>
      ['violatingNodeId', 'documentNodeId', 'frameId', 'loaderId', 'scriptId'].includes(key) ? undefined : value
    )
  );

let markers = 0;
let markerPage: TestPage | undefined;

/**
 * Makes a new Content Security Policy violation in the page (its policy blocks other origins'
 * images from the first CSP test on) and waits for both sides to report it: whatever was due
 * before it has come by then.
 */
async function marker() {
  assert.ok(markerPage);
  const t = markerPage;
  const url = `https://example.com/marker-${++markers}.png`;
  await t.page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<img src="${url}">')`);
  for (const side of [t.chrome, t.ours]) {
    await until(async () => {
      const issues = (await side.events('Audits.issueAdded')).map(e => e.issue);
      return issues.some(i => i.details.contentSecurityPolicyIssueDetails?.blockedURL === url) ? true : undefined;
    }, url);
  }
}

describe('Audits', () => {
  let t: TestPage;
  before(async () => {
    assert.ok(env);
    t = await openPage(env, ['Audits.issueAdded']);
    markerPage = t;
    await t.chrome.send('Audits.enable');
    await t.ours.send('Audits.enable');
  });

  test('form issues match Chrome', async () => {
    await t.page.evaluate(`document.body.insertAdjacentHTML('beforeend', \`
      <form>
        <input data-k="dup1" id="dup" name="a"><input data-k="dup2" id="dup">
        <input data-k="noname"><select data-k="sel"></select>
        <input data-k="hidden" type="hidden"><input type="submit">
        <input data-k="ac" name="q" autocomplete="">
        <label data-k="nofor">x</label>
        <label data-k="missing" for="nothere">y</label>
        <label data-k="byname" for="q">z</label>
        <label data-k="nested">n<input name="n"></label>
      </form>\`)`);
    // Chrome reports each of the 8 once per scan of the page, in batches: wait for all 8 on both
    // sides, as distinct issues, rather than for a count that a partial batch can reach.
    const distinct = async (side: Side) => {
      const all = VOLATILE_DETAILS(await issuesOf(side, 'GenericIssue', 8)) as unknown[];
      return [...new Map(all.map(issue => [JSON.stringify(issue), issue])).values()];
    };
    const chrome = await until(
      async () => ((await distinct(t.chrome)).length >= 8 ? distinct(t.chrome) : undefined),
      '8 distinct form issues in Chrome'
    );
    const ours = await until(
      async () => ((await distinct(t.ours)).length >= 8 ? distinct(t.ours) : undefined),
      '8 distinct form issues'
    );
    assert.equal(ours.length, chrome.length);
    assert.deepEqual(diffSubset(ours, chrome), []);
  });

  test('deprecations match Chrome, but for where the API was called', async () => {
    await t.page.evaluate('window.webkitRequestAnimationFrame(() => {})');
    const [chrome] = await issuesOf(t.chrome, 'DeprecationIssue', 1);
    const [ours] = await issuesOf(t.ours, 'DeprecationIssue', 1);
    // Chrome points at the calling script; the ReportingObserver report has no location, so
    // ours gives the page (docs/limitations.md). Everything else is compared.
    const located = (issue: unknown) =>
      JSON.parse(JSON.stringify(issue, (key, value: unknown) => (key === 'sourceCodeLocation' ? undefined : value)));
    assert.deepEqual(diffSubset(VOLATILE_DETAILS([located(ours)]), VOLATILE_DETAILS([located(chrome)])), []);
  });

  test('quirks mode documents match Chrome', async () => {
    await t.page.evaluate(`(() => {
      for (const html of ['<p>quirks</p>', '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd"><p>limited</p>']) {
        const frame = document.createElement('iframe');
        document.body.append(frame);
        frame.contentDocument.open();
        frame.contentDocument.write(html);
        frame.contentDocument.close();
      }
    })()`);
    const chrome = await issuesOf(t.chrome, 'QuirksModeIssue', 2);
    // A change in an iframe's own document is not one of the page's mutations: a later one is.
    await t.page.evaluate('document.body.append(document.createElement("i"))');
    const ours = await issuesOf(t.ours, 'QuirksModeIssue', 2);
    assert.deepEqual(diffSubset(VOLATILE_DETAILS(ours), VOLATILE_DETAILS(chrome)), []);
  });

  test('Content Security Policy violations match Chrome', async () => {
    await t.page.evaluate(`(() => {
      document.head.insertAdjacentHTML('beforeend', '<meta http-equiv="Content-Security-Policy" content="img-src \\'self\\'">');
      document.body.insertAdjacentHTML('beforeend', '<img src="https://example.com/x.png">');
    })()`);
    const [chrome] = await issuesOf(t.chrome, 'ContentSecurityPolicyIssue', 1);
    const [ours] = await issuesOf(t.ours, 'ContentSecurityPolicyIssue', 1);
    assert.deepEqual(diffSubset(VOLATILE_DETAILS([ours]), VOLATILE_DETAILS([chrome])), []);
  });

  test('a same-origin iframe has its own violations and deprecations, as in Chrome', async () => {
    await t.page.evaluate(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<meta http-equiv="Content-Security-Policy" content="img-src \\'none\\'"><img src="https://example.com/y.png"><script>webkitCancelAnimationFrame(0)<\\/script>';
      frame.onload = resolve;
      document.body.append(frame);
    })`);
    const chrome = await issuesOf(t.chrome, 'ContentSecurityPolicyIssue', 2);
    const ours = await issuesOf(t.ours, 'ContentSecurityPolicyIssue', 2);
    assert.deepEqual(diffSubset(VOLATILE_DETAILS(ours), VOLATILE_DETAILS(chrome)), []);
    // The deprecation names the iframe, not the page.
    const frameIdOf = async (side: Side) => {
      const { frameTree } = await side.send('Page.getFrameTree');
      return frameTree.childFrames?.at(-1)?.frame.id;
    };
    const deprecated = async (side: Side) =>
      (await issuesOf(side, 'DeprecationIssue', 2)).map(i => i.details.deprecationIssueDetails?.affectedFrame?.frameId);
    for (const side of [t.chrome, t.ours]) {
      const id = await frameIdOf(side);
      assert.ok(id);
      assert.ok((await deprecated(side)).includes(id), side === t.chrome ? 'chrome' : 'ours');
    }
  });

  test('a violation repeated after the parse-time one of an iframe is reported again, as in Chrome', async () => {
    const BLOCKED = 'https://example.com/again.png';
    await t.page.evaluate(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<meta http-equiv="Content-Security-Policy" content="img-src \\'none\\'"><img src="${BLOCKED}">';
      frame.onload = () => {
        frame.contentDocument.body.insertAdjacentHTML('beforeend', '<img src="${BLOCKED}">');
        resolve();
      };
      document.body.append(frame);
    })`);
    await marker();
    const again = async (side: Side) =>
      (await side.events('Audits.issueAdded')).filter(
        e => e.issue.details.contentSecurityPolicyIssueDetails?.blockedURL === BLOCKED
      ).length;
    // Chrome's count depends on how often the image is requested; the later one is in it.
    assert.ok((await again(t.chrome)) > 1);
    assert.equal(await again(t.ours), await again(t.chrome));
  });

  test("an inline violation in a new iframe's document is reported once, with its node", async () => {
    // Its report is kept at once, its event fired later in the task. The agent finds the document
    // as the page reads it, before both: this does not reach the case of a document found in
    // between, which takes the report and must not add the event too.
    // From a script of the page's, without a URL: Chrome gives no location then.
    const GAP = `
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const doc = frame.contentDocument;
      doc.head.insertAdjacentHTML('beforeend', '<meta http-equiv="Content-Security-Policy" content="script-src \\'none\\'">');
      const script = doc.createElement('script');
      script.dataset.k = 'gap';
      script.textContent = 'void 0';
      doc.body.append(script);
    `;
    await t.page.evaluate(`(() => {
      const script = document.createElement('script');
      script.textContent = ${JSON.stringify(GAP)};
      document.body.append(script);
    })()`);
    await marker();
    const gap = async (side: Side) => {
      const issues = (await side.events('Audits.issueAdded'))
        .map(e => e.issue.details.contentSecurityPolicyIssueDetails)
        .filter(d => d?.violatedDirective === 'script-src-elem' || d?.violatedDirective === 'script-src');
      // Whether it names the script: our DOM's node of an iframe's is not resolved the same.
      return issues.map(d => ({ ...d, violatingNodeId: typeof d?.violatingNodeId === 'number' }));
    };
    const chrome = await gap(t.chrome);
    assert.equal(chrome.length, 1);
    assert.deepEqual(diffSubset(await gap(t.ours), chrome), []);
  });

  test('synchronous XHR is a deprecation at its script, once per page, as in Chrome', async () => {
    const SYNC_XHR = "const x = new XMLHttpRequest(); x.open('GET', location.href, false); x.send();";
    await t.page.evaluate(`new Promise(resolve => {
      const script = document.createElement('script');
      script.textContent = ${JSON.stringify(SYNC_XHR)};
      document.body.append(script);
      // Chrome reports a deprecation once per page: the iframe's adds nothing.
      const frame = document.createElement('iframe');
      frame.srcdoc = '<script>' + ${JSON.stringify(SYNC_XHR)} + '<\\/script>';
      frame.onload = resolve;
      document.body.append(frame);
    })`);
    const TYPE = 'XMLHttpRequestSynchronousInNonWorkerOutsideBeforeUnload';
    const of = async (side: Side) =>
      (await issuesOf(side, 'DeprecationIssue', 1)).filter(i => i.details.deprecationIssueDetails?.type === TYPE);
    await until(async () => ((await of(t.chrome)).length ? true : undefined), 'Chrome sync XHR');
    await until(async () => ((await of(t.ours)).length ? true : undefined), 'our sync XHR');
    await marker();
    assert.deepEqual(diffSubset(VOLATILE_DETAILS(await of(t.ours)), VOLATILE_DETAILS(await of(t.chrome))), []);
  });

  test('issues found before enabling are sent on enable', async () => {
    await t.ours.clear();
    await t.ours.send('Audits.disable');
    await t.ours.send('Audits.enable');
    const codes = new Set((await t.ours.events('Audits.issueAdded')).map(e => e.issue.code));
    assert.deepEqual([...codes].sort(), [
      'ContentSecurityPolicyIssue',
      'DeprecationIssue',
      'GenericIssue',
      'QuirksModeIssue',
    ]);
  });
});
