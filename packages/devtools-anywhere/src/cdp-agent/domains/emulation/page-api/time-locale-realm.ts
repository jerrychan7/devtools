// The wrapping that gives a realm's scripts a time zone and a locale by default
// (Emulation.setTimezoneOverride, Emulation.setLocaleOverride): a window's (time-locale.ts) or a
// dedicated worker's, which Chrome gives both overrides too. It imports nothing, so that the worker's
// agent can take it as it is.

/** probe/natives.ts's hide(), as the probe shares it (Probe.mask). */
export type Mask = <F extends Function>(w: Window & typeof globalThis, target: F, handler: ProxyHandler<F>) => F;

/** The overrides in effect: none set, the browser's. */
export interface TimeLocale {
  timeZone?: string | undefined;
  locale?: string | undefined;
}

/**
 * Whether Chrome takes `id` as a time zone (measured on 159): an IANA id as written, not an offset nor
 * in other letter case, which Intl takes too. Chrome ignores the others, the zone before staying.
 */
export function knownTimeZone(id: string): boolean {
  if (/^[+-]/.test(id)) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: id }).resolvedOptions().timeZone;
    return resolved === id || resolved.toLowerCase() !== id.toLowerCase();
  } catch {
    return false;
  }
}

/** Whether `tag` is a locale Chrome takes; it refuses the others ("Invalid locale name"). */
export function knownLocale(tag: string): boolean {
  try {
    Intl.getCanonicalLocales(tag);
    return true;
  } catch {
    return false;
  }
}
type Fn = (this: unknown, ...args: unknown[]) => unknown;
type IntlCtor = new (...args: unknown[]) => unknown;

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
function fill(state: TimeLocale, args: unknown[], at: number, zone: boolean): unknown[] {
  const out = args.slice();
  while (out.length < at + 2) out.push(undefined);
  if (state.locale !== undefined && out[at] === undefined) out[at] = state.locale;
  if (zone && state.timeZone !== undefined) {
    const options = out[at + 1];
    if (options === undefined || options === null || typeof options === 'object') {
      const o = (options ?? {}) as { timeZone?: unknown };
      if (o.timeZone === undefined) out[at + 1] = { ...o, timeZone: state.timeZone };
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

/**
 * Wraps the realm `w` (a window, or a worker's global scope): its Intl constructors, Date and the
 * prototype methods that use a default locale or zone, which then read `state` each time they are
 * called; with neither set, they do as the browser's. Returns the function putting the browser's back.
 */
export function wrapTimeLocale(
  realm: typeof globalThis,
  state: TimeLocale,
  // Without the probe's (a worker), a plain proxy: its text is its own.
  mask: Mask = (_w, target, handler) => new Proxy(target, handler)
): () => void {
  // A window or a worker's global scope: the mask only uses the globals both have.
  const w = realm as Window & typeof globalThis;
  const undo: [object, PropertyKey, PropertyDescriptor][] = [];
  const replace = (target: object, key: PropertyKey, value: unknown) => {
    const d = Object.getOwnPropertyDescriptor(target, key);
    if (!d) return;
    undo.push([target, key, d]);
    Object.defineProperty(target, key, { ...d, value });
  };
  /** The browser's `original` called with its arguments changed by `change`: a masked proxy of it. */
  const method = (target: object, key: string, change: (args: unknown[]) => unknown[]) => {
    const original = Reflect.get(target, key) as Fn | undefined;
    if (typeof original !== 'function') return;
    replace(target, key, mask(w, original, { apply: (f, self, args) => Reflect.apply(f, self, change(args)) }));
  };

  const NativeDTF = w.Intl.DateTimeFormat;
  /** The objects made with the overridden locale as their default, with it: Chrome's resolve to it as it is. */
  const byDefault = new WeakMap<object, string>();
  const make = (made: unknown, args: unknown[]) => {
    if (state.locale !== undefined && args[0] === undefined && typeof made === 'object' && made)
      byDefault.set(made, state.locale);
    return made;
  };
  for (const [name, zone] of Object.entries(INTL)) {
    const ctor = Reflect.get(w.Intl, name) as IntlCtor | undefined;
    if (typeof ctor !== 'function') continue;
    const proxy: IntlCtor = mask(w, ctor, {
      construct: (target, args, newTarget) =>
        make(
          Reflect.construct(target, fill(state, args, 0, zone), newTarget === proxy ? target : newTarget),
          args
        ) as object,
      apply: (target, self, args) => make(Reflect.apply(target, self, fill(state, args, 0, zone)), args),
    });
    replace(w.Intl, name, proxy);
    // Its objects' constructor is the one the page sees, as in Chrome.
    replace(ctor.prototype as object, 'constructor', proxy);
    const resolved = Reflect.get(ctor.prototype as object, 'resolvedOptions') as Fn | undefined;
    if (typeof resolved === 'function')
      replace(
        ctor.prototype as object,
        'resolvedOptions',
        mask(w, resolved, {
          apply(f, self: object, args) {
            const options = Reflect.apply(f, self, args) as { locale?: string };
            const tag = byDefault.get(self);
            if (tag !== undefined) options.locale = tag;
            return options;
          },
        })
      );
  }

  for (const key of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])
    method(w.Date.prototype, key, args => fill(state, args, 0, true));
  method(w.Number.prototype, 'toLocaleString', args => fill(state, args, 0, false));
  if (w.BigInt) method(w.BigInt.prototype, 'toLocaleString', args => fill(state, args, 0, false));
  method(w.String.prototype, 'localeCompare', args => fill(state, args, 1, false));
  for (const key of ['toLocaleLowerCase', 'toLocaleUpperCase'])
    method(w.String.prototype, key, args =>
      state.locale !== undefined && args[0] === undefined ? [state.locale] : args
    );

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
  const zone = () => state.timeZone ?? realZone;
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
  /**
   * The time whose local fields are the UTC fields of `wall`, as ECMA-262's UTC(t) disambiguates (21.4.1.26):
   * in a repeated hour (the clocks turned back), the earlier; in a skipped one (turned forward), the
   * offset before the transition, which moves it forward.
   */
  const fromLocal = (wall: number) => {
    if (!Number.isFinite(wall)) return NaN;
    const DAY = 864e5;
    const before = offset(wall - DAY);
    const after = offset(wall + DAY);
    const fits = [wall - before, wall - after].filter(t => local(t) === wall);
    if (fits.length) return Math.min(...fits);
    // A transition less than a day away on each side is not the only one: the offset at the guess decides.
    const guess = wall - offset(wall);
    return local(guess) === wall ? guess : wall - before;
  };
  const clip = (t: number) => (Math.abs(t) > 8.64e15 || Number.isNaN(t) ? NaN : Math.trunc(t) + 0);
  const zoneName = (t: number) =>
    new NativeDTF(state.locale, { timeZone: zone(), timeZoneName: 'long' })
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
    replace(
      proto,
      key,
      mask(w, original, {
        apply: (f, self: Date, args) =>
          state.timeZone === undefined && state.locale === undefined
            ? Reflect.apply(f, self, args)
            : fn.apply(self, args),
      })
    );
  }

  const nativeParse = NativeDate.parse;
  const parse = (text: string): number => {
    const t = nativeParse(text);
    if (Number.isNaN(t) || ABSOLUTE.test(text)) return t;
    // The browser read the fields as its own local time: they are the zone's.
    return clip(fromLocal(t - (native('getTimezoneOffset').call(new NativeDate(t)) as number) * 60000));
  };
  const DateProxy: DateConstructor = mask(w, NativeDate, {
    construct(target, args: unknown[], newTarget): object {
      const nt: Function = newTarget === DateProxy ? target : newTarget;
      if (state.timeZone === undefined && state.locale === undefined) return Reflect.construct(target, args, nt);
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
      if (state.timeZone === undefined && state.locale === undefined) return Reflect.apply(target, self, args);
      return (proto.toString as Fn).call(new NativeDate());
    },
  });
  // An own property of Date, as the browser's: the proxy gives the target's.
  replace(
    NativeDate,
    'parse',
    mask(w, NativeDate.parse, {
      apply: (f, self, args) =>
        state.timeZone === undefined && state.locale === undefined
          ? Reflect.apply(f, self, args)
          : parse(String(args[0])),
    })
  );
  wrapTemporal(w, state, mask, replace, method);
  replace(w, 'Date', DateProxy);
  replace(proto, 'constructor', DateProxy);
  return () => {
    for (const [target, key, d] of undo.reverse()) Object.defineProperty(target, key, d);
  };
}

/**
 * Temporal, as Chrome 159 has it with the overrides (measured): Temporal.Now's time zone is the overridden
 * one (timeZoneId(), and the default of zonedDateTimeISO(), plainDateTimeISO(), plainDateISO() and
 * plainTimeISO()), and toLocaleString() of each type takes the locale by default, and of an Instant the
 * time zone too (the plain types have none to show, a ZonedDateTime its own).
 */
function wrapTemporal(
  w: Window & typeof globalThis,
  state: TimeLocale,
  mask: Mask,
  replace: (target: object, key: PropertyKey, value: unknown) => void,
  method: (target: object, key: string, change: (args: unknown[]) => unknown[]) => void
) {
  const temporal = Reflect.get(w, 'Temporal') as Record<string, { prototype?: object } | undefined> | undefined;
  if (!temporal) return;
  const now = temporal['Now'] as unknown as Record<string, Fn> | undefined;
  if (now) {
    const id = now['timeZoneId'];
    if (typeof id === 'function')
      replace(
        now,
        'timeZoneId',
        mask(w, id, { apply: (f, self, args) => state.timeZone ?? Reflect.apply(f, self, args) })
      );
    for (const key of ['zonedDateTimeISO', 'plainDateTimeISO', 'plainDateISO', 'plainTimeISO'])
      method(now, key, args =>
        args[0] === undefined && state.timeZone !== undefined ? [state.timeZone, ...args.slice(1)] : args
      );
  }
  // Temporal's properties are not enumerable.
  for (const name of Object.getOwnPropertyNames(temporal)) {
    const proto = temporal[name]?.prototype;
    if (!proto || typeof Reflect.get(proto, 'toLocaleString') !== 'function') continue;
    method(proto, 'toLocaleString', args => fill(state, args, 0, name === 'Instant'));
  }
}
