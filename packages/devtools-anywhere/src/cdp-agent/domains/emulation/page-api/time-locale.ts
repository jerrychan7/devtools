// Emulation.setTimezoneOverride and Emulation.setLocaleOverride: the time zone and the locale the page's
// scripts get by default. As in Chrome (measured on 159):
// - the time zone is Intl.DateTimeFormat's default, and Date's local time: its getters and setters, the
//   offset, toString() and the dates it makes from local fields or a string without a zone;
// - the locale is every Intl constructor's default, and that of toLocaleString() and the like,
//   localeCompare() and toLocaleLowerCase()/toLocaleUpperCase(); navigator.language stays, and Date's
//   toString() names the zone in the locale;
// - an unknown time zone is ignored, the one before it staying; an unknown locale is an error.
// Done by wrapping, in each of the page's windows, the Intl constructors and Date (proxies, so that
// instanceof and the prototypes stay) and the prototype methods that use the defaults; the wrappers read
// the overrides when called, and the browser's are put back once neither is set. Dedicated workers,
// which Chrome gives both overrides, are not done.
import { CdpError } from '../../../core/session';
import { onWindows, type PageWindow } from './windows';

let timeZone: string | undefined;
let locale: string | undefined;
const owners: { timeZone?: object | undefined; locale?: object | undefined } = {};

type Fn = (this: unknown, ...args: unknown[]) => unknown;
type IntlCtor = new (...args: unknown[]) => unknown;

/** What a window had before it was wrapped: each object's descriptors, put back when unwrapped. */
const saved = new WeakMap<PageWindow, [object, PropertyKey, PropertyDescriptor][]>();

/** Intl constructors and the index of their options; those that take a locale only. */
const INTL: Record<string, boolean> = {
  DateTimeFormat: true,
  NumberFormat: false,
  Collator: false,
  PluralRules: false,
  RelativeTimeFormat: false,
  ListFormat: false,
  Segmenter: false,
  DisplayNames: false,
  DurationFormat: false,
};

/** Arguments `(locales, options)` with the overrides as their defaults; `zone`: options take a time zone. */
function fill(args: unknown[], at: number, zone: boolean): unknown[] {
  const out = args.slice();
  while (out.length < at + 2) out.push(undefined);
  if (locale !== undefined && out[at] === undefined) out[at] = locale;
  if (zone && timeZone !== undefined) {
    const options = out[at + 1];
    if (options === undefined || options === null || typeof options === 'object') {
      const o = (options ?? {}) as { timeZone?: unknown };
      if (o.timeZone === undefined) out[at + 1] = { ...o, timeZone };
    }
  }
  return out;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A string with a zone, or an ISO date alone (which is UTC): Date.parse() gives the same time whatever the zone. */
const ABSOLUTE =
  /^\s*[+-]?\d{4,6}(?:-\d\d(?:-\d\d)?)?\s*$|(?:\d[Zz]|[+-]\d\d:?\d\d)\s*(?:\(.*\))?\s*$|\b(?:GMT|UTC|UT|[ECMP][SD]T)\b/i;

/** Wraps `w`: its Intl constructors, Date and the prototype methods that use a default locale or zone. */
function wrap(w: PageWindow) {
  const undo: [object, PropertyKey, PropertyDescriptor][] = [];
  const replace = (target: object, key: PropertyKey, value: unknown) => {
    const d = Object.getOwnPropertyDescriptor(target, key);
    if (!d) return;
    undo.push([target, key, d]);
    Object.defineProperty(target, key, { ...d, value });
  };
  /** A method calling `original` with its arguments changed by `change`, named and sized as it. */
  const method = (target: object, key: string, change: (args: unknown[]) => unknown[]) => {
    const original = Reflect.get(target, key) as Fn | undefined;
    if (typeof original !== 'function') return;
    const fn = {
      [key](this: unknown, ...args: unknown[]) {
        return original.apply(this, change(args));
      },
    }[key] as Fn;
    Object.defineProperty(fn, 'length', { value: original.length });
    replace(target, key, fn);
  };

  const NativeDTF = w.Intl.DateTimeFormat;
  /** The objects made with the overridden locale as their default, with it: Chrome's resolve to it as it is. */
  const byDefault = new WeakMap<object, string>();
  const make = (made: unknown, args: unknown[]) => {
    if (locale !== undefined && args[0] === undefined && typeof made === 'object' && made) byDefault.set(made, locale);
    return made;
  };
  for (const [name, zone] of Object.entries(INTL)) {
    const ctor = Reflect.get(w.Intl, name) as IntlCtor | undefined;
    if (typeof ctor !== 'function') continue;
    const proxy: IntlCtor = new Proxy(ctor, {
      construct: (target, args, newTarget) =>
        make(Reflect.construct(target, fill(args, 0, zone), newTarget === proxy ? target : newTarget), args) as object,
      apply: (target, self, args) => make(Reflect.apply(target, self, fill(args, 0, zone)), args),
    });
    replace(w.Intl, name, proxy);
    const resolved = Reflect.get(ctor.prototype as object, 'resolvedOptions') as Fn | undefined;
    if (typeof resolved === 'function')
      replace(
        ctor.prototype as object,
        'resolvedOptions',
        {
          resolvedOptions(this: object) {
            const options = resolved.call(this) as { locale?: string };
            const tag = byDefault.get(this);
            if (tag !== undefined) options.locale = tag;
            return options;
          },
        }.resolvedOptions
      );
  }

  for (const key of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])
    method(w.Date.prototype, key, args => fill(args, 0, true));
  method(w.Number.prototype, 'toLocaleString', args => fill(args, 0, false));
  if (w.BigInt) method(w.BigInt.prototype, 'toLocaleString', args => fill(args, 0, false));
  method(w.String.prototype, 'localeCompare', args => fill(args, 1, false));
  for (const key of ['toLocaleLowerCase', 'toLocaleUpperCase'])
    method(w.String.prototype, key, args => (locale !== undefined && args[0] === undefined ? [locale] : args));

  // ---- Date's local time ----
  const NativeDate = w.Date;
  const proto = NativeDate.prototype;
  const natives: Record<string, Fn> = {};
  for (const key of Object.getOwnPropertyNames(proto)) {
    const v = Object.getOwnPropertyDescriptor(proto, key)?.value as unknown;
    if (typeof v === 'function') natives[key] = v as Fn;
  }
  /** The browser's Date method `key`. */
  const native = (key: string): Fn => natives[key] ?? (() => NaN);
  const time = (d: unknown) => native('getTime').call(d) as number;
  const utc = (key: string, t: number, ...args: unknown[]) => native(key).call(new NativeDate(t), ...args) as number;
  const realZone = new NativeDTF().resolvedOptions().timeZone;
  const zone = () => timeZone ?? realZone;
  let partsFor: [string, Intl.DateTimeFormat] | undefined;
  /** The zone's offset from UTC at `t`, in ms (east positive). */
  const offset = (t: number): number => {
    if (Number.isNaN(t)) return NaN;
    const z = zone();
    if (partsFor?.[0] !== z)
      partsFor = [
        z,
        new NativeDTF('en-US', {
          timeZone: z,
          hourCycle: 'h23',
          era: 'short',
          year: 'numeric',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: 'numeric',
          second: 'numeric',
        }),
      ];
    const p: Record<string, string> = {};
    for (const { type, value } of partsFor[1].formatToParts(t)) p[type] = value;
    const year = p['era'] === 'BC' || p['era'] === 'B' ? 1 - Number(p['year']) : Number(p['year']);
    const wall = new NativeDate(0);
    native('setUTCFullYear').call(wall, year, Number(p['month']) - 1, Number(p['day']));
    native('setUTCHours').call(wall, Number(p['hour']), Number(p['minute']), Number(p['second']), 0);
    const ms = ((t % 1000) + 1000) % 1000;
    return time(wall) + ms - t;
  };
  /** The local time at `t`, as a time whose UTC fields are the local ones. */
  const local = (t: number) => t + offset(t);
  /** The time whose local fields are the UTC fields of `wall`. */
  const fromLocal = (wall: number) => {
    if (!Number.isFinite(wall)) return NaN;
    const guess = wall - offset(wall);
    return wall - offset(guess);
  };
  const clip = (t: number) => (Math.abs(t) > 8.64e15 || Number.isNaN(t) ? NaN : Math.trunc(t) + 0);
  const zoneName = (t: number) =>
    new NativeDTF(locale, { timeZone: zone(), timeZoneName: 'long' })
      .formatToParts(t)
      .find(part => part.type === 'timeZoneName')?.value ?? '';
  const yearText = (y: number) => (y < 0 ? '-' + pad(-y, 6) : pad(y, 4));
  const dateText = (l: number) =>
    `${DAYS[utc('getUTCDay', l)]} ${MONTHS[utc('getUTCMonth', l)]} ${pad(utc('getUTCDate', l))} ${yearText(utc('getUTCFullYear', l))}`;
  const timeText = (t: number, l: number) => {
    const off = Math.round(offset(t) / 60000);
    const sign = off < 0 ? '-' : '+';
    const a = Math.abs(off);
    return `${pad(utc('getUTCHours', l))}:${pad(utc('getUTCMinutes', l))}:${pad(utc('getUTCSeconds', l))} GMT${sign}${pad(Math.floor(a / 60))}${pad(a % 60)} (${zoneName(t)})`;
  };

  const GETTERS: Record<string, string> = {
    getFullYear: 'getUTCFullYear',
    getMonth: 'getUTCMonth',
    getDate: 'getUTCDate',
    getDay: 'getUTCDay',
    getHours: 'getUTCHours',
    getMinutes: 'getUTCMinutes',
    getSeconds: 'getUTCSeconds',
    getMilliseconds: 'getUTCMilliseconds',
  };
  const SETTERS: Record<string, string> = {
    setFullYear: 'setUTCFullYear',
    setMonth: 'setUTCMonth',
    setDate: 'setUTCDate',
    setHours: 'setUTCHours',
    setMinutes: 'setUTCMinutes',
    setSeconds: 'setUTCSeconds',
    setMilliseconds: 'setUTCMilliseconds',
  };
  /** Date's own methods in place of the browser's: each checks its receiver through the browser's getTime(). */
  const dateMethods: Record<string, (this: Date, ...args: unknown[]) => unknown> = {
    getTimezoneOffset() {
      const t = time(this);
      return Number.isNaN(t) ? NaN : -Math.round(offset(t) / 60000);
    },
    getYear() {
      const t = time(this);
      return Number.isNaN(t) ? NaN : utc('getUTCFullYear', local(t)) - 1900;
    },
    setYear(...args) {
      const t = time(this);
      const y = Number(args[0]);
      if (Number.isNaN(y)) return native('setTime').call(this, NaN);
      const full = Number.isInteger(y) && y >= 0 && y <= 99 ? 1900 + y : y;
      const wall = new NativeDate(Number.isNaN(t) ? 0 : local(t));
      native('setUTCFullYear').call(wall, full);
      return native('setTime').call(this, clip(fromLocal(time(wall))));
    },
    toString() {
      const t = time(this);
      if (Number.isNaN(t)) return 'Invalid Date';
      const l = local(t);
      return `${dateText(l)} ${timeText(t, l)}`;
    },
    toDateString() {
      const t = time(this);
      return Number.isNaN(t) ? 'Invalid Date' : dateText(local(t));
    },
    toTimeString() {
      const t = time(this);
      return Number.isNaN(t) ? 'Invalid Date' : timeText(t, local(t));
    },
  };
  for (const [key, getter] of Object.entries(GETTERS))
    dateMethods[key] = function (this: Date) {
      const t = time(this);
      return Number.isNaN(t) ? NaN : utc(getter, local(t));
    };
  for (const [key, setter] of Object.entries(SETTERS))
    dateMethods[key] = function (this: Date, ...args: unknown[]) {
      const t = time(this);
      // setFullYear() of an invalid date starts from +0, the others stay invalid (ECMA-262 21.4.4).
      if (Number.isNaN(t) && key !== 'setFullYear') {
        for (const a of args) Number(a);
        return NaN;
      }
      const wall = new NativeDate(Number.isNaN(t) ? 0 : local(t));
      native(setter).apply(wall, args);
      return native('setTime').call(this, clip(fromLocal(time(wall))));
    };
  for (const [key, fn] of Object.entries(dateMethods)) {
    const original = natives[key];
    if (!original) continue;
    const named = {
      [key](this: Date, ...args: unknown[]) {
        return timeZone === undefined && locale === undefined ? original.apply(this, args) : fn.apply(this, args);
      },
    }[key] as Fn;
    Object.defineProperty(named, 'length', { value: original.length });
    replace(proto, key, named);
  }

  const parse = (text: string): number => {
    const t = NativeDate.parse(text);
    if (Number.isNaN(t) || ABSOLUTE.test(text)) return t;
    // The browser read the fields as its own local time: they are the zone's.
    return clip(fromLocal(t - (native('getTimezoneOffset').call(new NativeDate(t)) as number) * 60000));
  };
  const DateProxy: DateConstructor = new Proxy(NativeDate, {
    construct(target, args: unknown[], newTarget): object {
      const nt: Function = newTarget === DateProxy ? target : newTarget;
      if (timeZone === undefined && locale === undefined) return Reflect.construct(target, args, nt);
      if (args.length >= 2) {
        const fields = args.slice(0, 7).map(Number);
        const wall = NativeDate.UTC(fields[0] ?? NaN, fields[1] ?? NaN, ...fields.slice(2));
        return Reflect.construct(target, [clip(fromLocal(wall))], nt);
      }
      if (args.length === 1) {
        const v = args[0];
        if (typeof v === 'string') return Reflect.construct(target, [parse(v)], nt);
      }
      return Reflect.construct(target, args, nt);
    },
    apply(target, self, args) {
      if (timeZone === undefined && locale === undefined) return Reflect.apply(target, self, args);
      return (proto.toString as Fn).call(new NativeDate());
    },
    get(target, key, receiver) {
      if (key === 'parse' && (timeZone !== undefined || locale !== undefined)) return parseMethod;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const parseMethod = {
    parse(text: unknown) {
      return parse(String(text));
    },
  }.parse;
  replace(w, 'Date', DateProxy);
  replace(proto, 'constructor', DateProxy);
  saved.set(w, undo);
}

function apply(w: PageWindow) {
  const on = timeZone !== undefined || locale !== undefined;
  const undo = saved.get(w);
  if (on && !undo) wrap(w);
  else if (!on && undo) {
    for (const [target, key, d] of undo.reverse()) Object.defineProperty(target, key, d);
    saved.delete(w);
  }
}

/** Sets (or with '' clears) the time zone. An unknown one is ignored, as in Chrome. */
export function setTimeZone(session: object, id: string): void {
  if (id) {
    // Chrome takes an IANA id as written (not an offset, nor in other letter case): Intl takes more.
    if (/^[+-]/.test(id)) return;
    let resolved: string;
    try {
      resolved = new Intl.DateTimeFormat('en-US', { timeZone: id }).resolvedOptions().timeZone;
    } catch {
      return;
    }
    if (resolved !== id && resolved.toLowerCase() === id.toLowerCase()) return;
    timeZone = id;
    owners.timeZone = session;
  } else {
    timeZone = undefined;
    owners.timeZone = undefined;
  }
  onWindows('timeLocale', apply);
}

/** Sets (or with none, clears) the locale. */
export function setLocale(session: object, tag: string | undefined): void {
  if (tag) {
    try {
      Intl.getCanonicalLocales(tag);
    } catch {
      throw new CdpError('Invalid locale name');
    }
    locale = tag;
    owners.locale = session;
  } else {
    locale = undefined;
    owners.locale = undefined;
  }
  onWindows('timeLocale', apply);
}

/** The session ends: what it set goes. */
export function endTimeLocale(session: object): void {
  if (owners.timeZone === session) setTimeZone(session, '');
  if (owners.locale === session) setLocale(session, undefined);
}
