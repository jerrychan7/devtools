import type { Protocol } from 'devtools-protocol';
import { namesFieldType, wrongButWellIntended } from './autocomplete';

type FormError = Protocol.Audits.GenericIssueErrorType;

/** Reports one form issue: its error type, the element and the attribute at fault. */
export type AddFormIssue = (errorType: FormError, el: Element, attribute: string) => void;

/** Input types that are not text-like but that autofill fills (`GetAutofillFormControlType`). */
const FILLED_INPUTS = ['email', 'month', 'number', 'password', 'search', 'tel', 'url', 'date'];
const NOT_TEXT = [
  'button',
  'checkbox',
  'color',
  'datetime-local',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
  'time',
  'week',
];

/** Form controls autofill reads (`IsAutofillableElement`): text-like inputs, single selects, textareas. */
function isControl(el: Element) {
  if (el.localName === 'input') {
    const type = el.getAttribute('type')?.toLowerCase() ?? '';
    return FILLED_INPUTS.includes(type) || !NOT_TEXT.includes(type);
  }
  return (el.localName === 'select' && !el.hasAttribute('multiple')) || el.localName === 'textarea';
}

/** The outermost form that owns a control, or `null` for a control outside any form. */
function ownerOf(el: Element): Element | null {
  let owner: Element | null = (el as HTMLInputElement).form;
  for (let up = owner?.parentElement?.closest('form'); up; up = up.parentElement?.closest('form')) owner = up;
  return owner;
}

/** Finds a document's form issues from the DOM, as Chrome's autofill does. */
export function findFormIssues(doc: Document, form: AddFormIssue) {
  const controls = [...doc.querySelectorAll('input, select, textarea')].filter(isControl);
  // Chrome checks each form autofill extracts on its own: each outermost form with controls,
  // and the controls outside any form.
  const groups = new Map<Element | null, Element[]>();
  for (const el of controls) groups.set(ownerOf(el), [...(groups.get(ownerOf(el)) ?? []), el]);
  for (const el of controls) {
    if (!el.id && !el.getAttribute('name')) form('FormEmptyIdAndNameAttributesForInputError', el, '');
    const labelledBy = el.getAttribute('aria-labelledby')?.split(/[\t\n\f\r ]+/) ?? [];
    if (labelledBy.some(id => id && !doc.getElementById(id))) {
      form('FormAriaLabelledByToNonExistingIdError', el, 'aria-labelledby');
    }
    const autocomplete = el.getAttribute('autocomplete');
    if (autocomplete === '') form('FormAutocompleteAttributeEmptyError', el, 'autocomplete');
    if (autocomplete === null) {
      if (namesFieldType(el.id)) form('FormInputAssignedAutocompleteValueToIdOrNameAttributeError', el, 'id');
      else if (namesFieldType(el.getAttribute('name') ?? '')) {
        form('FormInputAssignedAutocompleteValueToIdOrNameAttributeError', el, 'name');
      }
    } else if (wrongButWellIntended(autocomplete)) {
      form('FormInputHasWrongButWellIntendedAutocompleteValueError', el, 'autocomplete');
    }
  }
  for (const group of groups.values()) {
    const ids = new Map<string, Element[]>();
    for (const el of group) if (el.id) ids.set(el.id, [...(ids.get(el.id) ?? []), el]);
    for (const same of ids.values()) {
      if (same.length > 1) for (const el of same) form('FormDuplicateIdForInputError', el, 'id');
    }
  }
  // A label's `for` is checked against each form: when it names exactly one of that form's
  // controls by name and the label has text, autofill takes it as that control's label
  // (FormLabelForNameError); otherwise it is FormLabelForMatchesNonExistingIdError. With two
  // forms, a label naming a control by name gets both.
  for (const label of doc.querySelectorAll('label')) {
    if (label.control) continue;
    const target = label.getAttribute('for');
    if (target === null) {
      if (controls.length) form('FormLabelHasNeitherForNorNestedInputError', label, '');
      continue;
    }
    const text = !!label.textContent?.trim();
    for (const group of groups.values()) {
      const named = target ? group.filter(el => el.getAttribute('name') === target) : [];
      const byName = text && named.length === 1;
      form(byName ? 'FormLabelForNameError' : 'FormLabelForMatchesNonExistingIdError', label, 'for');
    }
  }
}
