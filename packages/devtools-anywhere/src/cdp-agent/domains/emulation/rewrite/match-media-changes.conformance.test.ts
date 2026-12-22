// The change events of the MediaQueryLists matchMedia makes, under the emulation of media features, in the page and in
// a same-origin iframe. Chrome and we emulate, measure and clear in turn on the same page, as
// emulation.conformance.test.ts does. The MediaQueryLists are made in the page after openPage has loaded
// the probe, which hooks matchMedia. Not compared, as accepted differences: event.isTrusted, and the timing
// of events within a frame (they are read after two frames).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, setUpAndTearDown } from '../../../../../test-support/conformance.ts';
import type { Env, TestPage } from '../../../../../test-support/conformance.ts';
import {
  NONE,
  PRINT,
  REDUCE,
  brief,
  fourOf,
  inOrder,
  inTurn,
  matchesNow,
  openMediaPage,
  otherScheme,
  schemeEmulation,
  settle,
  takeChanges,
  watch,
} from '../../../../../test-support/media-queries.ts';
import type { Change } from '../../../../../test-support/media-queries.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launch();
  },
  () => env?.close()
);

/** A page of the test's own, with the probe loaded and the recorder installed. */
const open = () => openMediaPage(env);

test('change events: once for each listener, and only for the queries whose matches changed', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    const WATCHED: [label: string, query: string][] = [
      ['dark', '(prefers-color-scheme: dark)'],
      ['light', '(prefers-color-scheme: light)'],
      ['print', 'print'],
      ['motion', '(prefers-reduced-motion)'],
      ['width', '(min-width: 1px)'],
    ];
    for (const [label, query] of WATCHED) await watch(t, label, query);
    const { chrome, ours } = await inTurn(t, async side => {
      const steps: Change[][] = [];
      for (const params of [schemeEmulation(scheme), NONE, PRINT, NONE, REDUCE, NONE]) {
        await side.send('Emulation.setEmulatedMedia', params);
        await settle(t);
        steps.push(await takeChanges(t));
      }
      return steps;
    });
    assert.deepEqual(chrome.map(brief), [
      [...fourOf('dark', scheme === 'dark'), ...fourOf('light', scheme === 'light')],
      [...fourOf('dark', scheme !== 'dark'), ...fourOf('light', scheme !== 'light')],
      fourOf('print', true),
      fourOf('print', false),
      fourOf('motion', true),
      fourOf('motion', false),
    ]);
    // Each event is a MediaQueryListEvent at its own MediaQueryList, carrying the query as it was made.
    for (const change of chrome.flat()) {
      assert.equal(change.type, 'change');
      assert.equal(change.event, 'MediaQueryListEvent');
      assert.ok(change.atTarget);
      assert.equal(change.media, WATCHED.find(([label]) => label === change.label)?.[1]);
    }
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test("change events: a MediaQueryList's listeners run in the order they were added, capture included", async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'a', '(prefers-color-scheme: dark)', ['add1', 'onchange', 'capture', 'add2']);
    await watch(t, 'b', '(prefers-color-scheme: dark)', ['capture', 'add2', 'onchange', 'add1']);
    const { chrome, ours } = await inTurn(t, async side => {
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      await settle(t);
      const fired = await takeChanges(t);
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      await takeChanges(t);
      return fired;
    });
    const dark = scheme === 'dark';
    assert.deepEqual(brief(chrome), [
      ...inOrder('a', ['add1', 'onchange', 'capture', 'add2'], dark),
      ...inOrder('b', ['capture', 'add2', 'onchange', 'add1'], dark),
    ]);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('change events: setting the same emulation again fires nothing', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'dark', '(prefers-color-scheme: dark)');
    await watch(t, 'light', '(prefers-color-scheme: light)');
    const { chrome, ours } = await inTurn(t, async side => {
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      await settle(t);
      const first = await takeChanges(t);
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      await settle(t);
      const again = await takeChanges(t);
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      await takeChanges(t);
      return { first: brief(first), again: brief(again) };
    });
    assert.deepEqual(chrome.first, [...fourOf('dark', scheme === 'dark'), ...fourOf('light', scheme === 'light')]);
    assert.deepEqual(chrome.again, []);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('change events: clearing with no features and no media restores the matches and fires back', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    const QUERIES = ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)'];
    await watch(t, 'dark', '(prefers-color-scheme: dark)');
    await watch(t, 'light', '(prefers-color-scheme: light)');
    const { chrome, ours } = await inTurn(t, async side => {
      const before = await matchesNow(t, QUERIES);
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      await settle(t);
      const emulated = await matchesNow(t, QUERIES);
      await takeChanges(t);
      await side.send('Emulation.setEmulatedMedia', { features: [], media: '' });
      await settle(t);
      return {
        before,
        emulated,
        restored: await matchesNow(t, QUERIES),
        fired: brief(await takeChanges(t)),
      };
    });
    assert.deepEqual(chrome.emulated, [scheme === 'dark', scheme === 'light']);
    assert.deepEqual(chrome.restored, chrome.before);
    assert.deepEqual(chrome.fired, [...fourOf('dark', scheme !== 'dark'), ...fourOf('light', scheme !== 'light')]);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('change events: a MediaQueryList nobody holds, with a listener, still fires', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await t.page.evaluate(() => {
      window.__mqControl = new WeakRef(matchMedia('(min-width: 2px)'));
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
        window.__mqNoReference.push([e.media, e.matches]);
      });
    });
    const cdp = await t.page.createCDPSession();
    for (let i = 0; i < 3; i++) await cdp.send('HeapProfiler.collectGarbage');
    assert.equal(
      await t.page.evaluate(() => window.__mqControl.deref() === undefined),
      true,
      'the garbage collector did not take a MediaQueryList nobody holds'
    );
    const { chrome, ours } = await inTurn(t, async side => {
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      await settle(t);
      const fired = await t.page.evaluate(() => window.__mqNoReference.splice(0));
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      return { fired, restored: await t.page.evaluate(() => window.__mqNoReference.splice(0)) };
    });
    assert.deepEqual(chrome, {
      fired: [['(prefers-color-scheme: dark)', scheme === 'dark']],
      restored: [['(prefers-color-scheme: dark)', scheme !== 'dark']],
    });
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a width change is still reported while another feature is emulated', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'wide', '(min-width: 900px)');
    await watch(t, 'scheme-wide', `(prefers-color-scheme: ${scheme}) and (min-width: 900px)`);
    await watch(t, 'scheme', `(prefers-color-scheme: ${scheme})`);
    const { chrome, ours } = await inTurn(t, async side => {
      const steps: string[][] = [];
      const step = async (act: () => Promise<unknown>) => {
        await act();
        await settle(t);
        steps.push(brief(await takeChanges(t)));
      };
      await step(() => side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme)));
      await step(() => t.page.setViewport({ width: 1000, height: 600 }));
      await step(() => t.page.setViewport({ width: 800, height: 600 }));
      await step(() => side.send('Emulation.setEmulatedMedia', NONE));
      return steps;
    });
    assert.deepEqual(chrome, [
      fourOf('scheme', true),
      [...fourOf('wide', true), ...fourOf('scheme-wide', true)],
      [...fourOf('wide', false), ...fourOf('scheme-wide', false)],
      fourOf('scheme', false),
    ]);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

/**
 * Makes `changes`, one after the other, while the page's frames are stopped, so that its next frame sees them all,
 * however slow the machine is. A view transition stops them: the browser renders nothing while the transition's update
 * callback has not ended, but the page's tasks, and so the commands, run as ever (a `debugger` statement would not do:
 * Chrome still evaluates the media queries while the page is paused there). The caller settles and reads the record
 * afterwards.
 */
async function inOneFrame(t: TestPage, changes: (() => Promise<unknown>)[]): Promise<void> {
  await t.page.evaluate(
    () =>
      new Promise<void>(stopped => {
        const transition = document.startViewTransition(
          () =>
            new Promise<void>(end => {
              let ran = false;
              requestAnimationFrame(() => (ran = true));
              window.__resumeFrames = async () => {
                const before = ran;
                end();
                transition.skipTransition();
                await transition.finished;
                return before;
              };
              stopped();
            })
        );
        // Skipped, the transition is never ready.
        transition.ready.catch(() => {});
      })
  );
  for (const change of changes) await change();
  // Chrome ends a transition whose callback takes over four seconds.
  assert.equal(await t.page.evaluate(() => window.__resumeFrames()), false, 'a frame ran between the changes');
}

test('a width change in the frame its emulation is set: one change event', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'wide', `(prefers-color-scheme: ${scheme}) and (min-width: 900px)`);
    const { chrome, ours } = await inTurn(t, async side => {
      // Emulated, the query holds at 1000px and not at 800px: both changes come in one frame, so one event.
      const prepare = async () => {
        await side.send('Emulation.setEmulatedMedia', NONE);
        await t.page.setViewport({ width: 800, height: 600 });
        await settle(t);
        await takeChanges(t);
      };
      await prepare();
      await inOneFrame(t, [
        () => side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme)),
        () => t.page.setViewport({ width: 1000, height: 600 }),
      ]);
      await settle(t);
      const fired = brief(await takeChanges(t));
      await prepare();
      return fired;
    });
    assert.deepEqual(chrome, fourOf('wide', true));
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('an emulation undone in the frame it is set, by a width change or by clearing it: no change event', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'wide', `(prefers-color-scheme: ${scheme}) and (min-width: 900px)`);
    // The sentinel: a change of the height alone, which the browser reports after all that came before it. The record
    // up to its event is what the changes measured gave.
    await watch(t, 'sentinel', '(min-height: 700px)', ['add1']);
    const untilSentinel = async (width: number) => {
      await t.page.setViewport({ width, height: 800 });
      await t.page
        .waitForFunction(() => window.__mqChanges.some(c => c.label === 'sentinel'), { timeout: 10_000 })
        .catch(e => assert.fail(`waiting for the sentinel's change event: ${e}`));
      const fired = brief(await takeChanges(t));
      assert.equal(fired.pop(), 'sentinel.add1=true');
      return fired;
    };
    const { chrome, ours } = await inTurn(t, async side => {
      // At 1000px the emulated query holds: each case starts from there.
      const prepare = async () => {
        await side.send('Emulation.setEmulatedMedia', NONE);
        await t.page.setViewport({ width: 1000, height: 600 });
        await settle(t);
        await takeChanges(t);
      };
      await prepare();
      await inOneFrame(t, [
        () => side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme)),
        () => t.page.setViewport({ width: 800, height: 600 }),
      ]);
      const byWidth = await untilSentinel(800);
      await prepare();
      await inOneFrame(t, [
        () => side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme)),
        () => side.send('Emulation.setEmulatedMedia', NONE),
      ]);
      const byClearing = await untilSentinel(1000);
      await prepare();
      return { byWidth, byClearing };
    });
    assert.deepEqual(chrome, { byWidth: [], byClearing: [] });
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a width change and an emulation cleared in one frame: one change event', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'wide', `(prefers-color-scheme: ${scheme}) and (min-width: 900px)`);
    const { chrome, ours } = await inTurn(t, async side => {
      // Emulated at 1000px, the query holds; then, in one frame, narrower and with no emulation.
      const prepare = async () => {
        await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
        await t.page.setViewport({ width: 1000, height: 600 });
        await settle(t);
        await takeChanges(t);
      };
      await prepare();
      await inOneFrame(t, [
        () => t.page.setViewport({ width: 800, height: 600 }),
        () => side.send('Emulation.setEmulatedMedia', NONE),
      ]);
      await settle(t);
      const fired = brief(await takeChanges(t));
      await side.send('Emulation.setEmulatedMedia', NONE);
      await t.page.setViewport({ width: 800, height: 600 });
      await settle(t);
      await takeChanges(t);
      return fired;
    });
    assert.deepEqual(chrome, fourOf('wide', false));
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a list the emulation does not touch reports its own change once, in a frame an emulation is set', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    await watch(t, 'plain', '(min-width: 900px)');
    await watch(t, 'emulated', `(prefers-color-scheme: ${scheme}) and (min-width: 900px)`);
    const { chrome, ours } = await inTurn(t, async side => {
      const prepare = async () => {
        await side.send('Emulation.setEmulatedMedia', NONE);
        await t.page.setViewport({ width: 800, height: 600 });
        await settle(t);
        await takeChanges(t);
      };
      await prepare();
      await inOneFrame(t, [
        () => side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme)),
        () => t.page.setViewport({ width: 1000, height: 600 }),
      ]);
      await settle(t);
      const fired = brief(await takeChanges(t));
      await prepare();
      return fired;
    });
    // Each list's four listeners get its change once, whatever the order of the lists within the frame.
    const once = [...fourOf('plain', true), ...fourOf('emulated', true)].sort();
    assert.deepEqual([...chrome].sort(), once);
    assert.deepEqual([...ours].sort(), [...chrome].sort());
  } finally {
    await t.page.close();
  }
});

test('the print media type: matches and change events', async () => {
  const t = await open();
  try {
    const QUERIES = ['print', 'screen', 'not print', 'all'];
    await watch(t, 'print', 'print');
    await watch(t, 'screen', 'screen');
    await watch(t, 'not-print', 'not print');
    await watch(t, 'all', 'all');
    const { chrome, ours } = await inTurn(t, async side => {
      await side.send('Emulation.setEmulatedMedia', PRINT);
      await settle(t);
      const emulated = await matchesNow(t, QUERIES);
      const fired = brief(await takeChanges(t));
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      return {
        emulated,
        fired,
        restored: await matchesNow(t, QUERIES),
        back: brief(await takeChanges(t)),
      };
    });
    assert.deepEqual(chrome.emulated, [true, false, false, true]);
    assert.deepEqual(chrome.fired, [
      ...fourOf('print', true),
      ...fourOf('screen', false),
      ...fourOf('not-print', false),
    ]);
    assert.deepEqual(chrome.restored, [false, true, true, true]);
    assert.deepEqual(chrome.back, [...fourOf('print', false), ...fourOf('screen', true), ...fourOf('not-print', true)]);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a same-origin iframe: its matchMedia and its change events follow the emulation', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    const QUERIES = ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)'];
    await t.page.evaluate(scheme => {
      const frame = document.createElement('iframe');
      frame.id = 'same';
      document.body.append(frame);
      if (!frame.contentWindow) throw new Error('the iframe has no window');
      window.__mqWatch('frame-scheme', `(prefers-color-scheme: ${scheme})`, undefined, frame.contentWindow);
    }, scheme);
    const inFrame = (queries: string[]) =>
      t.page.evaluate(qs => {
        const win = document.querySelector<HTMLIFrameElement>('iframe#same')?.contentWindow;
        if (!win) throw new Error('the iframe has no window');
        return qs.map(q => win.matchMedia(q).matches);
      }, queries);
    const { chrome, ours } = await inTurn(t, async side => {
      const before = await inFrame(QUERIES);
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      const sync = await inFrame(QUERIES);
      await settle(t);
      const later = await inFrame(QUERIES);
      const fired = brief(await takeChanges(t));
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      return { before, sync, later, fired, cleared: await inFrame(QUERIES), back: brief(await takeChanges(t)) };
    });
    assert.deepEqual(chrome.later, [scheme === 'dark', scheme === 'light']);
    assert.deepEqual(chrome.sync, [scheme === 'dark', scheme === 'light']);
    assert.deepEqual(chrome.cleared, chrome.before);
    assert.deepEqual(chrome.fired, fourOf('frame-scheme', true));
    assert.deepEqual(chrome.back, fourOf('frame-scheme', false));
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});

test('a same-origin iframe made while the emulation is on matches it from the start', async () => {
  const t = await open();
  try {
    const scheme = await otherScheme(t);
    const { chrome, ours } = await inTurn(t, async side => {
      await side.send('Emulation.setEmulatedMedia', schemeEmulation(scheme));
      const inNew = await t.page.evaluate(async () => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<!doctype html><p>made under the emulation</p>';
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
        document.body.append(frame);
        await loaded;
        const win = frame.contentWindow;
        const values = win
          ? ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)'].map(q => win.matchMedia(q).matches)
          : [];
        frame.remove();
        return values;
      });
      await side.send('Emulation.setEmulatedMedia', NONE);
      await settle(t);
      return inNew;
    });
    assert.deepEqual(chrome, [scheme === 'dark', scheme === 'light']);
    assert.deepEqual(ours, chrome);
  } finally {
    await t.page.close();
  }
});
