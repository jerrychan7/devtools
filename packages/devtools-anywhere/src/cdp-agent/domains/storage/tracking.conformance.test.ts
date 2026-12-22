import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, waitForBoth, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, EventName, EventParams, Side, TestPage } from '../../../../test-support/conformance.ts';
import { until } from '../../../../test-support/until.ts';
import type { Page } from 'puppeteer-core';

declare global {
  /** Storage buckets, Chromium only: not in TypeScript's DOM types yet. */
  interface Navigator {
    readonly storageBuckets: {
      open(name: string, options?: { quota?: number }): Promise<{ indexedDB: IDBFactory; caches: CacheStorage }>;
      keys(): Promise<string[]>;
      delete(name: string): Promise<void>;
    };
  }
}

const EVENTS = [
  'Storage.storageBucketCreatedOrUpdated',
  'Storage.storageBucketDeleted',
  'Storage.indexedDBListUpdated',
  'Storage.indexedDBContentUpdated',
  'Storage.cacheStorageListUpdated',
  'Storage.cacheStorageContentUpdated',
] as const satisfies EventName[];

/** The caches {@link fence} writes to: there from the start, so that a write changes no list. */
const FENCES = ['fence-a', 'fence-b'];

let env: Env | undefined;
let t: TestPage;
let storageKey: string;

setUpAndTearDown(
  async () => {
    env = await launch();
    t = await openPage(env, [...EVENTS]);
    storageKey = new URL(env.baseUrl).origin + '/';
    // A bucket exists already: tracking reports it at once.
    await t.page.evaluate(async names => {
      for (const name of ['existing', ...names]) await caches.open(name);
    }, FENCES);
    for (const side of [t.ours, t.chrome]) {
      await side.send('Storage.trackIndexedDBForStorageKey', { storageKey });
      await side.send('Storage.trackCacheStorageForStorageKey', { storageKey });
      await side.send('Storage.setStorageBucketTracking', { storageKey, enable: true });
    }
  },
  () => env?.close()
);

const clear = () => Promise.all([t.ours.clear(), t.chrome.clear()]);

/** The caches whose content a client was told changed, in order. */
type Reader = () => Promise<string[]>;
const contents =
  (side: Side): Reader =>
  async () =>
    (await side.events('Storage.cacheStorageContentUpdated')).map(e => e.cacheName);

let writes = 0;
/**
 * Writes to a cache in an iframe of `page`, whose own realm the agent's hooks do not see: only the
 * snapshots tell of it, on the timer, or at once with `focus`.
 */
const writeFence = (page: Page, name: string, focus: boolean) =>
  page.evaluate(
    async (name, url, focus) => {
      let frame = document.querySelector<HTMLIFrameElement>('iframe[name=fence]');
      if (!frame) {
        frame = Object.assign(document.createElement('iframe'), { name: 'fence' });
        document.body.append(frame);
      }
      const { caches, Response } = frame.contentWindow as Window & typeof globalThis;
      await (await caches.open(name)).put(url, new Response('f'));
      if (focus) window.dispatchEvent(new Event('focus'));
    },
    name,
    `/fence/${++writes}`,
    focus
  );

/**
 * Makes a write elsewhere and waits until each of `readers` is told of it, then another: the
 * changes made before have been reported by then, by Chrome, by the hooks and by the snapshots
 * (which run twice; all that the first found is out before the second's). Without `focus`, two
 * turns of the snapshots' timer go by instead.
 */
async function fence({ page = t.page, readers = [contents(t.ours), contents(t.chrome)], focus = true } = {}) {
  const read = () => Promise.all(readers.map(reader => reader()));
  for (const name of FENCES) {
    const count = (names: string[] | undefined) => (names ?? []).filter(n => n === name).length;
    const before = await read();
    await writeFence(page, name, focus);
    await until(read, now => now.every((names, i) => count(names) > count(before[i])), `the write to ${name}`, 20_000);
  }
}

/** Another client on each side of `page`, tracking Cache Storage only: what each is told of. */
async function otherClients(page: Page): Promise<{ ours: Reader; chrome: Reader; close(): Promise<void> }> {
  const cdp = await page.createCDPSession();
  const told: string[] = [];
  cdp.on('Storage.cacheStorageContentUpdated', e => told.push(e.cacheName));
  await cdp.send('Storage.trackCacheStorageForStorageKey', { storageKey });
  await page.evaluate(async storageKey => {
    const session = window.DevtoolsAnywhere.createCdpSession();
    const names: string[] = [];
    session.onMessage(m => {
      const { method, params } = JSON.parse(m);
      if (method === 'Storage.cacheStorageContentUpdated') names.push(params.cacheName);
    });
    await session.call('Storage.trackCacheStorageForStorageKey', { storageKey });
    Reflect.set(window, '__other', { session, names });
  }, storageKey);
  const ours: Reader = () => page.evaluate(() => Reflect.get(window, '__other').names);
  return {
    ours,
    chrome: async () => [...told],
    close: async () => {
      await page.evaluate(() => Reflect.get(window, '__other').session.reset());
      await cdp.detach();
    },
  };
}

/** Whether an event is of a {@link fence}: its cache's, or Chrome announcing the default bucket again. */
const ofFence = ({ params }: { params: unknown }) => {
  const { cacheName, bucketInfo }: { cacheName?: string; bucketInfo?: { bucket: { name?: string } } } = Object(params);
  return FENCES.includes(cacheName ?? '') || (!!bucketInfo && bucketInfo.bucket.name === undefined);
};

/** The first event on each side that announces the named bucket `name`. */
async function bucketAnnounced(name: string) {
  type Announced = EventParams<'Storage.storageBucketCreatedOrUpdated'>;
  const read = async (side: Side) =>
    (await side.events('Storage.storageBucketCreatedOrUpdated')).find(e => e.bucketInfo.bucket.name === name);
  const [ours, chrome] = await until(
    async () => [await read(t.ours), await read(t.chrome)],
    events => events.every(Boolean),
    `bucket ${name} on both sides`
  );
  return [ours, chrome] as [Announced, Announced];
}

/**
 * Compares two lists of event lines with their counts: ours has each line Chrome has, none it has
 * not, and no more of one than Chrome (Chrome sends some more than once, such as a list per write).
 */
function sameCounted(ours: string[], chrome: string[]) {
  const count = (lines: string[]) => {
    const counts = new Map<string, number>();
    for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
    return counts;
  };
  const [o, c] = [count(ours), count(chrome)];
  assert.deepEqual([...o.keys()].sort(), [...c.keys()].sort());
  for (const [line, n] of o) assert.ok(n <= (c.get(line) ?? 0), `${line}: ours ${n}, Chrome ${c.get(line)}`);
}

/** What each event names, without the bucket ids, which are the implementation's own. */
async function seen(side: Side) {
  const names: string[] = [];
  for (const method of EVENTS) {
    for (const params of await side.events(method)) {
      const { origin, storageKey: key, ...rest }: Record<string, unknown> = { ...params };
      delete rest['bucketId'];
      // Chrome announces the bucket again with writes, ours once while tracking.
      if ('bucketInfo' in rest || ofFence({ params })) continue;
      names.push(`${method} ${JSON.stringify({ origin, key, ...rest })}`);
    }
  }
  return names;
}

/**
 * Runs `write` in the page, waits on both sides for each event it must cause (so that none comes
 * late into the next test), then for the rest ({@link fence}), and clears them.
 */
async function cleanUp(write: () => Promise<unknown>, ...events: EventName[]) {
  await clear();
  await t.page.evaluate(write);
  for (const event of events) await waitForBoth(t, event, 1, 10_000);
  await fence();
  await clear();
}

test('setStorageBucketTracking reports the existing bucket', async () => {
  const [[ours], [chrome]] = await waitForBoth(t, 'Storage.storageBucketCreatedOrUpdated');
  assert.equal(ours?.bucketInfo.bucket.storageKey, chrome?.bucketInfo.bucket.storageKey);
  assert.equal(ours?.bucketInfo.bucket.name, undefined);
});

/** Makes database `name` with a store `s`, version 1, from the page or another tab. */
const makeDatabase = (name: string) =>
  new Promise<void>(resolve => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('s');
    open.onsuccess = () => {
      open.result.close();
      resolve();
    };
  });
const dropDatabase = (name: string) =>
  new Promise(resolve => {
    indexedDB.deleteDatabase(name).onsuccess = resolve;
  });

test('IndexedDB writes', async () => {
  await clear();
  await t.page.evaluate(
    () =>
      new Promise<void>(resolve => {
        const open = indexedDB.open('tracked', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('s');
        open.onsuccess = () => {
          const tx = open.result.transaction('s', 'readwrite');
          tx.objectStore('s').put(1, 'a');
          tx.objectStore('s').delete('b');
          tx.oncomplete = () => {
            const cursorTx = open.result.transaction('s', 'readwrite');
            const cursor = cursorTx.objectStore('s').openCursor();
            cursor.onsuccess = () => cursor.result?.update(2);
            cursorTx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        };
      })
  );
  await waitForBoth(t, 'Storage.indexedDBContentUpdated');
  await sameEvents(seen);
  await cleanUp(
    () =>
      new Promise(resolve => {
        indexedDB.deleteDatabase('tracked').onsuccess = resolve;
      }),
    'Storage.indexedDBListUpdated'
  );
});

test('deleting a database updates the list', async () => {
  await t.page.evaluate(makeDatabase, 'to-delete');
  await fence();
  await clear();
  await t.page.evaluate(dropDatabase, 'to-delete');
  await waitForBoth(t, 'Storage.indexedDBListUpdated');
  await sameEvents(seen);
});

test('Cache Storage writes', async () => {
  await clear();
  await t.page.evaluate(async () => {
    const cache = await caches.open('tracked');
    await cache.put('/a', new Response('a'));
    await cache.delete('/a');
    // Opening an existing cache and deleting a missing one change nothing.
    await caches.open('tracked');
    await caches.delete('missing');
    await caches.delete('tracked');
  });
  await waitForBoth(t, 'Storage.cacheStorageContentUpdated');
  await sameEvents(seen);
});

/** The list and Cache Storage events, by bucket name: what snapshots can tell (not a database's content). */
async function seenByBucket(side: Side) {
  const names = new Map<string, string>();
  for (const { bucketInfo } of await side.events('Storage.storageBucketCreatedOrUpdated'))
    names.set(bucketInfo.id, bucketInfo.bucket.name ?? '(default)');
  const lines: string[] = [];
  for (const method of [
    'Storage.indexedDBListUpdated',
    'Storage.cacheStorageListUpdated',
    'Storage.cacheStorageContentUpdated',
  ] as const) {
    for (const params of await side.events(method)) {
      if (ofFence({ params })) continue;
      const cacheName = 'cacheName' in params ? params.cacheName : undefined;
      // A bucket not announced since the events were cleared is the default one, reported when
      // tracking began: Chrome announces it again with writes, ours once.
      lines.push(`${method} ${names.get(params.bucketId ?? '') ?? '(default)'} ${cacheName ?? ''}`);
    }
  }
  return lines;
}

/** Waits until what was written before has been reported on both sides, and compares them. */
async function sameEvents(read: (side: Side) => Promise<string[]>) {
  await fence();
  sameCounted(await read(t.ours), await read(t.chrome));
}

/** Runs `write` in another tab of the page's origin, which the page's hooks do not see. */
async function inOtherTab(write: () => Promise<unknown>) {
  const other = await t.page.browser().newPage();
  await other.goto(t.page.url());
  await other.evaluate(write);
  await other.close();
}

test('writes made by another tab are reported', async () => {
  await clear();
  await inOtherTab(async () => {
    await (await caches.open('other-tab')).put('/o', new Response('o'));
    await new Promise<void>(resolve => {
      const open = indexedDB.open('other-tab', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
    });
  });
  await waitForBoth(t, 'Storage.cacheStorageContentUpdated', 1, 10_000);
  await waitForBoth(t, 'Storage.indexedDBListUpdated', 1, 10_000);
  await sameEvents(seenByBucket);
  await cleanUp(
    async () => {
      await caches.delete('other-tab');
      await new Promise(resolve => {
        indexedDB.deleteDatabase('other-tab').onsuccess = resolve;
      });
    },
    'Storage.cacheStorageListUpdated',
    'Storage.indexedDBListUpdated'
  );
});

test('named buckets: listed, reported and read', async () => {
  await clear();
  await t.page.evaluate(async () => {
    const bucket = await navigator.storageBuckets.open('b1');
    await (await bucket.caches.open('bc')).put('/b', new Response('b'));
    await new Promise<void>(resolve => {
      const open = bucket.indexedDB.open('bdb', 2);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
    });
  });
  const [ours, chrome] = await bucketAnnounced('b1');
  const info = (event: typeof ours) => ({ ...event?.bucketInfo, id: undefined });
  assert.deepEqual(info(ours), info(chrome));
  await sameEvents(seenByBucket);

  const storageBucket = { storageKey, name: 'b1' };
  const [oursNames, chromeNames] = await Promise.all([
    t.ours.send('IndexedDB.requestDatabaseNames', { storageBucket }),
    t.chrome.send('IndexedDB.requestDatabaseNames', { storageBucket }),
  ]);
  assert.deepEqual(oursNames, chromeNames);
  const [oursDb, chromeDb] = await Promise.all([
    t.ours.send('IndexedDB.requestDatabase', { storageBucket, databaseName: 'bdb' }),
    t.chrome.send('IndexedDB.requestDatabase', { storageBucket, databaseName: 'bdb' }),
  ]);
  assert.deepEqual(oursDb, chromeDb);
  const [oursCaches, chromeCaches] = await Promise.all([
    t.ours.send('CacheStorage.requestCacheNames', { storageBucket }),
    t.chrome.send('CacheStorage.requestCacheNames', { storageBucket }),
  ]);
  assert.deepEqual(oursCaches, chromeCaches);
  const cacheId = chromeCaches.caches[0]?.cacheId ?? '';
  const [oursEntries, chromeEntries] = await Promise.all([
    t.ours.send('CacheStorage.requestEntries', { cacheId, skipCount: 0, pageSize: 10 }),
    t.chrome.send('CacheStorage.requestEntries', { cacheId, skipCount: 0, pageSize: 10 }),
  ]);
  assert.deepEqual(
    oursEntries.cacheDataEntries.map(e => e.requestURL),
    chromeEntries.cacheDataEntries.map(e => e.requestURL)
  );
  // The default bucket is still the one without a name.
  const [oursDefault, chromeDefault] = await Promise.all([
    t.ours.send('CacheStorage.requestCacheNames', { storageBucket: { storageKey } }),
    t.chrome.send('CacheStorage.requestCacheNames', { storageBucket: { storageKey } }),
  ]);
  assert.deepEqual(oursDefault, chromeDefault);
  await cleanUp(() => navigator.storageBuckets.delete('b1'), 'Storage.storageBucketDeleted');
});

test('a missing named bucket fails without being made, a missing cache as in Chrome', async () => {
  const storageBucket = { storageKey, name: 'missing' };
  const [ours, chrome] = await Promise.allSettled([
    t.ours.send('CacheStorage.requestCacheNames', { storageBucket }),
    t.chrome.send('CacheStorage.requestCacheNames', { storageBucket }),
  ]);
  assert.equal(ours.status, 'rejected');
  assert.equal(chrome.status, 'rejected');
  assert.equal((await t.page.evaluate(() => navigator.storageBuckets.keys())).includes('missing'), false);

  // Each side on a cache of its own: the page's storage is shared. deleteEntry makes the cache and
  // fails as for a missing entry; requestCachedResponse fails; requestEntries lists it, empty, and
  // makes it when alone. Each made cache changes the list once: a snapshot turn adds nothing.
  const calls = async (side: Side, name: string) => {
    const cacheId = `${storageKey}|${name}`;
    const settled = async (call: Promise<unknown>) =>
      call.then(
        value => value,
        (error: Error) => error.message.replace(/^.*\): /, '').split('\n')[0]
      );
    // The list events name no cache: what the other side's run made must have been reported
    // (by ours' snapshots, too) before this side's are counted.
    await fence();
    await clear();
    const failed = [
      await settled(side.send('CacheStorage.deleteEntry', { cacheId, request: `${storageKey}x` })),
      await settled(
        side.send('CacheStorage.requestCachedResponse', { cacheId, requestURL: `${storageKey}x`, requestHeaders: [] })
      ),
    ];
    const made = await t.page.evaluate(n => caches.has(n), name);
    const listed = await settled(side.send('CacheStorage.requestEntries', { cacheId, skipCount: 0, pageSize: 10 }));
    await fence();
    const events = (await side.events('Storage.cacheStorageListUpdated')).length;
    await clear();
    const alone = `${storageKey}|${name}-alone`;
    const listedAlone = await settled(
      side.send('CacheStorage.requestEntries', { cacheId: alone, skipCount: 0, pageSize: 10 })
    );
    await fence();
    const eventsAlone = (await side.events('Storage.cacheStorageListUpdated')).length;
    const madeAlone = await t.page.evaluate(n => caches.has(n), `${name}-alone`);
    return { failed, made, listed, events, listedAlone, eventsAlone, madeAlone };
  };
  assert.deepEqual(await calls(t.ours, 'missing-ours'), await calls(t.chrome, 'missing-chrome'));
  assert.equal(await t.page.evaluate(() => caches.has('missing-ours')), true);
  await cleanUp(
    () =>
      Promise.all(
        ['missing-ours', 'missing-chrome', 'missing-ours-alone', 'missing-chrome-alone'].map(n => caches.delete(n))
      ),
    'Storage.cacheStorageListUpdated'
  );
});

test('deleting a named bucket', async () => {
  await t.page.evaluate(async () => {
    await (await (await navigator.storageBuckets.open('to-delete')).caches.open('c')).put('/d', new Response('d'));
  });
  await fence();
  await clear();
  // The order of the events across methods, from a session of Chrome's own tracking too.
  const session = await t.page.createCDPSession();
  try {
    const chromeEvents: { method: string; params: unknown }[] = [];
    for (const method of EVENTS) session.on(method, params => chromeEvents.push({ method, params }));
    const told: Reader = async () =>
      chromeEvents.map(e => ({ cacheName: '', ...Object(e.params) }).cacheName).filter(Boolean);
    const readers = [contents(t.ours), contents(t.chrome), told];
    await session.send('Storage.trackIndexedDBForStorageKey', { storageKey });
    await session.send('Storage.trackCacheStorageForStorageKey', { storageKey });
    await session.send('Storage.setStorageBucketTracking', { storageKey, enable: true });
    // The buckets there already have been reported by then.
    await fence({ readers });
    chromeEvents.length = 0;
    await clear();
    await t.page.evaluate(() => navigator.storageBuckets.delete('to-delete'));
    await waitForBoth(t, 'Storage.storageBucketDeleted', 1, 10_000);
    await fence({ readers });
    const orderOf = (events: { method: string; params: unknown }[]) =>
      events.filter(e => e.method.startsWith('Storage.') && !ofFence(e)).map(e => e.method);
    const oursOrder = orderOf(await t.page.evaluate(() => window.__ours));
    const chromeOrder = orderOf(chromeEvents);
    // The lists come before the deletion; Chrome sends the two lists in either order.
    const shape = (order: string[]) => [...order.slice(0, -1).sort(), order.at(-1)];
    assert.equal(chromeOrder.at(-1), 'Storage.storageBucketDeleted');
    assert.deepEqual(shape(oursOrder), shape(chromeOrder));
  } finally {
    await session.detach();
    // Gone already unless the test failed before deleting it; deleting a missing bucket is no error.
    await t.page.evaluate(() => navigator.storageBuckets.delete('to-delete'));
    await fence();
    await clear();
  }
});

test('the snapshots call no wrapper of the page and make no deleted bucket again', async () => {
  await t.page.evaluate(async () => {
    await (await navigator.storageBuckets.open('gone-a')).caches.open('c');
    await navigator.storageBuckets.open('gone-z');
  });
  await fence();
  try {
    // The page wraps the methods the snapshots read with; the wrapper of a cache's keys() deletes
    // the bucket the snapshot would open next, as another tab may at that moment. A snapshot
    // calling the wrappers, or opening each bucket after reading the ones before, fails here.
    await t.page.evaluate(() => {
      const w = window as unknown as { wrapped: Record<string, number>; unwrap: (() => void)[] };
      w.wrapped = {};
      w.unwrap = [];
      const wrap = (proto: object, name: string, before?: () => Promise<unknown>) => {
        const original = Reflect.get(proto, name) as (...args: unknown[]) => unknown;
        Reflect.set(proto, name, async function (this: unknown, ...args: unknown[]) {
          w.wrapped[name] = (w.wrapped[name] ?? 0) + 1;
          await before?.();
          return Reflect.apply(original, this, args);
        });
        w.unwrap.push(() => Reflect.set(proto, name, original));
      };
      const manager = Reflect.get(globalThis, 'StorageBucketManager').prototype as object;
      const remove = Reflect.get(manager, 'delete') as (name: string) => Promise<void>;
      wrap(CacheStorage.prototype, 'keys');
      wrap(CacheStorage.prototype, 'has');
      // Once the buckets are listed: a cache read then is one of a named bucket.
      let listed = false;
      wrap(Cache.prototype, 'keys', async () => {
        if (listed) await Reflect.apply(remove, navigator.storageBuckets, ['gone-z']);
        listed = false;
      });
      wrap(IDBFactory.prototype, 'databases');
      wrap(manager, 'keys', async () => (listed = true));
      // A snapshot now, besides the timer's.
      window.dispatchEvent(new Event('focus'));
    });
    await fence();
    const wrapped = await t.page.evaluate(() => {
      const w = window as unknown as { wrapped: Record<string, number>; unwrap: (() => void)[] };
      w.unwrap.forEach(fn => fn());
      return w.wrapped;
    });
    assert.deepEqual(wrapped, {});
    // Deleted elsewhere, it stays deleted through the next snapshots.
    await inOtherTab(() => navigator.storageBuckets.delete('gone-z'));
    await fence();
    assert.equal((await t.page.evaluate(() => navigator.storageBuckets.keys())).includes('gone-z'), false);
  } finally {
    await t.page.evaluate(async () => {
      for (const name of ['gone-a', 'gone-z']) await navigator.storageBuckets.delete(name);
    });
    await fence();
    await clear();
  }
});

test('a client that goes gets no more events', async () => {
  // A page of its own: its session is reset, as when the client goes, and tracks nothing then.
  const own = await openPage(env as Env, [...EVENTS]);
  try {
    for (const method of ['Storage.trackIndexedDBForStorageKey', 'Storage.trackCacheStorageForStorageKey'] as const)
      await own.ours.send(method, { storageKey });
    await own.ours.send('Storage.setStorageBucketTracking', { storageKey, enable: true });
    await own.page.evaluate(async () => {
      // A write whose events are queued as the session is reset.
      const open = indexedDB.open('reset', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      await new Promise(resolve => (open.onsuccess = resolve));
      open.result.transaction('s', 'readwrite').objectStore('s').put(1, 'a');
      window.__session.reset();
      window.__ours.push({ method: 'reset', params: {} });
      open.result.close();
    });
    await own.page.evaluate(async () => (await caches.open('existing')).put('/r', new Response('r')));
    await inOtherTab(async () => (await caches.open('reset-elsewhere')).put('/r', new Response('r')));
    // Another client of the page, told of two writes by its own snapshots' timer, one turn after the
    // other: a turn of the gone client's, were it still on, comes between the two.
    await own.page.bringToFront();
    const { ours: reader } = await otherClients(own.page);
    await fence({ page: own.page, readers: [reader], focus: false });
    const after = await own.page.evaluate(() =>
      window.__ours.slice(window.__ours.findIndex(e => e.method === 'reset') + 1).map(e => e.method)
    );
    assert.deepEqual(
      after.filter(method => method.startsWith('Storage.')),
      []
    );
  } finally {
    await own.page.evaluate(async () => {
      await caches.delete('reset-elsewhere');
      await new Promise(resolve => (indexedDB.deleteDatabase('reset').onsuccess = resolve));
    });
    await own.page.close();
    await fence();
    await clear();
  }
});

test('writes elsewhere are reported as soon as Cache Storage is tracked', async () => {
  // A page of its own, whose sessions track nothing yet.
  const own = await openPage(env as Env, [...EVENTS]);
  const sides = [own.ours, own.chrome];
  const both = async (
    method: 'Storage.trackCacheStorageForStorageKey' | 'Storage.untrackCacheStorageForStorageKey'
  ) => {
    for (const side of sides) await side.send(method, { storageKey });
  };
  const [before, after] = FENCES as [string, string];
  /** Writes once elsewhere, right after the command's answer, and waits for its event on both sides. */
  const told = async (what: string) => {
    await writeFence(own.page, after, true);
    await until(
      () => Promise.all(sides.map(side => contents(side)())),
      now => now.every(names => names.includes(after)),
      `the write after ${what}`
    );
    // What was written before the command is no change.
    assert.deepEqual(
      (await contents(own.ours)()).filter(name => name !== after),
      []
    );
    for (const side of sides) await side.clear();
  };
  try {
    // The snapshots begin without the caches' contents.
    for (const side of sides) await side.send('Storage.trackIndexedDBForStorageKey', { storageKey });
    await writeFence(own.page, before, false);
    await both('Storage.trackCacheStorageForStorageKey');
    await told('tracking');
    // Stopped and begun again, with a snapshot in between (without the contents) or none.
    for (const focus of [true, false]) {
      await both('Storage.untrackCacheStorageForStorageKey');
      await writeFence(own.page, before, focus);
      await both('Storage.trackCacheStorageForStorageKey');
      await told(`tracking again, ${focus ? 'with' : 'without'} a snapshot in between`);
    }
  } finally {
    await own.page.close();
    await fence();
    await clear();
  }
});

test('a bucket made by another tab is reported', async () => {
  await clear();
  await inOtherTab(async () => {
    const bucket = await navigator.storageBuckets.open('elsewhere', { quota: 1_000_000 });
    await (await bucket.caches.open('ec')).put('/e', new Response('e'));
  });
  const [ours, chrome] = await bucketAnnounced('elsewhere');
  const info = (event: typeof ours) => ({ ...event?.bucketInfo, id: undefined });
  assert.deepEqual(info(ours), info(chrome));
  await sameEvents(seenByBucket);
  await cleanUp(() => navigator.storageBuckets.delete('elsewhere'), 'Storage.storageBucketDeleted');
});

test('untracking stops the events', async () => {
  // Another client on each side goes on tracking: what it is told of, this one is not.
  const others = await otherClients(t.page);
  for (const side of [t.ours, t.chrome]) await side.send('Storage.untrackCacheStorageForStorageKey', { storageKey });
  await clear();
  await t.page.evaluate(async () => (await caches.open('existing')).put('/b', new Response('b')));
  await inOtherTab(async () => (await caches.open('existing')).put('/c', new Response('c')));
  await fence({ readers: [others.ours, others.chrome] });
  assert.ok((await others.ours()).includes('existing') && (await others.chrome()).includes('existing'));
  assert.deepEqual(await t.ours.events('Storage.cacheStorageContentUpdated'), []);
  assert.deepEqual(await t.chrome.events('Storage.cacheStorageContentUpdated'), []);
  await others.close();
  for (const side of [t.ours, t.chrome]) await side.send('Storage.trackCacheStorageForStorageKey', { storageKey });
  await cleanUp(() => caches.delete('existing'), 'Storage.cacheStorageListUpdated');
});
