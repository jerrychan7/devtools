// Emulation of media features as matchMedia reports them: which queries match, and matchMedia and the
// listeners' options as the page sees them. Chrome and we emulate, measure and clear in turn on the same page, as
// emulation.conformance.test.ts does. The change events are in match-media-changes.conformance.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, setUpAndTearDown } from '../../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../../test-support/conformance.ts';
import {
  DARK,
  LIGHT,
  NONE,
  PRINT,
  REDUCE,
  inTurn,
  matchesNow,
  openMediaPage,
  otherScheme,
  schemeEmulation,
  settle,
} from '../../../../../test-support/media-queries.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

/** A page of the test's own, with the probe loaded and the recorder installed. */
const open = () => openMediaPage(env);

/**
 * Emulations, the queries measured under each, and the matches Chrome gives them once emulated. Each is measured
 * first under `against`, an emulation of the same feature with another value: the page may already be what the case
 * emulates (a machine in dark mode has a dark page), and then the case would prove nothing.
 */
const CASES: {
  name: string;
  params: Protocol.Emulation.SetEmulatedMediaRequest;
  against: Protocol.Emulation.SetEmulatedMediaRequest;
  queries: string[];
  matches: boolean[];
}[] = [
  {
    name: 'prefers-color-scheme: dark',
    params: DARK,
    against: LIGHT,
    queries: ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)', '(min-width: 1px)'],
    matches: [true, false, true],
  },
  {
    name: 'prefers-color-scheme: light',
    params: LIGHT,
    against: DARK,
    queries: ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)', '(min-width: 1px)'],
    matches: [false, true, true],
  },
  {
    name: 'media: print',
    params: PRINT,
    against: { media: 'screen' },
    queries: ['print', 'not print', 'only screen and (min-width: 1px)', '(min-width: 1px)'],
    matches: [true, false, false, true],
  },
  {
    name: 'color-gamut: p3',
    params: { features: [{ name: 'color-gamut', value: 'p3' }] },
    against: { features: [{ name: 'color-gamut', value: 'srgb' }] },
    queries: ['(color-gamut: srgb)', '(color-gamut: p3)', '(color-gamut: rec2020)', '(min-width: 1px)'],
    matches: [true, true, false, true],
  },
  {
    name: 'prefers-reduced-motion: reduce',
    params: REDUCE,
    against: { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] },
    queries: [
      '(prefers-reduced-motion)',
      '(prefers-reduced-motion: reduce)',
      '(prefers-reduced-motion: no-preference)',
      '(min-width: 1px)',
    ],
    matches: [true, true, false, true],
  },
];

for (const c of CASES) {
  test(`matches under ${c.name}: right after the call, and after two frames`, async () => {
    const t = await open();
    try {
      const { chrome, ours } = await inTurn(t, async side => {
        const base = await matchesNow(t, c.queries);
        await side.send('Emulation.setEmulatedMedia', c.against);
        await settle(t);
        const before = await matchesNow(t, c.queries);
        await side.send('Emulation.setEmulatedMedia', c.params);
        const sync = await matchesNow(t, c.queries);
        await settle(t);
        const later = await matchesNow(t, c.queries);
        await side.send('Emulation.setEmulatedMedia', NONE);
        await settle(t);
        return { base, before, sync, later, cleared: await matchesNow(t, c.queries) };
      });
      // The emulation must change what `against` gave, on both sides: otherwise a no-op would pass.
      assert.notDeepEqual(chrome.before, c.matches, 'Chrome: the page under `against` already matches the case');
      assert.notDeepEqual(ours.before, c.matches, 'ours: the page under `against` already matches the case');
      assert.deepEqual(chrome.later, c.matches);
      assert.deepEqual(chrome.sync, c.matches);
      assert.deepEqual(chrome.cleared, chrome.base);
      assert.deepEqual(ours, chrome);
    } finally {
      await t.page.close();
    }
  });
}

/**
 * Queries whose words the rewrite reads as CSS does (escapes, case, spacing), and queries with a name or a value
 * the emulation does not know, which it leaves to the browser. Chrome's answers are the reference. Each is measured
 * first under `against`, as CASES are.
 */
const SPELLINGS: {
  name: string;
  params: Protocol.Emulation.SetEmulatedMediaRequest;
  against: Protocol.Emulation.SetEmulatedMediaRequest;
  queries: string[];
  matches: boolean[];
}[] = [
  {
    name: 'prefers-color-scheme: dark',
    params: DARK,
    against: LIGHT,
    queries: [
      '(prefers-color-scheme: d\\61rk)',
      '(prefers\\2d color-scheme: dark)',
      '(PREFERS-COLOR-SCHEME: DARK)',
      '(prefers-color-scheme:dark)',
      '(prefers-color-scheme: sepia)',
      '(prefers-color-scheme: dark), (foo: bar)',
      '(prefers-color-scheme: dark) and (foo: bar)',
      'not (prefers-color-scheme: sepia)',
      '(foo)',
      '(foo: bar)',
      '(prefers-reduced-data)',
      '(prefers-reduced-data: reduce)',
    ],
    matches: [true, true, true, true, false, true, false, false, false, false, false, false],
  },
  {
    name: 'media: print',
    params: PRINT,
    against: { media: 'screen' },
    queries: [
      'PRINT',
      'SCREEN',
      'only print',
      'not screen',
      'print and (min-width: 1px)',
      'screen and (min-width: 1px)',
      'print, screen',
      'print and (foo: bar)',
      'only screen and (prefers-color-scheme: dark)',
    ],
    matches: [true, false, true, true, true, false, true, false, false],
  },
  {
    name: 'prefers-reduced-motion: reduce',
    params: REDUCE,
    against: { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] },
    queries: [
      // `\65 ` is `e`: the space ends the escape, while `\65d` would be another code point.
      '(prefers-reduced-motion: r\\65 duce)',
      '(PREFERS-REDUCED-MOTION)',
      '(prefers-reduced-motion: sepia)',
      '(prefers-reduced-motion: no-preference)',
      'not (prefers-reduced-motion: sepia)',
    ],
    matches: [true, true, false, false, false],
  },
];

for (const c of SPELLINGS) {
  test(`matches under ${c.name}: spellings and unknown names or values read as Chrome reads them`, async () => {
    const t = await open();
    try {
      const { chrome, ours } = await inTurn(t, async side => {
        await side.send('Emulation.setEmulatedMedia', c.against);
        await settle(t);
        const before = await matchesNow(t, c.queries);
        await side.send('Emulation.setEmulatedMedia', c.params);
        const sync = await matchesNow(t, c.queries);
        await settle(t);
        const later = await matchesNow(t, c.queries);
        await side.send('Emulation.setEmulatedMedia', NONE);
        await settle(t);
        return { before, sync, later, cleared: await matchesNow(t, c.queries) };
      });
      // The emulation must change what `against` gave, on both sides: otherwise a no-op would pass.
      assert.notDeepEqual(chrome.before, c.matches, 'Chrome: the page under `against` already matches the case');
      assert.notDeepEqual(ours.before, c.matches, 'ours: the page under `against` already matches the case');
      assert.deepEqual(chrome.later, c.matches);
      assert.deepEqual(chrome.sync, c.matches);
      assert.deepEqual(ours, chrome);
    } finally {
      await t.page.close();
    }
  });
}

/** One step of `sessionsOf`: a call of one of the two sessions (0 or 1), or the end of one. */
type SessionStep = { call: 0 | 1; params: Protocol.Emulation.SetEmulatedMediaRequest } | { end: 0 | 1 };

/**
 * Plays `steps` with two sessions of `side` (Chrome's own CDP sessions, or two of ours), and reads `queries` after
 * each step. Both sessions end at the last step, so that nothing is left emulated.
 */
async function sessionsOf(t: TestPage, side: Side, steps: SessionStep[], queries: string[]): Promise<boolean[][]> {
  let call: (which: 0 | 1, params: Protocol.Emulation.SetEmulatedMediaRequest) => Promise<unknown>;
  let end: (which: 0 | 1) => Promise<unknown>;
  if (side === t.chrome) {
    const cdp = [await t.page.createCDPSession(), await t.page.createCDPSession()] as const;
    call = (which, params) => cdp[which].send('Emulation.setEmulatedMedia', params);
    end = which => cdp[which].detach();
  } else {
    await t.page.evaluate(() => {
      window.__sessions = [window.DevtoolsAnywhere.createCdpSession(), window.DevtoolsAnywhere.createCdpSession()];
    });
    call = (which, params) =>
      t.page.evaluate(
        (which, params) => window.__sessions?.[which]?.call('Emulation.setEmulatedMedia', params),
        which,
        params
      );
    end = which => t.page.evaluate(which => window.__sessions?.[which]?.reset(), which);
  }
  const reads: boolean[][] = [];
  const ended = new Set<0 | 1>();
  for (const step of steps) {
    if ('call' in step) await call(step.call, step.params);
    else {
      ended.add(step.end);
      await end(step.end);
    }
    await settle(t);
    reads.push(await matchesNow(t, queries));
  }
  for (const which of [0, 1] as const) if (!ended.has(which)) await end(which);
  return reads;
}

test('two sessions: matchMedia gives the features and the media type each session set, as Chrome does', async () => {
  const t = await open();
  try {
    // The scheme the page does not have: each feature changes its query, whatever the machine's default is.
    const emulated = await otherScheme(t);
    const queries = [`(prefers-color-scheme: ${emulated})`, 'print', 'screen'];
    const steps: SessionStep[] = [
      { call: 0, params: schemeEmulation(emulated) },
      // Sets the media type; the features of the other session stay.
      { call: 1, params: { media: 'print' } },
      // Ends: its feature goes, and so does the media type, whichever session set it.
      { end: 0 },
      { call: 1, params: schemeEmulation(emulated) },
      { end: 1 },
    ];
    const chrome = await sessionsOf(t, t.chrome, steps, queries);
    const ours = await sessionsOf(t, t.ours, steps, queries);
    assert.deepEqual(chrome, [
      [true, false, true],
      [true, true, false],
      [false, false, true],
      [true, false, true],
      [false, false, true],
    ]);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

/**
 * What a script sees of matchMedia and of MediaQueryList: the same in a page without the probe, where
 * matchMedia is native.
 */
function looks() {
  const threw = (call: () => unknown) => {
    try {
      call();
      return { name: 'none', message: '' };
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      return { name: error.name, message: error.message };
    }
  };
  const asFunction = matchMedia as unknown as (query?: unknown) => MediaQueryList;
  const asNothing = matchMedia as unknown as () => unknown;
  const getter = Object.getOwnPropertyDescriptor(MediaQueryList.prototype, 'matches')?.get;
  const own = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  return {
    source: matchMedia.toString(),
    sourceOfToString: Function.prototype.toString.toString(),
    name: matchMedia.name,
    length: matchMedia.length,
    ownNames: Object.getOwnPropertyNames(matchMedia),
    hasPrototype: 'prototype' in matchMedia,
    windowProperty: own && { writable: own.writable, enumerable: own.enumerable, configurable: own.configurable },
    getter: {
      source: getter?.toString(),
      name: getter?.name,
      length: getter?.length,
      withOtherThis: threw(() => getter?.call({})),
    },
    prototypeNames: Object.getOwnPropertyNames(MediaQueryList.prototype),
    withOtherThis: threw(() => asNothing.call({})),
    noArgument: threw(() => asNothing()),
    // Named as the native message names it: `matchMedia is not a constructor`, not the name of a local.
    // @ts-expect-error: a function that is not a constructor, as TypeScript sees it
    constructed: threw(() => new matchMedia('x')),
    undefinedQuery: asFunction(undefined).media,
    instance: matchMedia('a') instanceof MediaQueryList,
    newObjectEachCall: matchMedia('a') !== matchMedia('a'),
  };
}

/** Runs `fn` in a page without the probe, where matchMedia is native: the reference for ours. */
async function inPlainPage<T>(fn: () => T): Promise<Awaited<T>> {
  assert.ok(env);
  const page = await env.browser.newPage();
  try {
    return await page.evaluate(fn);
  } finally {
    await page.close();
  }
}

test('matchMedia looks as it does in a page without the probe', async () => {
  const t = await open();
  try {
    const ours = await t.page.evaluate(looks);
    assert.deepEqual(ours, await inPlainPage(looks));
    assert.equal(ours.source, 'function matchMedia() { [native code] }');
    assert.equal(ours.sourceOfToString, 'function toString() { [native code] }');
    assert.equal(ours.getter.source, 'function get matches() { [native code] }');
    assert.equal(ours.name, 'matchMedia');
    assert.equal(ours.length, 1);
  } finally {
    await t.page.close();
  }
});

test('matchMedia throws, and returns MediaQueryLists, as the native one does', async () => {
  const t = await open();
  try {
    const ours = await t.page.evaluate(looks);
    assert.deepEqual(ours.withOtherThis, { name: 'TypeError', message: 'Illegal invocation' });
    assert.deepEqual(ours.getter.withOtherThis, { name: 'TypeError', message: 'Illegal invocation' });
    assert.equal(ours.noArgument.name, 'TypeError');
    assert.match(ours.noArgument.message, /1 argument required/);
    assert.deepEqual(ours.constructed, { name: 'TypeError', message: 'matchMedia is not a constructor' });
    assert.equal(ours.undefinedQuery, 'undefined');
    assert.equal(ours.instance, true);
    assert.equal(ours.newObjectEachCall, true);
  } finally {
    await t.page.close();
  }
});

test('matches under prefers-color-scheme: light on a page that is dark: the light and the dark query, as Chrome gives them', async () => {
  const t = await open();
  try {
    const queries = ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)', '(min-width: 1px)'];
    // The page is dark, as on a dark machine: Chrome's own emulation makes it so, and ours emulates light over it. On a
    // light page the light query matches whether or not its rewrite is made, so only a dark page tells the two apart.
    await t.chrome.send('Emulation.setEmulatedMedia', DARK);
    await settle(t);
    assert.deepEqual(await matchesNow(t, queries), [true, false, true], 'the page is not dark');
    await t.ours.send('Emulation.setEmulatedMedia', LIGHT);
    await settle(t);
    const ours = await matchesNow(t, queries);
    await t.chrome.send('Emulation.setEmulatedMedia', LIGHT);
    await settle(t);
    const chrome = await matchesNow(t, queries);
    await t.ours.send('Emulation.setEmulatedMedia', NONE);
    await t.chrome.send('Emulation.setEmulatedMedia', NONE);
    await settle(t);
    assert.deepEqual(chrome, [false, true, true]);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a change listener gets its options read once, member by member, as the browser reads them', async () => {
  // Run on a page without the probe for the reference, as the browser's own listeners are read there: the probe's
  // hooks read the options too, and that is what this test is about.
  const counts = () => {
    const reads: Record<string, number> = {};
    const count = (name: string) => {
      reads[name] = (reads[name] ?? 0) + 1;
    };
    const options = {
      get capture() {
        count('capture');
        return false;
      },
      get once() {
        count('once');
        return false;
      },
      get passive() {
        count('passive');
        return false;
      },
      get signal() {
        count('signal');
        return undefined;
      },
    };
    const mql = matchMedia('(min-width: 1px)');
    const listener = () => {};
    // The getter of `signal` gives undefined, which the type of the options has no place for.
    const given = options as unknown as AddEventListenerOptions;
    mql.addEventListener('change', listener, given);
    const added = { ...reads };
    for (const name of Object.keys(reads)) delete reads[name];
    mql.removeEventListener('change', listener, given);
    return { added, removed: { ...reads } };
  };
  const t = await open();
  try {
    const chrome = await inPlainPage(counts);
    const ours = await t.page.evaluate(counts);
    assert.deepEqual(chrome.added, { capture: 1, once: 1, passive: 1, signal: 1 });
    assert.deepEqual(chrome.removed, { capture: 1 });
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a change listener added with the type as a String object, or as an object converted to the name, gets the events', async () => {
  const t = await open();
  try {
    const { chrome, ours } = await inTurn(t, async side => {
      await side.send('Emulation.setEmulatedMedia', LIGHT);
      await settle(t);
      await t.page.evaluate(() => {
        const state = { seen: [] as string[], conversions: 0 };
        Reflect.set(window, 'typeState', state);
        const named = {
          toString() {
            state.conversions++;
            return 'change';
          },
        };
        const mql = matchMedia('(prefers-color-scheme: dark)');
        mql.addEventListener(named as unknown as 'change', e => state.seen.push(`object:${e.matches}`));
        mql.addEventListener(new String('change') as unknown as 'change', e => state.seen.push(`String:${e.matches}`));
      });
      await side.send('Emulation.setEmulatedMedia', DARK);
      await settle(t);
      const state = await t.page.evaluate(
        () => Reflect.get(window, 'typeState') as { seen: string[]; conversions: number }
      );
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      return state;
    });
    assert.deepEqual(chrome, { seen: ['object:true', 'String:true'], conversions: 1 });
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test("a type or options the browser cannot convert are refused with the browser's own message", async () => {
  // Converting the type is the browser's to do, and so are its errors: the probe's conversion must not word them itself.
  const refusals = () => {
    const mql = matchMedia('(min-width: 1px)');
    const messageOf = (call: () => unknown) => {
      try {
        call();
        return 'none';
      } catch (e) {
        return `${(e as Error).name}: ${(e as Error).message}`;
      }
    };
    const listener = () => {};
    return {
      symbolType: messageOf(() => mql.addEventListener(Symbol('s') as unknown as string, listener)),
      symbolRemoved: messageOf(() => mql.removeEventListener(Symbol('s') as unknown as string, listener)),
      nullPrototype: messageOf(() => mql.addEventListener(Object.create(null) as string, listener)),
    };
  };
  const t = await open();
  try {
    const chrome = await inPlainPage(refusals);
    assert.deepEqual(
      chrome.symbolType,
      "TypeError: Failed to execute 'addEventListener' on 'EventTarget': Cannot convert a Symbol value to a string"
    );
    assert.deepEqual(await t.page.evaluate(refusals), chrome);
  } finally {
    await t.page.close();
  }
});
