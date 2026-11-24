/**
 * The parts of Chrome's autofill parsing of the `autocomplete` attribute that its form issues
 * use (components/autofill/core/common/autocomplete_parsing_util.cc).
 */

/** Field types autofill recognizes, after `_` → `-` and a leading `phone` → `tel`. */
const FIELD_TYPES = new Set([
  // Standardized.
  'additional-name',
  'address-level1',
  'address-level2',
  'address-level3',
  'address-line1',
  'address-line2',
  'address-line3',
  'bday-day',
  'bday-month',
  'bday-year',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-family-name',
  'cc-given-name',
  'cc-name',
  'cc-number',
  'cc-type',
  'country',
  'country-name',
  'email',
  'family-name',
  'given-name',
  'honorific-prefix',
  'name',
  'one-time-code',
  'organization',
  'postal-code',
  'street-address',
  'tel-area-code',
  'tel-country-code',
  'tel-extension',
  'tel',
  'tel-local',
  'tel-local-prefix',
  'tel-local-suffix',
  'tel-national',
  'transaction-amount',
  'transaction-currency',
  // Proposed.
  'address',
  'coupon-code',
  'username',
  // Reasonable guesses.
  'company',
  'first-name',
  'gift-code',
  'iban',
  'locality',
  'promo-code',
  'promotional-code',
  'promotion-code',
  'region',
  'tel-ext',
]);

const WELL_INTENDED = [
  'street',
  'password',
  'address',
  'bday',
  'cc-',
  'family',
  'name',
  'country',
  'tel',
  'phone',
  'transaction',
  'code',
  'zip',
  'state',
  'city',
  'shipping',
  'billing',
];
const MEANT_TO_DISABLE = ['off', 'disabled', 'nope', 'noop', 'fake', 'false', 'new'];

const tokenize = (value: string) =>
  value
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
    .filter(Boolean);
const ignored = (tokens: string[]) =>
  tokens.length === 0 || (tokens.length === 1 && ['on', 'off', 'false'].includes(tokens[0] ?? ''));

/** The field type a token names, or `undefined` when autofill does not recognize it. */
function fieldType(token: string): string | undefined {
  let value = token.replaceAll('_', '-');
  if (value.startsWith('phone')) value = 'tel' + value.slice('phone'.length);
  return FIELD_TYPES.has(value) ? value : undefined;
}

const isTel = (type: string) => type === 'tel' || type.startsWith('tel-');

/**
 * Whether a value parses as an autocomplete attribute that names a field type autofill knows
 * (`ParseAutocompleteAttribute`, with a field type neither unspecified nor unrecognized).
 */
export function namesFieldType(value: string): boolean {
  const tokens = tokenize(value);
  if (ignored(tokens)) return false;
  while (['webauthn', 'webidentity', 'email-verification-token'].includes(tokens.at(-1) ?? '')) tokens.pop();
  const last = tokens.pop();
  if (last === undefined) return false;
  const type = fieldType(last);
  const hint = tokens.at(-1);
  if (hint === 'home' || hint === 'work' || hint === 'mobile') {
    const fits = hint === 'mobile' ? !!type && isTel(type) : type === 'email' || (!!type && isTel(type));
    if (!fits) return false;
    tokens.pop();
  }
  if (tokens.at(-1) === 'billing' || tokens.at(-1) === 'shipping') tokens.pop();
  if (tokens.at(-1)?.startsWith('section-')) tokens.pop();
  return tokens.length === 0 && type !== undefined;
}

/** `IsAutocompleteTypeWrongButWellIntended`: an unknown field type that looks like a real one. */
export function wrongButWellIntended(value: string): boolean {
  if (value.length >= 70) return false;
  const tokens = tokenize(value);
  if (ignored(tokens)) return false;
  if (tokens.at(-1) === 'webauthn') tokens.pop();
  if (tokens.at(-1) === 'webidentity') tokens.pop();
  const token = tokens.at(-1);
  if (token === undefined) return false;
  if (token === 'new-password' || token === 'current-password' || fieldType(token)) return false;
  return WELL_INTENDED.some(k => token.includes(k)) && !MEANT_TO_DISABLE.some(k => token.includes(k));
}
