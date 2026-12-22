import type { Protocol } from 'devtools-protocol';
import { isShadowRoot } from '../../core/realm';
import { namesFieldType, wrongButWellIntended } from './autocomplete';

type FormError = Protocol.Audits.GenericIssueErrorType;

/** Reports one form issue: its error type, the element and the attribute at fault. */
export type AddFormIssue = (errorType: FormError, el: Element, attribute: string) => void;

/** Chrome reports at most this many form issues per scan of a document, repeats included. */
const MAX_PER_SCAN = 100;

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

/** The shadow host of the tree a node is in, or `null` in the document's own tree. */
function hostOf(node: Node): Element | null {
  const root = node.getRootNode();
  return isShadowRoot(root) ? root.host : null;
}

/**
 * The form autofill counts a control in: the outermost form among its owner and that owner's (or,
 * without one, its own) shadow-including ancestors; `null` for a control outside any form.
 */
function ownerOf(el: Element): Element | null {
  let found: Element | null = (el as HTMLInputElement).form;
  for (let node: Element | null = found ?? el; node;) {
    const parent: Node | null = node.parentNode;
    node = parent && isShadowRoot(parent) ? parent.host : node.parentElement;
    if (node?.localName === 'form') found = node;
  }
  return found;
}

/** Collects controls in shadow-including tree order, and the shadow roots walked to find them. */
function collect(
  root: Document | ShadowRoot,
  shadowRootOf: (host: Element) => ShadowRoot | null,
  controls: Element[],
  roots: ShadowRoot[]
) {
  for (const el of root.querySelectorAll('*')) {
    if (isControl(el)) controls.push(el);
    const shadow = shadowRootOf(el);
    if (shadow) {
      roots.push(shadow);
      collect(shadow, shadowRootOf, controls, roots);
    }
  }
}

type Found = [FormError, Element, string];

/** One form's control issues, in Chrome's order (`EmitFormControlIssues`). */
function controlIssues(doc: Document, group: Element[], labels: HTMLLabelElement[], out: Found[]) {
  for (const label of labels) {
    if (!label.control && !label.hasAttribute('for'))
      out.push(['FormLabelHasNeitherForNorNestedInputError', label, '']);
  }
  for (const el of group) {
    // Looked up in the document, also for a control in a shadow tree, as Chrome does.
    const labelledBy = el.getAttribute('aria-labelledby')?.split(/[\t\n\f\r ]+/) ?? [];
    if (labelledBy.some(id => id && !doc.getElementById(id))) {
      out.push(['FormAriaLabelledByToNonExistingIdError', el, 'aria-labelledby']);
    }
    const autocomplete = el.getAttribute('autocomplete');
    if (autocomplete === '') out.push(['FormAutocompleteAttributeEmptyError', el, 'autocomplete']);
    else if (autocomplete !== null && wrongButWellIntended(autocomplete)) {
      out.push(['FormInputHasWrongButWellIntendedAutocompleteValueError', el, 'autocomplete']);
    }
    if (!el.id && !el.getAttribute('name')) out.push(['FormEmptyIdAndNameAttributesForInputError', el, '']);
    if (autocomplete === null) {
      if (namesFieldType(el.id)) out.push(['FormInputAssignedAutocompleteValueToIdOrNameAttributeError', el, 'id']);
      else if (namesFieldType(el.getAttribute('name') ?? '')) {
        out.push(['FormInputAssignedAutocompleteValueToIdOrNameAttributeError', el, 'name']);
      }
    }
  }
  // The same id in the same tree (the document's, or one shadow host's), sorted by id.
  const trees = new Map<Element | null, Map<string, Element[]>>();
  for (const el of group) {
    if (!el.id) continue;
    const host = hostOf(el);
    const ids = trees.get(host) ?? new Map<string, Element[]>();
    ids.set(el.id, [...(ids.get(el.id) ?? []), el]);
    trees.set(host, ids);
  }
  const same = [...trees.values()].flatMap(ids => [...ids].filter(([, els]) => els.length > 1));
  same.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [, els] of same) for (const el of els) out.push(['FormDuplicateIdForInputError', el, 'id']);
}

/**
 * Finds a document's form issues as Chrome's autofill does, also in shadow trees (open ones, and
 * the closed ones `shadowRootOf` knows), and reports the first {@link MAX_PER_SCAN} in Chrome's
 * order. Returns the shadow roots it looked into, for the caller to watch.
 */
export function findFormIssues(
  doc: Document,
  form: AddFormIssue,
  shadowRootOf: (host: Element) => ShadowRoot | null = host => host.shadowRoot
): ShadowRoot[] {
  const controls: Element[] = [];
  const roots: ShadowRoot[] = [];
  collect(doc, shadowRootOf, controls, roots);
  // Chrome checks each form autofill extracts on its own: each outermost form with controls, in
  // document order, then the controls outside any form. Labels are the document's own.
  const groups = new Map<Element | null, Element[]>();
  for (const el of controls) {
    const owner = ownerOf(el);
    groups.set(owner, [...(groups.get(owner) ?? []), el]);
  }
  const outside = groups.get(null);
  groups.delete(null);
  const ordered = [...groups.values()];
  if (outside) ordered.push(outside);
  const labels = [...doc.querySelectorAll('label')];
  const found: Found[] = [];
  for (const group of ordered) controlIssues(doc, group, labels, found);
  // A label's `for` is checked against each form: when it names exactly one of that form's
  // controls by name and the label has text, autofill takes it as that control's label
  // (FormLabelForNameError); otherwise it is FormLabelForMatchesNonExistingIdError. With two
  // forms, a label naming a control by name gets both.
  for (const group of ordered) {
    for (const label of labels) {
      const target = label.getAttribute('for');
      if (label.control || target === null) continue;
      const named = target ? group.filter(el => el.getAttribute('name') === target) : [];
      const byName = !!label.textContent?.trim() && named.length === 1;
      found.push([byName ? 'FormLabelForNameError' : 'FormLabelForMatchesNonExistingIdError', label, 'for']);
    }
  }
  for (const [errorType, el, attribute] of found.slice(0, MAX_PER_SCAN)) form(errorType, el, attribute);
  return roots;
}
