// What the page's scripts see under Emulation's overrides of geolocation, time zone, locale, cookies,
// idle state and touch, and the default background in screenshots: Chrome and we act on the same page,
// each in turn sets, measures and clears. The commands the page cannot do fail with why.
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, setUpAndTearDown } from '../../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../../test-support/conformance.ts';

let env: Env | undefined;
let t: TestPage;

setUpAndTearDown(
  async () => {
    env = await launch();
    await env.browser
      .defaultBrowserContext()
      .overridePermissions(new URL(env.baseUrl).origin, ['geolocation', 'idle-detection']);
  },
  () => env?.close()
);

// Each test on a page of its own: no global, watch, detector or session of one is left to the next.
beforeEach(async () => {
  assert.ok(env);
  t = await openPage(env, []);
});
afterEach(() => t.page.close());

/** Waits until `condition`, evaluated in the page, holds. */
const until = (condition: string) => t.page.waitForFunction(condition, { timeout: 5000 });

/** What each side gives for `read` under `set`, cleared with `clear` after; they must be the same. */
async function both<T>(
  set: (side: Side) => Promise<unknown>,
  clear: (side: Side) => Promise<unknown>,
  read: () => Promise<T>
) {
  const results: T[] = [];
  for (const side of [t.chrome, t.ours]) {
    await set(side);
    try {
      results.push(await read());
    } finally {
      await clear(side);
    }
  }
  const [chrome, ours] = results;
  assert.deepEqual(ours, chrome);
  return chrome as T;
}

/** The reply of each side to a command: the result, or the error's message. */
async function replies(method: string, params: object) {
  const out: unknown[] = [];
  for (const side of [t.chrome, t.ours])
    out.push(
      await (side.send as (m: string, p: object) => Promise<unknown>)(method, params).then(
        r => r,
        (e: Error) => e.message.replace(/^Protocol error \([^)]*\): /, '')
      )
    );
  return out;
}

const evaluate = <T>(source: string) => t.page.evaluate(source) as Promise<T>;

describe('setGeolocationOverride', () => {
  const position = (options = '{}') =>
    evaluate(`new Promise(r => navigator.geolocation.getCurrentPosition(
      p => r({ json: JSON.stringify(p.coords), keys: Object.keys(p).concat(Object.keys(p.coords)), recent: Math.abs(p.timestamp - Date.now()) < 5000,
        tag: Object.prototype.toString.call(p), position: p instanceof GeolocationPosition, coords: p.coords instanceof GeolocationCoordinates,
        latitude: p.coords.latitude, altitude: p.coords.altitude }),
      e => r({ code: e.code, message: e.message, keys: Object.keys(e), error: e instanceof GeolocationPositionError }), ${options}))`);
  const clear = (side: Side) => side.send('Emulation.clearGeolocationOverride');
  const set = (params: object) => (side: Side) => side.send('Emulation.setGeolocationOverride', params);

  test('a position, with the optional fields or without', async () => {
    const some = await both(set({ latitude: 1.5, longitude: 2.5, accuracy: 7 }), clear, () => position());
    assert.equal((some as { latitude: number }).latitude, 1.5);
    await both(
      set({ latitude: 1, longitude: 2, accuracy: 3, altitude: 4, altitudeAccuracy: 5, heading: 6, speed: 7 }),
      clear,
      () => position()
    );
  });

  test('unavailable without latitude, longitude or accuracy; a timeout of 0 times out', async () => {
    for (const params of [{}, { latitude: 1 }, { latitude: 1, longitude: 2 }])
      assert.equal(((await both(set(params), clear, () => position())) as { code: number }).code, 2);
    await both(set({ latitude: 1, longitude: 2, accuracy: 3 }), clear, () => position('{ timeout: 0 }'));
  });

  test('out of range values are refused', async () => {
    for (const params of [
      { latitude: 90.0001, longitude: 0, accuracy: 1 },
      { latitude: 0, longitude: -180.5, accuracy: 1 },
      { latitude: 0, longitude: 0, accuracy: -1 },
      { latitude: -90, longitude: 180, accuracy: 0, heading: 400, speed: -1 },
    ]) {
      const [chrome, ours] = await replies('Emulation.setGeolocationOverride', params);
      assert.deepEqual(ours, chrome, JSON.stringify(params));
    }
    await t.chrome.send('Emulation.clearGeolocationOverride');
    await t.ours.send('Emulation.clearGeolocationOverride');
  });

  test('a watch gets each new position', async () => {
    await both(
      async side => {
        await side.send('Emulation.setGeolocationOverride', { latitude: 9, longitude: 9, accuracy: 1 });
        await evaluate(
          `(window.__seen = [], window.__watch = navigator.geolocation.watchPosition(p => __seen.push(p.coords.latitude)))`
        );
        await until(`__seen.includes(9)`);
        await side.send('Emulation.setGeolocationOverride', { latitude: 10, longitude: 9, accuracy: 1 });
      },
      async side => {
        await evaluate(`navigator.geolocation.clearWatch(__watch)`);
        await clear(side);
      },
      async () => {
        await until(`__seen.at(-1) === 10`);
        // The first and the last: Chrome may report the position unavailable in between.
        return evaluate(`[__seen[0], __seen.at(-1)]`);
      }
    );
  });
});

describe('setTimezoneOverride and setLocaleOverride', () => {
  const read = () =>
    evaluate<{
      zone: string;
      locale: string;
    }>(`(() => { const d = new Date(Date.UTC(2020, 6, 1, 12, 0, 0)); const w = new Date(Date.UTC(2020, 0, 15, 23, 30)); return {
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale,
      number: new Intl.NumberFormat().resolvedOptions().locale, collator: Intl.Collator().resolvedOptions().locale,
      offset: [d.getTimezoneOffset(), w.getTimezoneOffset()], fields: [w.getFullYear(), w.getMonth(), w.getDate(), w.getDay(), w.getHours(), w.getMinutes()],
      string: [d.toString(), d.toDateString(), d.toTimeString(), String(w)], local: [d.toLocaleString(), d.toLocaleDateString(), d.toLocaleTimeString()],
      numbers: [(1234567.891).toLocaleString(), 12n.toLocaleString(), [1.5, d].toLocaleString()],
      made: [new Date(2020, 0, 1).getTime(), new Date(2020, 6, 1, 12, 30).getTime(), Date.parse('2020-03-01T10:00'), Date.parse('2020-03-01'),
        Date.parse('2020-03-01T10:00Z'), new Date('Mar 1 2020 10:00').getTime(), new Date('Mar 1 2020 10:00 GMT+0100').getTime()],
      set: [new Date(0).setHours(5), new Date(0).setFullYear(2001, 1, 2), new Date(NaN).setFullYear(2001), new Date(NaN).setHours(1)],
      called: typeof Date(), instance: new Date() instanceof Date, ctor: new Date().constructor === Date,
      text: ['I'.toLocaleLowerCase(), 'i'.toLocaleUpperCase(), 'a'.localeCompare('B'), 'ä'.localeCompare('z')],
      language: navigator.language, relative: new Intl.RelativeTimeFormat().format(1, 'day'),
      explicit: [new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).resolvedOptions().timeZone, (1234.5).toLocaleString('en-US')],
    }; })()`);
  const zone = (id: string) => (side: Side) => side.send('Emulation.setTimezoneOverride', { timezoneId: id });
  const locale = (tag?: string) => (side: Side) => side.send('Emulation.setLocaleOverride', tag ? { locale: tag } : {});

  test('a time zone, and an unknown one keeps it', async () => {
    for (const id of ['Asia/Tokyo', 'America/New_York', 'Etc/GMT-3'])
      assert.equal((await both(zone(id), zone(''), read)).zone, id);
    // Chrome's ICU names it by its older id, Asia/Calcutta: the same as Intl's.
    await both(zone('Asia/Kolkata'), zone(''), read);
    await both(
      async side => {
        await zone('Asia/Tokyo')(side);
        for (const id of ['Not/AZone', '+05:30', 'asia/tokyo']) await zone(id)(side);
      },
      zone(''),
      read
    );
  });

  test('a locale, and an unknown one is refused', async () => {
    for (const tag of ['de-DE', 'ja', 'tr', 'ar-EG'])
      assert.equal((await both(locale(tag), locale(), read)).locale, tag);
    const [chrome, ours] = await replies('Emulation.setLocaleOverride', { locale: 'xx_bad!!' });
    assert.deepEqual(ours, chrome);
  });

  test('both at once, and cleared', async () => {
    await both(
      async side => {
        await zone('Europe/Berlin')(side);
        await locale('de-DE')(side);
      },
      async side => {
        await zone('')(side);
        await locale()(side);
      },
      read
    );
    // Cleared: what the page had.
    const before = await read();
    await zone('Asia/Tokyo')(t.ours);
    await zone('')(t.ours);
    assert.deepEqual(await read(), before);
  });
});

describe('the time zone and locale as Chrome gives them, in detail', () => {
  const zone = (id: string) => (side: Side) => side.send('Emulation.setTimezoneOverride', { timezoneId: id });
  const ny = async (side: Side) => {
    await zone('America/New_York')(side);
    await side.send('Emulation.setLocaleOverride', { locale: 'de-DE' });
  };
  const clear = async (side: Side) => {
    await zone('')(side);
    await side.send('Emulation.setLocaleOverride', {});
  };

  test('local times the clocks skip or repeat (spring forward, fall back)', async () => {
    const times = await both(ny, clear, () =>
      evaluate<
        number[]
      >(`[new Date(2021, 2, 14, 2, 30).getTime(), Date.parse('2021-03-14T02:30'), new Date(2021, 10, 7, 1, 30).getTime(),
        new Date(2021, 2, 14, 2, 30).getHours(), new Date(2021, 2, 14).setHours(2, 30), new Date(2021, 10, 7).setHours(1, 30)]`)
    );
    assert.equal(times[0], 1615707000000);
  });

  test('the wrapped functions look like the browser’s', async () => {
    const seen = await both(ny, clear, () =>
      evaluate<unknown[]>(`[Function.prototype.toString.call(Date), Function.prototype.toString.call(Date.parse),
        Function.prototype.toString.call(Date.prototype.getHours), Function.prototype.toString.call(Date.prototype.toLocaleString),
        Function.prototype.toString.call(Intl.DateTimeFormat), Function.prototype.toString.call(Intl.DateTimeFormat.prototype.resolvedOptions),
        Function.prototype.toString.call(Number.prototype.toLocaleString), String(Temporal.Now.timeZoneId),
        Object.getOwnPropertyDescriptor(Date, 'parse').value === Date.parse,
        new Intl.DateTimeFormat().constructor === Intl.DateTimeFormat, Intl.DateTimeFormat.prototype.constructor === Intl.DateTimeFormat,
        new Intl.Collator().constructor === Intl.Collator, new Date().constructor === Date,
        Date.name, Date.length, Date.parse.name, Date.parse.length, Date.prototype.getHours.name, Date.prototype.getHours.length,
        Date.prototype.toLocaleString.length, Intl.DateTimeFormat.length, Intl.DateTimeFormat.name]`)
    );
    assert.equal(seen[0], 'function Date() { [native code] }');
  });

  test('Temporal', async () => {
    const seen = await both(ny, clear, () =>
      evaluate<
        Record<string, unknown>
      >(`(() => { const r = f => { try { return f(); } catch (e) { return 'E ' + e.name; } };
        const i = Temporal.Instant.fromEpochMilliseconds(0);
        return { zone: Temporal.Now.timeZoneId(), zdt: Temporal.Now.zonedDateTimeISO().timeZoneId,
          hour: Temporal.Now.plainDateTimeISO().hour === new Date().getHours(), date: Temporal.Now.plainDateISO().day === new Date().getDate(),
          time: Temporal.Now.plainTimeISO().hour === new Date().getHours(), explicit: Temporal.Now.zonedDateTimeISO('UTC').timeZoneId,
          instant: r(() => i.toLocaleString()), instantName: r(() => i.toLocaleString(undefined, { timeZoneName: 'short' })),
          plainDate: r(() => Temporal.PlainDate.from('2020-07-01').toLocaleString()),
          plainDateTime: r(() => Temporal.PlainDateTime.from('2020-07-01T12:00').toLocaleString()),
          plainTime: r(() => Temporal.PlainTime.from('12:00').toLocaleString()),
          zoned: r(() => Temporal.ZonedDateTime.from('2020-07-01T12:00[Europe/Paris]').toLocaleString()),
          zonedOption: r(() => Temporal.ZonedDateTime.from('2020-07-01T12:00[Europe/Paris]').toLocaleString(undefined, { timeZone: 'UTC' })),
          duration: r(() => Temporal.Duration.from({ hours: 1 }).toLocaleString()),
          yearMonth: r(() => Temporal.PlainYearMonth.from('2020-07').toLocaleString()) }; })()`)
    );
    assert.equal(seen['zone'], 'America/New_York');
  });
});

test('setDocumentCookieDisabled leaves cookieStore as it is', async () => {
  await evaluate(`document.cookie = 'store=1'`);
  await both(
    side => side.send('Emulation.setDocumentCookieDisabled', { disabled: true }),
    side => side.send('Emulation.setDocumentCookieDisabled', { disabled: false }),
    () =>
      evaluate(`(async () => { await cookieStore.set('fromstore', '1'); const all = (await cookieStore.getAll()).map(c => c.name).sort();
        await cookieStore.delete('fromstore'); return [all.includes('store'), all.includes('fromstore'), document.cookie]; })()`)
  );
  await evaluate(`document.cookie = 'store=; max-age=0'`);
});

test('the default background is nothing the page’s DOM shows', async () => {
  const shape = () =>
    evaluate(`({ children: document.documentElement.children.length, last: document.documentElement.lastElementChild.tagName,
      all: document.querySelectorAll('*').length, top: document.querySelectorAll('html > *').length,
      bodyKids: document.querySelectorAll('body > *').length, lastChild: document.querySelector('html > :last-child').tagName,
      adopted: document.adoptedStyleSheets.length, sheets: document.styleSheets.length })`);
  await evaluate(
    `window.__records = []; new MutationObserver(r => __records.push(...r.map(m => m.type))).observe(document, { subtree: true, childList: true, attributes: true })`
  );
  const before = await shape();
  await both(
    side => side.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 1, g: 2, b: 3, a: 1 } }),
    side => side.send('Emulation.setDefaultBackgroundColorOverride', {}),
    async () => {
      await evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      return [await shape(), await evaluate(`__records.splice(0)`)];
    }
  );
  assert.deepEqual(await shape(), before);
});

test('setDocumentCookieDisabled', async () => {
  await evaluate(`document.cookie = 'kept=1'`);
  const read = () =>
    evaluate<{
      frame: unknown;
    }>(`(() => { const before = document.cookie; document.cookie = 'set' + Math.random().toString(36).slice(2) + '=1';
      const f = document.createElement('iframe'); document.body.append(f); const frame = [f.contentDocument.cookie, f.contentWindow.navigator.cookieEnabled]; f.remove();
      return { before, after: document.cookie, enabled: navigator.cookieEnabled, frame, keys: Object.keys(document) }; })()`);
  const disabled = await both(
    side => side.send('Emulation.setDocumentCookieDisabled', { disabled: true }),
    side => side.send('Emulation.setDocumentCookieDisabled', { disabled: false }),
    read
  );
  assert.deepEqual(disabled.frame, ['', false]);
  assert.equal(await evaluate(`document.cookie`), 'kept=1');
});

test('setIdleOverride', async () => {
  const start = `(async () => { const d = new IdleDetector(); const out = window.__idle = []; d.onchange = () => out.push([d.userState, d.screenState]);
    await d.start({ threshold: 60000 }); out.push(['started', d.userState, d.screenState]); window.__detector = d; })()`;
  await both(
    async side => {
      await side.send('Emulation.setIdleOverride', { isUserActive: false, isScreenUnlocked: true });
      await evaluate(start);
      await side.send('Emulation.setIdleOverride', { isUserActive: true, isScreenUnlocked: false });
      await until(`__idle.some(([user, screen]) => user === 'active' && screen === 'locked')`);
    },
    side => side.send('Emulation.clearIdleOverride'),
    () => evaluate(`__idle.slice(-2)`)
  );
});

test('setIdleOverride changes a detector started before it', async () => {
  await both(
    async side => {
      await evaluate(`(async () => { const d = new IdleDetector(); const out = window.__early = []; d.onchange = () => out.push([d.userState, d.screenState]);
        await d.start({ threshold: 60000 }); window.__earlyDetector = d; })()`);
      await side.send('Emulation.setIdleOverride', { isUserActive: false, isScreenUnlocked: false });
      await until(`__early.some(([user, screen]) => user === 'idle' && screen === 'locked')`);
    },
    side => side.send('Emulation.clearIdleOverride'),
    () => evaluate(`[__early.at(-1), __earlyDetector.userState, __earlyDetector.screenState]`)
  );
});

test("two sessions: the time zone and locale are the first one's, the others are the latest's", async () => {
  assert.ok(env);
  // Each side's second session: Chrome's a CDP session of its own, ours one more agent session.
  const chromeB = await t.page.createCDPSession();
  await evaluate(`window.__second = window.DevtoolsAnywhere.createCdpSession()`);
  const second = (side: Side) =>
    side === t.chrome
      ? (method: string, params: object) => chromeB.send(method as never, params as never)
      : (method: string, params: object) =>
          t.page.evaluate(
            (m, p) =>
              (window as unknown as { __second: { call(m: string, p: object): Promise<unknown> } }).__second.call(m, p),
            method,
            params
          );
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: Error) => e.message.replace(/^Protocol error \([^)]*\): /, '')
    );
  const read = () =>
    evaluate(`new Promise(r => navigator.geolocation.getCurrentPosition(p => r(p.coords.latitude), () => r(null), { timeout: 500 })).then(geo => ({
      geo, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale,
      cookie: navigator.cookieEnabled, points: navigator.maxTouchPoints }))`);
  const run = async (side: Side) => {
    const a = (m: string, p: object) => (side.send as (m: string, p: object) => Promise<unknown>)(m, p);
    const b = second(side);
    const out: unknown[] = [];
    for (const [send, n] of [
      [a, 1],
      [b, 2],
    ] as const) {
      out.push(
        await outcome(send('Emulation.setTimezoneOverride', { timezoneId: n === 1 ? 'Asia/Tokyo' : 'Europe/Berlin' }))
      );
      out.push(await outcome(send('Emulation.setLocaleOverride', { locale: n === 1 ? 'ja' : 'de' })));
      await send('Emulation.setGeolocationOverride', { latitude: n, longitude: 1, accuracy: 1 });
      await send('Emulation.setDocumentCookieDisabled', { disabled: true });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: n + 1 });
    }
    out.push(await read());
    out.push(await outcome(b('Emulation.setTimezoneOverride', { timezoneId: '' })));
    out.push(await outcome(b('Emulation.setLocaleOverride', {})));
    out.push(await read());
    for (const [m, p] of [
      ['Emulation.clearGeolocationOverride', {}],
      ['Emulation.setTimezoneOverride', { timezoneId: '' }],
      ['Emulation.setLocaleOverride', {}],
      ['Emulation.setDocumentCookieDisabled', { disabled: false }],
      ['Emulation.setTouchEmulationEnabled', { enabled: false }],
    ] as const)
      await a(m, p);
    return out;
  };
  const chrome = await run(t.chrome);
  await chromeB.detach();
  const ours = await run(t.ours);
  assert.deepEqual(ours, chrome);
  assert.deepEqual(chrome.slice(0, 4), [
    'ok',
    'ok',
    'Timezone override is already in effect',
    'Another locale override is already in effect',
  ]);
});

test('setDefaultBackgroundColorOverride on screen: behind a page without a background, not one with', async () => {
  assert.ok(env);
  const s = await openPage(env, []);
  try {
    const color = { r: 0, g: 128, b: 255, a: 1 };
    /** The color Chrome paints at (5, 5), with the body's background `body`. */
    const paint = async (body: string) => {
      await s.page.evaluate(b => {
        document.body.innerHTML = '';
        document.body.style.cssText = 'margin:0;background:' + b;
      }, body);
      await s.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const shot = await s.chrome.send('Page.captureScreenshot', {
        clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 },
      });
      return s.page.evaluate(async d => {
        const img = new Image();
        img.src = 'data:image;base64,' + d;
        await img.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        const g = canvas.getContext('2d');
        if (!g) throw new Error('no 2d context');
        g.drawImage(img, 0, 0);
        return [...g.getImageData(5, 5, 1, 1).data].slice(0, 3);
      }, shot.data);
    };
    const results: unknown[] = [];
    for (const side of [s.chrome, s.ours]) {
      await side.send('Emulation.setDefaultBackgroundColorOverride', { color });
      results.push([
        await paint('none'),
        await paint('rgb(200, 0, 0)'),
        await s.page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor),
      ]);
      await side.send('Emulation.setDefaultBackgroundColorOverride', {});
      results.push(await paint('none'));
    }
    assert.deepEqual(results[2], results[0]);
    assert.deepEqual(results[3], results[1]);
    assert.deepEqual((results[0] as unknown[])[0], [0, 128, 255]);
  } finally {
    await s.page.close();
  }
});

test("setDefaultBackgroundColorOverride on screen leaves the root's pseudo-elements the page styles as they are", async () => {
  assert.ok(env);
  const s = await openPage(env, []);
  try {
    const color = { r: 0, g: 128, b: 255, a: 1 };
    const pixel = async () => {
      await s.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const shot = await s.chrome.send('Page.captureScreenshot', {
        clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 },
      });
      return s.page.evaluate(async d => {
        const img = new Image();
        img.src = 'data:image;base64,' + d;
        await img.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        const g = canvas.getContext('2d');
        if (!g) throw new Error('no 2d context');
        g.drawImage(img, 0, 0);
        return [...g.getImageData(5, 5, 1, 1).data].slice(0, 3);
      }, shot.data);
    };
    /** The page's own ::before (and with `after`, ::after) of the root: small, in the bottom right corner. */
    const style = (pseudos: string[]) =>
      s.page.evaluate(list => {
        document.getElementById('page-pseudo')?.remove();
        document.body.innerHTML = '';
        document.body.style.cssText = 'margin:0';
        const el = Object.assign(document.createElement('style'), {
          id: 'page-pseudo',
          textContent: list
            .map(
              p =>
                `html${p} { content: "${p}"; position: fixed; right: 0; bottom: 0; width: 4px; height: 4px; background: rgb(9, 9, 9) }`
            )
            .join('\n'),
        });
        document.head.append(el);
      }, pseudos);
    const read = () =>
      s.page.evaluate(() => [
        getComputedStyle(document.documentElement, '::before').content,
        getComputedStyle(document.documentElement, '::before').zIndex,
        getComputedStyle(document.documentElement, '::after').content,
        getComputedStyle(document.documentElement, '::after').zIndex,
        getComputedStyle(document.documentElement).backgroundColor,
      ]);
    const results: unknown[][] = [];
    for (const side of [s.chrome, s.ours]) {
      const out: unknown[] = [];
      await side.send('Emulation.setDefaultBackgroundColorOverride', { color });
      for (const pseudos of [['::before'], ['::after'], ['::before', '::after']]) {
        await style(pseudos);
        out.push([pseudos.join(), await pixel(), await read()]);
      }
      await side.send('Emulation.setDefaultBackgroundColorOverride', {});
      results.push(out);
    }
    const [chrome, ours] = results as [unknown[][], unknown[][]];
    // Each painted as Chrome does; the page's styles kept, as Chrome keeps them, while one is left free.
    for (let i = 0; i < 3; i++) assert.deepEqual(ours[i]?.[1], chrome[i]?.[1], String(chrome[i]?.[0]));
    // The pseudo-element the page styles, and the root's background, as in Chrome; the other one, free, is ours.
    const kept = (row: unknown[] | undefined, at: number) => {
      const seen = (row?.[2] ?? []) as unknown[];
      return [seen[at], seen[at + 1], seen[4]];
    };
    assert.deepEqual(kept(ours[0], 0), kept(chrome[0], 0));
    assert.deepEqual(kept(ours[1], 2), kept(chrome[1], 2));
    assert.deepEqual((chrome[0]?.[1] as unknown[]) ?? [], [0, 128, 255]);
  } finally {
    await s.page.close();
  }
});

test('setTouchEmulationEnabled', async () => {
  await evaluate(`(() => { const s = document.createElement('style'); s.textContent = '@media (pointer: coarse) { #touched { order: 1 } } @media (hover: hover) { #touched { z-index: 2 } }';
      document.head.append(s); const el = document.createElement('div'); el.id = 'touched'; document.body.append(el); })()`);
  const read = () =>
    evaluate<{ points: number }>(`(() => { const cs = getComputedStyle(document.getElementById('touched'));
      return { points: navigator.maxTouchPoints, order: cs.order, z: cs.zIndex,
        media: ['(pointer: coarse)', '(pointer: fine)', '(any-pointer: coarse)', '(hover: hover)', '(hover: none)', '(any-hover: hover)', '(pointer)', '(hover)'].map(q => matchMedia(q).matches) }; })()`);
  const off = (side: Side) => side.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  assert.equal(
    (await both(side => side.send('Emulation.setTouchEmulationEnabled', { enabled: true }), off, read)).points,
    1
  );
  await both(side => side.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }), off, read);
  const [chrome, ours] = await replies('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 0 });
  assert.deepEqual(ours, chrome);
  await off(t.chrome);
  await off(t.ours);
});

test('setDefaultBackgroundColorOverride: the color behind a page without a background, in screenshots', async () => {
  assert.ok(env);
  const s = await openPage(env, []);
  try {
    await s.page.evaluate(() => {
      document.body.innerHTML = '';
      document.body.style.cssText = 'margin:0';
    });
    const snapdom = env.baseUrl + '/packages/devtools-anywhere/dist/snapdom.js';
    const clip = { x: 0, y: 0, width: 20, height: 20, scale: 1 };
    const color = { r: 255, g: 0, b: 0, a: 1 };
    const ours = (await s.page.evaluate(
      async (url, c, p) => {
        const session = window.DevtoolsAnywhere.createCdpSession({ loadSnapdom: () => import(url) });
        await session.call('Emulation.setDefaultBackgroundColorOverride', { color: c });
        return session.call('Page.captureScreenshot', p);
      },
      snapdom,
      color,
      { clip }
    )) as { data: string };
    await s.chrome.send('Emulation.setDefaultBackgroundColorOverride', { color });
    const chrome = await s.chrome.send('Page.captureScreenshot', { clip });
    const center = (data: string) =>
      s.page.evaluate(async d => {
        const img = new Image();
        img.src = 'data:image;base64,' + d;
        await img.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        const g = canvas.getContext('2d');
        if (!g) throw new Error('no 2d context');
        g.drawImage(img, 0, 0);
        return [...g.getImageData(10, 10, 1, 1).data];
      }, data);
    const theirs = await center(chrome.data);
    assert.deepEqual(theirs.slice(0, 3), [255, 0, 0]);
    assert.deepEqual(await center(ours.data), theirs);
  } finally {
    await s.page.close();
  }
});

test('script execution and CPU throttling cannot be done in the page: turning them off succeeds', async () => {
  await assert.rejects(
    t.ours.send('Emulation.setScriptExecutionDisabled', { value: true }),
    /Not supported in the page: scripts/
  );
  await t.ours.send('Emulation.setScriptExecutionDisabled', { value: false });
  await assert.rejects(
    t.ours.send('Emulation.setCPUThrottlingRate', { rate: 4 }),
    /Not supported in the page: the CPU/
  );
  await t.ours.send('Emulation.setCPUThrottlingRate', { rate: 1 });
});
