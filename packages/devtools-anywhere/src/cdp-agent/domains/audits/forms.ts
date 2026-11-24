import type { Protocol } from 'devtools-protocol';
import { namesFieldType, wrongButWellIntended } from './autocomplete';

type FormError = Protocol.Audits.GenericIssueErrorType;

/** Reports one form issue: its error type, the element and the attribute at fault. */
export type AddFormIssue = (errorType: FormError, el: Element, attribute: string) => void;

/** Form controls whose id and name Chrome's autofill reads. */
const isControl = (el: Element) =>
  (el.localName === 'input' &&
    !['hidden', 'submit', 'button', 'reset', 'image'].includes(el.getAttribute('type')?.toLowerCase() ?? '')) ||
  el.localName === 'select' ||
  el.localName === 'textarea';

/** Finds a document's form issues from the DOM, as Chrome's autofill does. */
export function findFormIssues(doc: Document, form: AddFormIssue) {
  const controls = [...doc.querySelectorAll('input, select, textarea')].filter(isControl);
  const ids = new Map<string, Element[]>();
  for (const el of controls) {
    if (el.id) ids.set(el.id, [...(ids.get(el.id) ?? []), el]);
    else if (!el.getAttribute('name')) form('FormEmptyIdAndNameAttributesForInputError', el, '');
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
  for (const same of ids.values()) {
    if (same.length > 1) for (const el of same) form('FormDuplicateIdForInputError', el, 'id');
  }
  for (const label of doc.querySelectorAll('label')) {
    const target = label.getAttribute('for');
    if (target === null) {
      if (!label.control) form('FormLabelHasNeitherForNorNestedInputError', label, '');
    } else if (!doc.getElementById(target)) {
      const byName = controls.some(el => el.getAttribute('name') === target);
      form(byName ? 'FormLabelForNameError' : 'FormLabelForMatchesNonExistingIdError', label, 'for');
    }
  }
}
