// What the overlay computes for Chrome's overlay drawing code (../drawing.ts) to draw: the data
// Blink's inspector_highlight.cc gives Chrome's overlay, in the same format. Coordinates are CSS
// px of the top viewport, where the overlay's iframe is.
import type { Protocol } from 'devtools-protocol';

/** A path as Blink gives it: `['M', x, y, 'L', x, y, …, 'Z']`. */
export type PathCommands = (string | number)[];

/**
 * Whether Blink can lay an element out as a flex or grid container to the overlay, whatever its
 * `display` (measured): not a replaced element, an SVG element or a frameset; a fieldset (whose
 * anonymous content box is laid out) only for the persistent grid overlay; a select for flex only.
 */
export const laysOutItems = (el: Element, kind: 'flex' | 'grid' | 'hovered grid') =>
  el.namespaceURI !== 'http://www.w3.org/2000/svg' &&
  !/^(img|input|textarea|video|audio|canvas|iframe|embed|object|progress|frameset)$/.test(el.localName) &&
  !(kind !== 'grid' && el.localName === 'fieldset') &&
  !(kind !== 'flex' && el.localName === 'select');

/** A point mapped through a matrix, as `[x, y]`. */
function map(m: DOMMatrixReadOnly, x: number, y: number): [number, number] {
  const p = m.transformPoint({ x, y });
  return [p.x, p.y];
}

/** A rectangle of local coordinates mapped through `m`, clockwise from its top left, closed. */
export function rectPath(m: DOMMatrixReadOnly, left: number, top: number, right: number, bottom: number): PathCommands {
  return [
    'M',
    ...map(m, left, top),
    'L',
    ...map(m, right, top),
    'L',
    ...map(m, right, bottom),
    'L',
    ...map(m, left, bottom),
    'Z',
  ];
}

/** A line of local coordinates mapped through `m`, as a path part. */
export const linePath = (m: DOMMatrixReadOnly, x1: number, y1: number, x2: number, y2: number): PathCommands => [
  'M',
  ...map(m, x1, y1),
  'L',
  ...map(m, x2, y2),
];

/** A color as Blink writes it into the overlay's data. */
export const rgba = (c: Protocol.DOM.RGBA) => `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a ?? 1})`;

/** A config's colors and other values as the overlay takes them: colors as CSS, the rest as given. */
export function convert<T extends object>(config: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    out[key] = isRgba(value) ? rgba(value) : typeof value === 'object' && value !== null ? convert(value) : value;
  }
  return out;
}

const isRgba = (value: unknown): value is Protocol.DOM.RGBA =>
  typeof value === 'object' &&
  value !== null &&
  ['r', 'g', 'b'].every(key => typeof Reflect.get(value, key) === 'number');

/** The angle of the element's x axis in the top viewport, in degrees, as Blink's rotationAngle. */
export const rotationOf = (m: DOMMatrixReadOnly) => Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
