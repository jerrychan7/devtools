// Checks a command's object parameter as Chrome's generated bindings deserialize it, with the
// same errors: each field's type in the order the message gives them, nested objects where they
// are, then the mandatory fields missing, by name.
import { CdpError } from '../../core/session';

type Type = 'int32' | 'double' | 'string' | 'boolean' | Shape | [Shape];
/** An object's fields: their types (`[Shape]` an array of such objects), and whether each may be left out. */
export type Shape = { [field: string]: [Type, 'optional'?] };

const isInt32 = (v: unknown) => Number.isInteger(v) && Number(v) >= -(2 ** 31) && Number(v) < 2 ** 31;

/**
 * Throws Chrome's -32602 for the first field of `value` (at `path`) not of `shape`; the command's
 * own parameters with `params` for `value` and '' for `path`.
 */
export function deserialize(value: unknown, shape: Shape, path: string): void {
  const bad = (name: string, why: string): never => {
    throw new CdpError('Invalid parameters', -32602, `Failed to deserialize params${name && '.'}${name} - ${why}`);
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad(path, 'CBOR: map start expected');
  const fields = new Map<string, unknown>(Object.entries(value));
  for (const [name, field] of fields) {
    const type = shape[name]?.[0];
    if (type === undefined) continue;
    const at = path ? `${path}.${name}` : name;
    if (type === 'int32') {
      if (!isInt32(field)) bad(at, 'BINDINGS: int32 value expected');
    } else if (type === 'double') {
      if (typeof field !== 'number') bad(at, 'BINDINGS: double value expected');
    } else if (type === 'string') {
      if (typeof field !== 'string') bad(at, 'BINDINGS: string value expected');
    } else if (type === 'boolean') {
      if (typeof field !== 'boolean') bad(at, 'BINDINGS: bool value expected');
    } else if (Array.isArray(type)) {
      // Chrome names an array's items by the array's path, without their index.
      if (!Array.isArray(field)) bad(at, 'CBOR: array start expected');
      for (const item of field as unknown[]) deserialize(item, type[0], at);
    } else deserialize(field, type, at);
  }
  for (const name of Object.keys(shape).sort())
    if (shape[name]?.[1] !== 'optional' && fields.get(name) === undefined)
      bad(path ? `${path}.${name}` : name, 'BINDINGS: mandatory field missing');
}

/** DOM.Rect. */
export const RECT: Shape = {
  x: ['double'],
  y: ['double'],
  width: ['double'],
  height: ['double'],
};
/** DOM.RGBA. */
export const RGBA: Shape = {
  r: ['int32'],
  g: ['int32'],
  b: ['int32'],
  a: ['double', 'optional'],
};

/** A command's mandatory boolean parameter, checked with the errors of Chrome's bindings. */
export function bool(params: object, name: string): boolean {
  const value: unknown = Reflect.get(params, name);
  if (typeof value !== 'boolean')
    throw new CdpError(
      'Invalid parameters',
      -32602,
      `Failed to deserialize params.${name} - BINDINGS: ${value === undefined ? 'mandatory field missing' : 'bool value expected'}`
    );
  return value;
}

/** Throws Chrome's -32602 for a command's mandatory parameter left out. */
export function mandatory(params: object, name: string): void {
  if (Reflect.get(params, name) === undefined)
    throw new CdpError(
      'Invalid parameters',
      -32602,
      `Failed to deserialize params.${name} - BINDINGS: mandatory field missing`
    );
}
