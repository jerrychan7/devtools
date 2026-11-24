import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side } from '../../../../test-support/conformance.ts';

let env: Env | undefined;
setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

/** One side's distinct form issues, each as `errorType data-k attribute`, sorted. */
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
  return [...new Set(out)].sort();
}

/**
 * Adds `html` to a fresh page and waits until Chrome and ours each report exactly `expected`
 * as their distinct form issues. Chrome reports them in batches and again on later scans, so
 * this polls; it fails with what each side had if they do not match within 5 seconds.
 */
async function expectIssues(html: string, expected: string[]) {
  assert.ok(env);
  const t = await openPage(env, ['Audits.issueAdded']);
  try {
    await t.chrome.send('Audits.enable');
    await t.ours.send('Audits.enable');
    await t.page.evaluate((h: string) => document.body.insertAdjacentHTML('beforeend', h), html);
    const want = [...expected].sort();
    let chrome: string[] = [];
    let ours: string[] = [];
    for (const start = Date.now(); Date.now() - start < 5000; await new Promise(r => setTimeout(r, 50))) {
      chrome = await formIssues(t.chrome);
      ours = await formIssues(t.ours);
      if (JSON.stringify(chrome) === JSON.stringify(want) && JSON.stringify(ours) === JSON.stringify(want)) break;
    }
    assert.deepEqual(chrome, want, 'Chrome');
    assert.deepEqual(ours, want, 'ours');
  } finally {
    await t.page.close();
  }
}

describe('Audits form issues', () => {
  test('aria-labelledby, autocomplete values and id or name used as autocomplete match Chrome', async () => {
    await expectIssues(
      `<span id="here">L</span>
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
      </form>`,
      [
        'FormAriaLabelledByToNonExistingIdError al-missing aria-labelledby',
        'FormAriaLabelledByToNonExistingIdError al-partial aria-labelledby',
        'FormAriaLabelledByToNonExistingIdError al-textarea aria-labelledby',
        'FormInputAssignedAutocompleteValueToIdOrNameAttributeError by-id id',
        'FormInputAssignedAutocompleteValueToIdOrNameAttributeError by-name name',
        'FormInputAssignedAutocompleteValueToIdOrNameAttributeError by-name-phone name',
        'FormInputAssignedAutocompleteValueToIdOrNameAttributeError by-name-sectioned name',
        'FormInputAssignedAutocompleteValueToIdOrNameAttributeError by-name-underscore name',
        'FormInputAssignedAutocompleteValueToIdOrNameAttributeError by-name-username name',
        'FormInputHasWrongButWellIntendedAutocompleteValueError wb-billing autocomplete',
        'FormInputHasWrongButWellIntendedAutocompleteValueError wb-fname autocomplete',
        'FormInputHasWrongButWellIntendedAutocompleteValueError wb-phone-x autocomplete',
        'FormInputHasWrongButWellIntendedAutocompleteValueError wb-select autocomplete',
        'FormInputHasWrongButWellIntendedAutocompleteValueError wb-webauthn autocomplete',
        'FormInputHasWrongButWellIntendedAutocompleteValueError wb-zip autocomplete',
      ]
    );
  });

  test('labels are checked once per form, as in Chrome', async () => {
    // A label naming a control by name is FormLabelForNameError for that control's form and
    // FormLabelForMatchesNonExistingIdError for every other one; a for that names an element
    // which is not a control is a missing id.
    await expectIssues(
      `<form><input name="first-form-field"></form>
      <form><input name="second-form-field"></form>
      <input name="outside-field">
      <div id="not-a-control"></div>
      <label data-k="for-name" for="second-form-field">a</label>
      <label data-k="for-div" for="not-a-control">b</label>
      <label data-k="for-id" for="real"><span>c</span></label><input id="real" name="r">`,
      [
        'FormLabelForMatchesNonExistingIdError for-div for',
        'FormLabelForMatchesNonExistingIdError for-name for',
        'FormLabelForNameError for-name for',
      ]
    );
  });

  test('a label is matched by name only to one named control, and only with text', async () => {
    await expectIssues(
      `<form>
        <input name="twice"><input name="twice">
        <input name="once">
        <input type="checkbox" name="box">
        <label data-k="for-twice" for="twice">a</label>
        <label data-k="for-empty" for="once"></label>
        <label data-k="for-box" for="box">c</label>
      </form>`,
      [
        'FormLabelForMatchesNonExistingIdError for-box for',
        'FormLabelForMatchesNonExistingIdError for-empty for',
        'FormLabelForMatchesNonExistingIdError for-twice for',
      ]
    );
  });

  test('duplicate ids are found within each form, as in Chrome', async () => {
    await expectIssues(
      `<form><input data-k="f1" id="d" name="a"></form>
      <form><input data-k="f2" id="d" name="b"></form>
      <form><input data-k="s1" id="same" name="c"><input data-k="s2" id="same" name="e"></form>
      <input data-k="o1" id="out" name="g"><input data-k="o2" id="out" name="h">`,
      [
        'FormDuplicateIdForInputError o1 id',
        'FormDuplicateIdForInputError o2 id',
        'FormDuplicateIdForInputError s1 id',
        'FormDuplicateIdForInputError s2 id',
      ]
    );
  });

  test('only the controls autofill fills are checked, as in Chrome', async () => {
    await expectIssues(
      `<form>
        ${['text', 'email', 'month', 'number', 'password', 'search', 'tel', 'url', 'date', 'unknown']
          .map(type => `<input data-k="in-${type}" type="${type}">`)
          .join('')}
        ${['checkbox', 'radio', 'file', 'range', 'color', 'datetime-local', 'time', 'week', 'hidden']
          .map(type => `<input data-k="in-${type}" type="${type}">`)
          .join('')}
        <select data-k="select-one"></select>
        <select data-k="select-multiple" multiple></select>
        <textarea data-k="textarea"></textarea>
      </form>`,
      [
        ...['text', 'email', 'month', 'number', 'password', 'search', 'tel', 'url', 'date', 'unknown'].map(
          type => `FormEmptyIdAndNameAttributesForInputError in-${type} `
        ),
        'FormEmptyIdAndNameAttributesForInputError select-one ',
        'FormEmptyIdAndNameAttributesForInputError textarea ',
      ]
    );
  });
});
