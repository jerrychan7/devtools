import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

let env: Env | undefined;
setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

/** One side's form issues, each as `errorType data-k attribute`, sorted. */
async function formIssues(side: Side): Promise<string[]> {
  const out = [];
  for (const { issue } of await side.events('Audits.issueAdded')) {
    const generic = issue.details.genericIssueDetails;
    if (!generic?.errorType.startsWith('Form') || generic.violatingNodeId === undefined) continue;
    const { object } = await side.send('DOM.resolveNode', { backendNodeId: generic.violatingNodeId });
    const { result } = await side.send('Runtime.callFunctionOn', {
      objectId: object.objectId ?? '',
      functionDeclaration: 'function () { return this.dataset?.k ?? this.nodeName; }',
      returnByValue: true,
    });
    out.push(`${generic.errorType} ${String(result.value)} ${generic.violatingNodeAttribute ?? ''}`);
  }
  return out.sort();
}

/** Waits until both sides report `count` form issues, then returns them. */
async function both(t: TestPage, count: number) {
  for (const start = Date.now(); Date.now() - start < 5000; await new Promise(r => setTimeout(r, 50))) {
    const chrome = await formIssues(t.chrome);
    const ours = await formIssues(t.ours);
    if (chrome.length >= count && ours.length >= count) {
      await new Promise(r => setTimeout(r, 300));
      return { chrome: await formIssues(t.chrome), ours: await formIssues(t.ours) };
    }
  }
  return { chrome: await formIssues(t.chrome), ours: await formIssues(t.ours) };
}

describe('Audits form issues', () => {
  let t: TestPage;
  before(async () => {
    assert.ok(env);
    t = await openPage(env, ['Audits.issueAdded']);
    await t.chrome.send('Audits.enable');
    await t.ours.send('Audits.enable');
  });

  test('aria-labelledby, autocomplete values and id or name used as autocomplete match Chrome', async () => {
    await t.page.evaluate(`document.body.insertAdjacentHTML('beforeend', \`
      <span id="here">L</span>
      <form>
        <input data-k="al-missing" name="a1" aria-labelledby="nothere">
        <input data-k="al-partial" name="a2" aria-labelledby="here nothere2">
        <input data-k="al-ok" name="a3" aria-labelledby=" here ">
        <textarea data-k="al-textarea" name="a4" aria-labelledby="gone"></textarea>
        <div data-k="al-div" aria-labelledby="gone2"></div>
        <input data-k="by-name" name="email">
        <input data-k="by-name-underscore" name="given_name">
        <input data-k="by-name-phone" name="phone_national">
        <input data-k="by-id" id="tel" name="email">
        <input data-k="by-name-sectioned" name="section-x shipping tel">
        <input data-k="by-name-bad-hint" name="mobile email">
        <input data-k="by-name-has-ac" name="email" autocomplete="off">
        <input data-k="by-name-username" name="username">
        <input data-k="not-a-type" name="user_email">
        <input data-k="wb-zip" name="w1" autocomplete="zip">
        <input data-k="wb-fname" name="w2" autocomplete="fname">
        <input data-k="wb-phone-x" name="w3" autocomplete="phone_x">
        <input data-k="wb-billing" name="w4" autocomplete="billing zipcode">
        <input data-k="wb-webauthn" name="w5" autocomplete="Street webauthn">
        <input data-k="ok-first-name" name="w6" autocomplete="first-name">
        <input data-k="ok-phone" name="w7" autocomplete="phone">
        <input data-k="ok-password" name="w8" autocomplete="new-password">
        <input data-k="neg-nope" name="w9" autocomplete="nope-address">
        <input data-k="neg-plain" name="w10" autocomplete="garbage">
        <select data-k="wb-select" name="w11" autocomplete="cityname"></select>
      </form>\`)`);
    const { chrome, ours } = await both(t, 15);
    assert.deepEqual(ours, chrome);
  });
});
