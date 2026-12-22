import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from '../../../../test-support/conformance.ts';
import {
  EVENTS,
  env,
  until,
  fence,
  aFramePast,
  reports,
  onEachSide,
} from '../../../../test-support/animation-conformance.ts';

describe('Animation, beyond getAnimations()', () => {
  test('animations without a target, out of the document, or over at once are announced, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        document.body.appendChild(document.createElement('div')).animate({ opacity: [0, 1] }, 0).id = 'zero';
        const loose = new Animation(new KeyframeEffect(null, { opacity: [0, 1] }, 10000));
        loose.id = 'loose';
        loose.play();
        document.createElement('div').animate({ opacity: [0, 1] }, 10000).id = 'detached';
        new Animation(null).id = 'unplayed';
      });
      await fence(t, side);
      return reports(side);
    });
    // Chrome's own reports first: both sides reporting nothing would compare equal.
    for (const name of ['loose', 'detached'])
      assert.ok(
        chrome.some(r => r.startsWith('Started ') && r.split(' ')[2] === name),
        `Chrome announces ${name}: ${JSON.stringify(chrome)}`
      );
    assert.deepEqual(ours, chrome);
  });

  test('an animation cancelled before it started is reported cancelled, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() =>
        document.body
          .appendChild(document.createElement('div'))
          .animate({ opacity: [0, 1] }, 1000)
          .cancel()
      );
      await fence(t, side);
      const sameTask = await reports(side);
      await t.page.evaluate(
        () =>
          new Promise(resolve => {
            const div = document.body.appendChild(document.createElement('div'));
            const animation = div.animate({ opacity: [0, 1] }, 1000);
            requestAnimationFrame(() => resolve(animation.cancel()));
          })
      );
      await fence(t, side);
      // Cancelled in a task between animate() and the next frame, Chrome reports a start too, while
      // still pending, which the page cannot tell apart from a cancel in that frame: not compared.
      return { sameTask, nextFrame: await reports(side) };
    });
    assert.ok(
      chrome.sameTask.some(r => r.startsWith('Canceled ')),
      `same task: ${JSON.stringify(chrome.sameTask)}`
    );
    assert.ok(
      chrome.nextFrame.some(r => r.startsWith('Canceled ')),
      `next frame: ${JSON.stringify(chrome.nextFrame)}`
    );
    assert.deepEqual(ours, chrome);
  });

  test('an animation played again after a cancel or its end keeps its id, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const div = document.body.appendChild(document.createElement('div'));
        const animation = div.animate({ opacity: [0, 1] }, 100);
        animation.id = 'again';
        Reflect.set(window, '__again', animation);
      });
      // Run to its end, which is reported or not by the time a fence is.
      const ended = () => t.page.evaluate(() => (Reflect.get(window, '__again') as Animation).finished.then(() => {}));
      await ended();
      await fence(t, side);
      const finished = await reports(side);
      const found = await side.send('Animation.getCurrentTime', { id: '1' }).then(
        () => 'found',
        () => 'missing'
      );
      await t.page.evaluate(() => (Reflect.get(window, '__again') as Animation).play());
      await ended();
      await fence(t, side);
      const replayed = await reports(side);
      await t.page.evaluate(() => (Reflect.get(window, '__again') as Animation).cancel());
      await fence(t, side);
      const canceled = await reports(side);
      await t.page.evaluate(() => (Reflect.get(window, '__again') as Animation).play());
      await ended();
      await fence(t, side);
      return { finished, found, replayed, canceled, again: await reports(side) };
    });
    assert.ok(
      chrome.finished.some(r => r.startsWith('Started ') && r.split(' ')[2] === 'again'),
      `finished: ${JSON.stringify(chrome.finished)}`
    );
    assert.equal(chrome.found, 'found');
    assert.ok(chrome.replayed.length > 0, 'Chrome reports the replay');
    assert.ok(
      chrome.canceled.some(r => r.startsWith('Canceled ')),
      `canceled: ${JSON.stringify(chrome.canceled)}`
    );
    assert.ok(chrome.again.length > 0, 'Chrome reports the second replay');
    assert.deepEqual(ours, chrome);
  });

  test('an ended animation without a target run again by reverse() or a new time is reported, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(async () => {
        const loose = new Animation(new KeyframeEffect(null, { opacity: [0, 1] }, 100));
        loose.id = 'rerun';
        Reflect.set(window, '__rerun', loose);
        loose.play();
        await loose.finished;
      });
      const id = (
        await until(
          async () => (await side.events('Animation.animationStarted')).find(e => e.animation.name === 'rerun'),
          'the start'
        )
      ).animation.id;
      await fence(t, side);
      // Its own reports, by kind, without the fence's.
      const own = async () => (await reports(side)).filter(r => r.split(' ')[1] === id).map(r => r.split(' ')[0]);
      await own();
      const steps: Record<string, (string | undefined)[]> = {};
      // Run to its end by its play state, not `finished`: under load Chrome left the promise of the
      // new time unsettled (and the time running on past 0), while its play state said finished.
      const ended = 'while (__rerun.playState !== "finished") await new Promise(r => requestAnimationFrame(r))';
      for (const [name, code] of [
        ['reversed', '__rerun.reverse()'],
        ['moved', '__rerun.currentTime = 50'],
      ] as const) {
        await t.page.evaluate(`(async () => { ${code}; ${ended} })()`);
        await fence(t, side);
        steps[name] = await own();
      }
      return steps;
    });
    assert.ok(chrome['reversed']?.length, 'Chrome reports the reverse');
    assert.deepEqual(ours, chrome);
  });

  test("the page's own playback rate is reported, and kept after disable, as in Chrome", async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const div = document.body.appendChild(document.createElement('div'));
        Reflect.set(window, '__rate', div.animate({ opacity: [0, 1] }, 10000));
      });
      await fence(t, side);
      await side.clear();
      await t.page.evaluate(() => (Reflect.get(window, '__rate') as Animation).reverse());
      // Under load Chrome reported the reverse after 200 ms (1 run in 24): waited for, then a fence.
      await until(async () => (await side.events('Animation.animationUpdated'))[0], 'the reverse');
      await fence(t, side);
      const reversed = (await side.events('Animation.animationUpdated'))
        .filter(e => !e.animation.name.startsWith('fence'))
        .map(e => e.animation.playbackRate);
      await side.send('Animation.setPlaybackRate', { playbackRate: 0.5 });
      await t.page.evaluate(() => ((Reflect.get(window, '__rate') as Animation).playbackRate = 2));
      await fence(t, side);
      await side.send('Animation.disable');
      const after = await t.page.evaluate(() => (Reflect.get(window, '__rate') as Animation).playbackRate);
      return { reversed, after };
    });
    assert.deepEqual(chrome, { reversed: [-1], after: 2 });
    assert.deepEqual(ours, chrome);
  });

  test('disable gives a cancelled animation its own rate back, as in Chrome', async () => {
    // Chrome sets the rate on the timeline, not on the animation: the page reads its own throughout.
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const div = document.body.appendChild(document.createElement('div'));
        Reflect.set(window, '__cancel', div.animate({ opacity: [0, 1] }, 10000));
      });
      await fence(t, side);
      await side.send('Animation.setPlaybackRate', { playbackRate: 0.5 });
      await t.page.evaluate(() => (Reflect.get(window, '__cancel') as Animation).cancel());
      await fence(t, side);
      await side.send('Animation.disable');
      return t.page.evaluate(() => (Reflect.get(window, '__cancel') as Animation).playbackRate);
    });
    assert.equal(chrome, 1);
    assert.equal(ours, chrome);
  });

  test('seeking plays a finished animation and stops at the end of the effect, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const add = (id: string, timing: KeyframeAnimationOptions) => {
          const div = document.body.appendChild(document.createElement('div'));
          Reflect.set(window, `__${id}`, div.animate({ opacity: [0, 1] }, timing));
        };
        add('ended', { duration: 100 });
        add('long', { duration: 1000, delay: 100, endDelay: 50 });
      });
      const state = (id: string) =>
        t.page.evaluate(n => {
          const animation = Reflect.get(window, n) as Animation;
          return [animation.playState, Math.round(Number(animation.currentTime))];
        }, `__${id}`);
      await until(async () => (await side.events('Animation.animationStarted'))[1], 'both starts');
      await t.page.evaluate(() => (Reflect.get(window, '__ended') as Animation).finished.then(() => undefined));
      // Chrome takes `currentTimes` as seconds (see above): only times past the end compare.
      await side.send('Animation.seekAnimations', { animations: ['1'], currentTimes: [1e6] });
      const ended = await state('ended');
      await side.send('Animation.seekAnimations', { animations: ['2'], currentTimes: [1e6] });
      // Seeked while it still runs, Chrome at times reads it a frame past its end (1167 for 1150,
      // about 1 run in 20 under load): a frame's slack.
      const [playState, time] = await state('long');
      const long = [playState, aFramePast(Number(time), 1150, side === t.chrome)];
      // Paused for good: one still pending pause takes the time of the frame it is paused in.
      await t.page.evaluate(() => {
        const animation = Reflect.get(window, '__long') as Animation;
        animation.pause();
        return animation.ready.then(() => undefined);
      });
      await side.send('Animation.seekAnimations', { animations: ['2'], currentTimes: [1e6] });
      return { ended, long, paused: await state('long') };
    });
    assert.deepEqual(chrome, { ended: ['finished', 100], long: ['finished', 1150], paused: ['paused', 1150] });
    assert.deepEqual(ours, chrome);
  });

  test("a rate the page set that is still pending survives the panel's rate, as in Chrome", async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const div = document.body.appendChild(document.createElement('div'));
        Reflect.set(window, '__pending', div.animate({ opacity: [0, 1] }, 10000));
      });
      // No fence before the rate is taken: its own animation moves the frame the reverse is taken in.
      await until(async () => (await side.events('Animation.animationStarted'))[0], 'the start');
      // Far enough from its start to run back for a while.
      await until(async () => {
        const time = await t.page.evaluate(() => Number((Reflect.get(window, '__pending') as Animation).currentTime));
        return time >= 200 ? time : undefined;
      }, 'the animation to be 200ms in');
      await side.clear();
      // The rate is set while the reverse is pending, in the same frame as a rule (not guaranteed).
      await t.page.evaluate(() => (Reflect.get(window, '__pending') as Animation).updatePlaybackRate(-2));
      await side.send('Animation.setPlaybackRate', { playbackRate: 0.5 });
      const updates = async () =>
        (await side.events('Animation.animationUpdated')).filter(e => !e.animation.name.startsWith('fence'));
      await until(async () => (await updates())[0], 'an update');
      // Then the last of them: none is still to come after a fence.
      await fence(t, side);
      const reported = (await updates()).map(e => e.animation.playbackRate);
      await side.send('Animation.disable');
      const after = await t.page.evaluate(() => (Reflect.get(window, '__pending') as Animation).playbackRate);
      return { reported: reported.at(-1), after };
    });
    assert.deepEqual(chrome, { reported: -2, after: -2 });
    assert.deepEqual(ours, chrome);
  });

  test("the page's change to a start time is reported though the panel changes the animation in that frame, as in Chrome", async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const div = document.body.appendChild(document.createElement('div'));
        Reflect.set(window, '__moved', div.animate({ opacity: [0, 1] }, 10000));
      });
      const id = (await until(async () => (await side.events('Animation.animationStarted'))[0], 'the start')).animation
        .id;
      await side.clear();
      const moved = await t.page.evaluate(() => {
        const animation = Reflect.get(window, '__moved') as Animation;
        return Number((animation.startTime = Number(animation.startTime) - 1000));
      });
      await side.send('Animation.setTiming', { animationId: id, duration: 20000, delay: 0 });
      await fence(t, side);
      return (await side.events('Animation.animationUpdated'))
        .filter(e => !e.animation.name.startsWith('fence'))
        .map(({ animation }) => ({
          moved: Math.abs(animation.startTime - moved) < 1,
          duration: animation.source?.duration,
        }));
    });
    // An update is sent 50ms after a change, with the changes made meanwhile in it: one for both, or,
    // when setTiming came later than that, one for each. Either way the first has the page's change.
    // The test below makes both in one frame.
    const last = { moved: true, duration: 20000 };
    for (const [name, updates] of Object.entries({ chrome, ours }))
      assert.deepEqual(updates, updates.length === 1 ? [last] : [{ moved: true, duration: 10000 }, last], name);
  });

  test("the panel's new timing is reported with an update once the animation runs, as in Chrome", async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const add = (id: string, duration: number) => {
          const animation = document.body
            .appendChild(document.createElement('div'))
            .animate({ opacity: [0, 1] }, duration);
          animation.id = id;
          Reflect.set(window, `__${id}`, animation);
        };
        add('runs', 100000);
        add('ended', 100);
      });
      const starts = await until(async () => {
        const list = await side.events('Animation.animationStarted');
        return list.length >= 2 ? list : undefined;
      }, 'the starts');
      const idOf = (name: string) => starts.find(e => e.animation.name === name)?.animation.id ?? '';
      await t.page.evaluate(() => (Reflect.get(window, '__ended') as Animation).finished.then(() => undefined));
      await fence(t, side);
      await side.clear();
      /** The timing in each update that follows `act`: a fence comes after them all. */
      const updates = async (act: () => Promise<unknown>) => {
        await act();
        await fence(t, side);
        const list = (await side.events('Animation.animationUpdated'))
          .filter(e => !e.animation.name.startsWith('fence'))
          .map(({ animation: a }) => [a.name, a.playState, a.source?.duration, a.source?.delay]);
        await side.clear();
        return list;
      };
      const time = (name: string, duration: number, delay: number) =>
        side.send('Animation.setTiming', { animationId: idOf(name), duration, delay });
      const pause = (paused: boolean) =>
        side.send('Animation.setPaused', { animations: [idOf('runs')], paused }).then(() =>
          // The pause or the play is taken by a later frame.
          t.page.evaluate(() => (Reflect.get(window, '__runs') as Animation).ready.then(() => undefined))
        );
      return {
        running: await updates(() => time('runs', 200000, 10)),
        same: await updates(() => time('runs', 200000, 10)),
        finished: await updates(() => time('ended', 50, 0)),
        pause: await updates(() => pause(true)),
        paused: await updates(() => time('runs', 300000, 0)),
        played: await updates(() => pause(false)),
      };
    });
    assert.deepEqual(chrome, {
      running: [['runs', 'running', 200000, 10]],
      same: [],
      finished: [['ended', 'finished', 50, 0]],
      pause: [],
      paused: [],
      played: [['runs', 'running', 300000, 0]],
    });
    assert.deepEqual(ours, chrome);
  });

  test("the page's change to a start time in the panel's frame is reported (ours, one frame)", async () => {
    assert.ok(env);
    const t = await openPage(env, [...EVENTS]);
    try {
      await t.ours.send('Animation.enable');
      const moved = await t.page.evaluate(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const div = document.body.appendChild(document.createElement('div'));
        const animation = div.animate({ opacity: [0, 1] }, 10000);
        await frame();
        await frame();
        await frame();
        const started = window.__ours.find(e => e.method === 'Animation.animationStarted');
        const id = String(Object(Object(started?.params).animation).id);
        window.__ours.length = 0;
        const moved = Number(animation.startTime) - 1000;
        animation.startTime = moved;
        await window.__session.call('Animation.setTiming', { animationId: id, duration: 20000, delay: 0 });
        return moved;
      });
      await fence(t, t.ours);
      const updates = (await t.ours.events('Animation.animationUpdated'))
        .filter(e => !e.animation.name.startsWith('fence'))
        .map(({ animation: a }) => ({
          moved: Math.abs(a.startTime - moved) < 1,
          duration: a.source?.duration,
        }));
      // One update for both changes, as Chrome's of those less than 50ms apart.
      assert.deepEqual(updates, [{ moved: true, duration: 20000 }]);
    } finally {
      await t.page.close();
    }
  });

  test('a pending animation gets its own rate back though the domain is enabled again (ours)', async () => {
    assert.ok(env);
    const t = await openPage(env, [...EVENTS]);
    try {
      const rate = await t.page.evaluate(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const call = (method: string, params = {}) => window.__session.call(method, params);
        await call('Animation.enable');
        const div = document.body.appendChild(document.createElement('div'));
        const animation = div.animate({ opacity: [0, 1] }, 10000);
        await frame();
        await frame();
        await call('Animation.setPlaybackRate', { playbackRate: 0.5 });
        // Pending until ready: disable meets it pending, and the domain is enabled again meanwhile.
        animation.updatePlaybackRate(-2);
        await call('Animation.disable');
        await call('Animation.enable');
        await call('Animation.setPlaybackRate', { playbackRate: 0.25 });
        await animation.ready;
        await frame();
        await frame();
        await call('Animation.disable');
        await frame();
        return animation.playbackRate;
      });
      assert.equal(rate, -2);
    } finally {
      await t.page.close();
    }
  });

  test('an animation a disable left pending is not taken at the slowed rate by the next session (ours)', async () => {
    assert.ok(env);
    const t = await openPage(env, [...EVENTS]);
    try {
      const rate = await t.page.evaluate(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const call = (method: string, params = {}) => window.__session.call(method, params);
        await call('Animation.enable');
        const div = document.body.appendChild(document.createElement('div'));
        const animation = div.animate({ opacity: [0, 1] }, 10000);
        await frame();
        await frame();
        await call('Animation.setPlaybackRate', { playbackRate: 0.5 });
        // Pending (a play after a pause) with the page's rate untouched; the next session tracks it
        // at once, on enable, before it is ready. finish() ends the pending play at once, but the
        // disable's callback on `ready` runs only after this task: the new session sets its rate first.
        animation.pause();
        animation.play();
        void call('Animation.disable');
        void call('Animation.enable');
        animation.finish();
        void call('Animation.setPlaybackRate', { playbackRate: 0.25 });
        await animation.ready;
        await frame();
        await frame();
        await call('Animation.disable');
        await frame();
        return animation.playbackRate;
      });
      assert.equal(rate, 1);
    } finally {
      await t.page.close();
    }
  });

  test('an animation a disable left pending and the page left alone is not reported updated by the next session (ours)', async () => {
    assert.ok(env);
    const t = await openPage(env, [...EVENTS]);
    try {
      await t.page.evaluate(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const call = (method: string, params = {}) => window.__session.call(method, params);
        await call('Animation.enable');
        const div = document.body.appendChild(document.createElement('div'));
        const animation = div.animate({ opacity: [0, 1] }, 100000);
        Reflect.set(window, '__left', animation);
        await frame();
        await frame();
        await call('Animation.setPlaybackRate', { playbackRate: 0.5 });
        // Pending (a play after a pause), the page's rate untouched: the disable gives it back once
        // it is ready, after the next session took it over.
        animation.pause();
        animation.play();
        void call('Animation.disable');
        void call('Animation.enable');
        window.__ours.length = 0;
        await animation.ready;
      });
      await fence(t, t.ours);
      const count = async (method: 'Animation.animationStarted' | 'Animation.animationUpdated') =>
        (await t.ours.events(method)).filter(e => !e.animation.name.startsWith('fence')).length;
      const kinds = {
        started: await count('Animation.animationStarted'),
        updated: await count('Animation.animationUpdated'),
      };
      await t.ours.send('Animation.disable');
      const rate = await t.page.evaluate(() => (Reflect.get(window, '__left') as Animation).playbackRate);
      assert.deepEqual({ rate, ...kinds }, { rate: 1, started: 1, updated: 0 });
    } finally {
      await t.page.close();
    }
  });

  // Not covered: once, under load (another conformance run in parallel), this sequence left the
  // page at rate 1 instead of 2. It never came back in later runs, loaded or not, and this test,
  // ordered as it is, passes either way; see the guard in animation.ts's stop().
  test('a rate the page set pending at a disable survives it and is reported by the next session (ours)', async () => {
    assert.ok(env);
    const t = await openPage(env, [...EVENTS]);
    try {
      await t.page.evaluate(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const call = (method: string, params = {}) => window.__session.call(method, params);
        await call('Animation.enable');
        const div = document.body.appendChild(document.createElement('div'));
        const animation = div.animate({ opacity: [0, 1] }, 100000);
        Reflect.set(window, '__left', animation);
        await frame();
        await frame();
        await call('Animation.setPlaybackRate', { playbackRate: 0.25 });
        await frame();
        // Disabled and enabled again while the page's new rate is pending.
        animation.updatePlaybackRate(2);
        void call('Animation.disable');
        void call('Animation.enable');
        window.__ours.length = 0;
        await animation.ready;
      });
      await fence(t, t.ours);
      const updated = (await t.ours.events('Animation.animationUpdated'))
        .filter(e => !e.animation.name.startsWith('fence'))
        .map(e => e.animation.playbackRate);
      await t.ours.send('Animation.disable');
      const rate = await t.page.evaluate(() => (Reflect.get(window, '__left') as Animation).playbackRate);
      assert.deepEqual({ rate, updated }, { rate: 2, updated: [2] });
    } finally {
      await t.page.close();
    }
  });
});
