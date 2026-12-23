import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side } from '../../../../test-support/conformance.ts';
import { WAIT_LIMIT, until } from '../../../../test-support/until.ts';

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
 * Runs each step's script on a fresh page, then waits until Chrome and ours each report exactly
 * the step's list as their distinct form issues so far. Chrome reports them in batches and again
 * on later scans, so this polls, failing with what each side had if they do not match in time. Then
 * an input added to the page, once both have reported it, shows that they scanned the page again
 * and found no more. It is put first in the page, as a scan reports only so many issues.
 */
async function expectSteps(steps: [script: string, expected: string[]][]) {
  assert.ok(env);
  const t = await openPage(env, ['Audits.issueAdded']);
  try {
    await t.chrome.send('Audits.enable');
    await t.ours.send('Audits.enable');
    for (const [index, [script, expected]] of steps.entries()) {
      await t.page.evaluate(script);
      const want = [...expected].sort();
      let chrome: string[] = [];
      let ours: string[] = [];
      const fences = (issues: string[]) => issues.filter(issue => issue.includes(' fence-'));
      const others = (issues: string[]) => issues.filter(issue => !issue.includes(' fence-'));
      const same = () =>
        JSON.stringify(chrome) === JSON.stringify(want) && JSON.stringify(ours) === JSON.stringify(want);
      for (const start = Date.now(); Date.now() - start < WAIT_LIMIT; await new Promise(r => setTimeout(r, 50))) {
        chrome = others(await formIssues(t.chrome));
        ours = others(await formIssues(t.ours));
        if (same()) break;
      }
      if (same()) {
        const fence = `fence-${index}`;
        await t.page.evaluate(
          k => document.body.insertAdjacentHTML('afterbegin', `<form><input data-k="${k}"></form>`),
          fence
        );
        const [all, own] = await until(
          async () => [await formIssues(t.chrome), await formIssues(t.ours)] as const,
          sides => sides.every(issues => fences(issues).some(issue => issue.includes(` ${fence} `))),
          `the issue of ${fence} on both sides`
        );
        chrome = others(all);
        ours = others(own);
      }
      assert.deepEqual(chrome, want, 'Chrome');
      assert.deepEqual(ours, want, 'ours');
    }
  } finally {
    await t.page.close();
  }
}

/** {@link expectSteps} with one step that adds `html` to the page. */
const expectIssues = (html: string, expected: string[]) =>
  expectSteps([[`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(html)})`, expected]]);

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

  test('at most 100 issues are reported per scan, the same ones on later scans, as in Chrome', async () => {
    const first = [
      'FormLabelHasNeitherForNorNestedInputError L0 ',
      ...Array.from({ length: 49 }, (_, i) => [
        `FormAriaLabelledByToNonExistingIdError i${i} aria-labelledby`,
        `FormEmptyIdAndNameAttributesForInputError i${i} `,
      ]).flat(),
      'FormAriaLabelledByToNonExistingIdError i49 aria-labelledby',
    ];
    await expectSteps([
      [
        `(() => {
          const f = document.createElement('form');
          f.innerHTML = '<label data-k="L0">x</label>' +
            Array.from({ length: 120 }, (_, i) => '<input data-k="i' + i + '" aria-labelledby="nope">').join('');
          document.body.append(f);
          document.body.insertAdjacentHTML('beforeend', '<form><input data-k="g0"></form><input data-k="out0">');
        })()`,
        first,
      ],
      // A later scan finds the same first 100: the ones after them are still not reported.
      [`document.body.insertAdjacentHTML('beforeend', '<form><input data-k="late"></form>')`, first],
    ]);
  });

  test('controls in shadow trees are checked, ids by tree, as in Chrome', async () => {
    const before = [
      'FormAriaLabelledByToNonExistingIdError a-al aria-labelledby',
      'FormAriaLabelledByToNonExistingIdError o-al-root aria-labelledby',
      'FormDuplicateIdForInputError a2 id',
      'FormDuplicateIdForInputError a3 id',
      'FormDuplicateIdForInputError c1 id',
      'FormDuplicateIdForInputError c2 id',
      'FormDuplicateIdForInputError n1 id',
      'FormDuplicateIdForInputError n2 id',
      'FormEmptyIdAndNameAttributesForInputError a-empty ',
      'FormEmptyIdAndNameAttributesForInputError c-empty ',
      'FormEmptyIdAndNameAttributesForInputError o-empty ',
      'FormInputAssignedAutocompleteValueToIdOrNameAttributeError a-ac name',
      'FormLabelForMatchesNonExistingIdError lab-shadow-name for',
      'FormLabelForNameError lab-shadow-name for',
    ];
    await expectSteps([
      [
        `(() => {
          document.body.insertAdjacentHTML('beforeend',
            '<form><input data-k="light" id="sid" name="l"><div data-k="hostA"></div><div data-k="hostB"></div>' +
            '<div data-k="hostC"></div></form><div data-k="hostOut"></div>' +
            '<label data-k="lab-shadow-name" for="b1">t</label>');
          const attach = (k, mode, html) =>
            (document.querySelector('[data-k=' + k + ']').attachShadow({ mode }).innerHTML = html);
          // Ids: the same id in the document and in a shadow tree, or in two shadow trees, is no
          // duplicate. aria-labelledby is looked up in the document. Labels in shadow trees are
          // not checked, but a label's for finds a control in a shadow tree by name.
          attach('hostA', 'open',
            '<input data-k="a1" id="sid" name="a1"><input data-k="a2" id="dupA" name="a2">' +
            '<input data-k="a3" id="dupA" name="a3"><input data-k="a-empty">' +
            '<input data-k="a-al" name="aal" aria-labelledby="nope"><input data-k="a-ac" name="email">' +
            '<label data-k="a-lab">t</label><input data-k="x1" id="cross" name="x1">');
          attach('hostB', 'open', '<input data-k="b1" id="dupA" name="b1"><input data-k="x2" id="cross" name="x2">');
          attach('hostC', 'closed',
            '<input data-k="c-empty"><input data-k="c1" id="dupC" name="c1"><input data-k="c2" id="dupC" name="c2">');
          attach('hostOut', 'open',
            '<input data-k="o1" id="sid" name="o1"><input data-k="o-empty"><span id="inroot"></span>' +
            '<input data-k="o-al-root" name="oal" aria-labelledby="inroot"><div data-k="nested"></div>');
          document.querySelector('[data-k=hostOut]').shadowRoot.querySelector('[data-k=nested]')
            .attachShadow({ mode: 'open' }).innerHTML =
              '<input data-k="n1" id="sid" name="n1"><input data-k="n2" id="sid" name="n2">';
        })()`,
        before,
      ],
      // A change inside a shadow tree is scanned too.
      [
        `(() => {
          const input = document.createElement('input');
          input.dataset.k = 'o-late';
          document.querySelector('[data-k=hostOut]').shadowRoot.append(input);
        })()`,
        [...before, 'FormEmptyIdAndNameAttributesForInputError o-late '],
      ],
    ]);
  });

  test('a shadow root attached to an element already in the page is checked, as in Chrome', async () => {
    const empty = (k: string) => `FormEmptyIdAndNameAttributesForInputError ${k} `;
    const base = [empty('base')];
    // No other change to the page: only the new root and what is put in it, in the same task as
    // attachShadow or a later one, open or closed.
    await expectSteps([
      [
        `document.body.insertAdjacentHTML('beforeend',
          '<form><input data-k="base"></form><div id="h1"></div><div id="h2"></div><div id="h3"></div><div id="h4"></div>')`,
        base,
      ],
      [
        `document.getElementById('h1').attachShadow({ mode: 'open' }).innerHTML = '<input data-k="open-same">'`,
        [...base, empty('open-same')],
      ],
      [
        `document.getElementById('h2').attachShadow({ mode: 'closed' }).innerHTML = '<input data-k="closed-same">'`,
        [...base, empty('open-same'), empty('closed-same')],
      ],
      [
        `window.openLater = document.getElementById('h3').attachShadow({ mode: 'open' });
         window.closedLater = document.getElementById('h4').attachShadow({ mode: 'closed' })`,
        [...base, empty('open-same'), empty('closed-same')],
      ],
      [
        `openLater.innerHTML = '<input data-k="open-later">'; closedLater.innerHTML = '<input data-k="closed-later">'`,
        [...base, empty('open-same'), empty('closed-same'), empty('open-later'), empty('closed-later')],
      ],
    ]);
  });

  test('a shadow root attached in a same-origin iframe is checked, as in Chrome', async () => {
    await expectSteps([
      [
        `(() => {
          const frame = document.createElement('iframe');
          frame.id = 'fr';
          document.body.append(frame);
          frame.contentDocument.body.innerHTML = '<form><input data-k="fbase"></form><div id="h1"></div><div id="h2"></div>';
        })()`,
        ['FormEmptyIdAndNameAttributesForInputError fbase '],
      ],
      [
        `(() => {
          const doc = document.getElementById('fr').contentDocument;
          doc.getElementById('h1').attachShadow({ mode: 'open' }).innerHTML = '<input data-k="f-open">';
          doc.getElementById('h2').attachShadow({ mode: 'closed' }).innerHTML = '<input data-k="f-closed">';
        })()`,
        [
          'FormEmptyIdAndNameAttributesForInputError f-closed ',
          'FormEmptyIdAndNameAttributesForInputError f-open ',
          'FormEmptyIdAndNameAttributesForInputError fbase ',
        ],
      ],
    ]);
  });

  test('shadow roots attached before enabling are reported on enable, as in Chrome', async () => {
    assert.ok(env);
    const t = await openPage(env, ['Audits.issueAdded']);
    try {
      await t.page.evaluate(`(() => {
        document.body.insertAdjacentHTML('beforeend', '<div id="h1"></div><div id="h2"></div>');
        document.getElementById('h1').attachShadow({ mode: 'open' }).innerHTML = '<input data-k="d-open">';
        document.getElementById('h2').attachShadow({ mode: 'closed' }).innerHTML = '<input data-k="d-closed">';
      })()`);
      await t.chrome.send('Audits.enable');
      await t.ours.send('Audits.enable');
      const want = [
        'FormEmptyIdAndNameAttributesForInputError d-closed ',
        'FormEmptyIdAndNameAttributesForInputError d-open ',
      ];
      let chrome: string[] = [];
      let ours: string[] = [];
      for (const start = Date.now(); Date.now() - start < WAIT_LIMIT; await new Promise(r => setTimeout(r, 50))) {
        chrome = await formIssues(t.chrome);
        ours = await formIssues(t.ours);
        if (JSON.stringify([chrome, ours]) === JSON.stringify([want, want])) break;
      }
      assert.deepEqual(chrome, want, 'Chrome');
      assert.deepEqual(ours, want, 'ours');
    } finally {
      await t.page.close();
    }
  });

  test('a scan pending when the session resets sends nothing', async () => {
    assert.ok(env);
    const t = await openPage(env, ['Audits.issueAdded']);
    try {
      await t.ours.send('Audits.enable');
      const before = await t.page.evaluate(() => window.__ours.length);
      // A second session scans for the same change, as long after it: enabled later, it scans last.
      await t.page.evaluate(async () => {
        const other = window.DevtoolsAnywhere.createCdpSession();
        const forms: string[] = [];
        Reflect.set(window, '__otherForms', forms);
        other.onMessage(m => {
          const type = JSON.parse(m).params?.issue?.details.genericIssueDetails?.errorType;
          if (type) forms.push(type);
        });
        await other.call('Audits.enable');
      });
      // The change schedules a scan, in a microtask; the reset comes before it runs.
      await t.page.evaluate(async () => {
        document.body.insertAdjacentHTML('beforeend', '<input data-k="r1">');
        await Promise.resolve();
        window.__session.reset();
      });
      await until(
        () => t.page.evaluate(() => Reflect.get(window, '__otherForms') as string[]),
        forms => forms.includes('FormEmptyIdAndNameAttributesForInputError'),
        "the second session's scan"
      );
      assert.deepEqual(await t.page.evaluate(n => window.__ours.slice(n).map(m => m.method), before), []);
      // Enabling again finds it, as a first enable would.
      await t.ours.send('Audits.enable');
      for (const start = Date.now(); Date.now() - start < WAIT_LIMIT; await new Promise(r => setTimeout(r, 50))) {
        if ((await formIssues(t.ours)).length) break;
      }
      assert.deepEqual(await formIssues(t.ours), ['FormEmptyIdAndNameAttributesForInputError r1 ']);
    } finally {
      await t.page.close();
    }
  });
});
