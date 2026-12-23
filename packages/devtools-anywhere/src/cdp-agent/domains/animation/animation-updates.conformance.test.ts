import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import type { Side, TestPage } from '../../../../test-support/conformance.ts';
import { fence, onEachSide, until } from '../../../../test-support/animation-conformance.ts';

/** What an update says of the timing, the keyframes and the timeline: what makes Chrome send one. */
const seen = (a: Protocol.Animation.Animation) => ({
  playState: a.playState,
  duration: a.source?.duration,
  delay: a.source?.delay,
  endDelay: a.source?.endDelay,
  iterations: a.source?.iterations,
  easing: a.source?.easing,
  keyframes: a.source?.keyframesRule?.keyframes.map(k => `${k.offset} ${k.easing}`).join(', '),
  range: a.viewOrScrollTimeline && [a.viewOrScrollTimeline.startOffset, a.viewOrScrollTimeline.endOffset],
});

/** What the updates of the animation `name` said so far. */
const updatesOf = async (side: Side, name: string) =>
  (await side.events('Animation.animationUpdated')).filter(e => e.animation.name === name).map(e => seen(e.animation));

const start = (side: Side, name: string) =>
  until(
    async () => (await side.events('Animation.animationStarted')).find(e => e.animation.name === name),
    `the start of ${name}`
  );

/** A Web Animation of the page, `a` in the code run after. */
const WEB = (name: string, duration = 100000) =>
  `window.a = document.body.appendChild(document.createElement('div'))
     .animate([{ opacity: 0 }, { opacity: 1 }], { duration: ${duration} });
   a.id = '${name}'; `;
/** A CSS animation of the page: its element `el` and its `@keyframes` rule `rule`, in the code run after. */
const STYLE = (name: string) =>
  `window.style = document.head.appendChild(document.createElement('style'));
   style.textContent = '@keyframes ${name} { from { opacity: 0 } 50% { opacity: 0.2 } to { opacity: 1 } }'
     + ' .${name} { animation: ${name} 100s }';
   window.rule = style.sheet.cssRules[0];
   window.el = document.body.appendChild(Object.assign(document.createElement('div'), { className: '${name}' })); `;
/** A scroller and its animation, on `timeline`. */
const SCROLL = (name: string, timeline: string) =>
  `window.sc = document.body.appendChild(document.createElement('div'));
   sc.style.cssText = 'height: 100px; overflow: scroll';
   window.el = sc.appendChild(document.createElement('div'));
   el.style.height = '1000px';
   window.a = el.animate({ opacity: [0, 1] }, { timeline: ${timeline} });
   a.id = '${name}'; `;

describe('Animation, updates', () => {
  /** Makes each animation, then runs its change; the updates of it that brings on each side. */
  const changes = (list: [name: string, make: (name: string) => string, change: string][]) =>
    onEachSide(async (t, side) => {
      const out: Record<string, unknown[]> = {};
      for (const [title, make, change] of list) {
        const name = title.replaceAll(' ', '-');
        await t.page.evaluate(`(async () => { ${make(name)} })()`);
        await start(side, name);
        await fence(t, side);
        await side.clear();
        await t.page.evaluate(`(async () => { ${change} })()`);
        await fence(t, side);
        out[title] = await updatesOf(side, name);
      }
      return out;
    });
  /** How many updates each change brought. */
  const counts = (updates: Record<string, unknown[]>) =>
    Object.fromEntries(Object.entries(updates).map(([title, list]) => [title, list.length]));

  test("a script's change to the timing, the keyframes or the effect, as in Chrome", async () => {
    const effect = (duration: number) =>
      `a.effect = new KeyframeEffect(a.effect.target, [{ opacity: 0 }, { opacity: 1 }], ${duration})`;
    const ended = (name: string) => `${WEB(name, 50)} await a.finished;`;
    const [chrome, ours] = await changes([
      ['duration', WEB, 'a.effect.updateTiming({ duration: 50000 })'],
      ['same duration', WEB, 'a.effect.updateTiming({ duration: 100000 })'],
      ['delay', WEB, 'a.effect.updateTiming({ delay: -10 })'],
      ['end delay', WEB, 'a.effect.updateTiming({ endDelay: 10 })'],
      ['iterations', WEB, 'a.effect.updateTiming({ iterations: Infinity })'],
      ['easing', WEB, "a.effect.updateTiming({ easing: 'ease-in' })"],
      ['direction', WEB, "a.effect.updateTiming({ direction: 'reverse' })"],
      ['fill', WEB, "a.effect.updateTiming({ fill: 'both' })"],
      ['iteration start', WEB, 'a.effect.updateTiming({ iterationStart: 0.5 })'],
      ['keyframe values', WEB, 'a.effect.setKeyframes([{ opacity: 0.5 }, { opacity: 0.7 }])'],
      ['keyframe easing', WEB, "a.effect.setKeyframes([{ opacity: 0, easing: 'ease-in' }, { opacity: 1 }])"],
      ['keyframe offset', WEB, 'a.effect.setKeyframes([{ opacity: 0, offset: 0.2 }, { opacity: 1 }])'],
      ['keyframe offset not round', WEB, 'a.effect.setKeyframes([{ opacity: 0, offset: 1 / 3 }, { opacity: 1 }])'],
      ['another effect', WEB, effect(200000)],
      ['an effect like it', WEB, effect(100000)],
      ['another effect then changed', WEB, `${effect(100000)}; a.effect.updateTiming({ duration: 70000 })`],
      ['no effect', WEB, 'a.effect = null'],
      ['changed and back', WEB, 'for (const duration of [50000, 100000]) a.effect.updateTiming({ duration })'],
      ['ended made longer', ended, 'a.effect.updateTiming({ duration: 100000 })'],
      ['ended made shorter', ended, 'a.effect.updateTiming({ duration: 20 })'],
      ['ended keyframes', ended, "a.effect.setKeyframes([{ opacity: 0, easing: 'ease-in' }, { opacity: 1 }])"],
      ['ended effect', ended, effect(20)],
      [
        'in an iframe',
        name => `const frame = document.body.appendChild(document.createElement('iframe'));
          window.a = frame.contentDocument.body.animate({ opacity: [0, 1] }, 100000); a.id = '${name}';`,
        'a.effect.updateTiming({ duration: 50000 })',
      ],
    ]);
    assert.deepEqual(counts(chrome), {
      duration: 1,
      'same duration': 0,
      delay: 1,
      'end delay': 1,
      iterations: 1,
      easing: 1,
      direction: 0,
      fill: 0,
      'iteration start': 0,
      'keyframe values': 0,
      'keyframe easing': 1,
      'keyframe offset': 1,
      'keyframe offset not round': 1,
      'another effect': 1,
      'an effect like it': 0,
      'another effect then changed': 1,
      'no effect': 0,
      'changed and back': 0,
      'ended made longer': 1,
      'ended made shorter': 1,
      'ended keyframes': 1,
      'ended effect': 1,
      'in an iframe': 1,
    });
    assert.deepEqual(ours, chrome);
  });

  test('a change by a style sheet or a layout, as in Chrome', async () => {
    const [chrome, ours] = await changes([
      ['duration', STYLE, "el.style.animationDuration = '50s'"],
      ['duration by a rule', STYLE, "style.sheet.cssRules[1].style.animationDuration = '50s'"],
      ['delay', STYLE, "el.style.animationDelay = '-1s'"],
      ['iterations', STYLE, "el.style.animationIterationCount = '3'"],
      ['direction', STYLE, "el.style.animationDirection = 'reverse'"],
      ['timing function', STYLE, "el.style.animationTimingFunction = 'linear'"],
      ['keyframe offset', STYLE, "rule.cssRules[1].keyText = '30%'"],
      ['keyframe easing', STYLE, "rule.cssRules[1].style.animationTimingFunction = 'linear'"],
      ['keyframe value', STYLE, "rule.cssRules[1].style.opacity = '0.9'"],
      ['scroll range', name => SCROLL(name, 'new ScrollTimeline({ source: sc })'), "el.style.height = '2000px'"],
      ['scroller', name => SCROLL(name, 'new ScrollTimeline({ source: sc })'), "sc.style.height = '200px'"],
      ['view range', name => SCROLL(name, 'new ViewTimeline({ subject: el })'), "el.style.height = '2000px'"],
      ['range start', name => SCROLL(name, 'new ViewTimeline({ subject: el })'), "a.rangeStart = 'cover 20%'"],
      ['scrolled', name => SCROLL(name, 'new ScrollTimeline({ source: sc })'), 'sc.scrollTop = 300'],
    ]);
    assert.deepEqual(counts(chrome), {
      duration: 1,
      'duration by a rule': 1,
      delay: 1,
      iterations: 1,
      direction: 0,
      'timing function': 1,
      'keyframe offset': 1,
      'keyframe easing': 1,
      'keyframe value': 0,
      'scroll range': 1,
      scroller: 1,
      'view range': 1,
      'range start': 1,
      scrolled: 0,
    });
    assert.deepEqual(ours, chrome);
  });

  test('another number of keyframes: one update (Chrome: one every 50ms from then on)', async () => {
    const [chrome, ours] = await changes([
      ['keyframes', WEB, 'a.effect.setKeyframes([{ opacity: 0 }, { opacity: 0.3 }, { opacity: 1 }])'],
    ]);
    const [first, ...more] = chrome['keyframes'] ?? [];
    assert.ok(first, 'Chrome reports it');
    for (const update of more) assert.deepEqual(update, first);
    assert.deepEqual(ours['keyframes'], [first]);
  });

  test('a change to the keyframes of one of many CSS animations, as in Chrome', async () => {
    // More than are compared in one frame.
    const [chrome, ours] = await onEachSide(async (t, side) => {
      await t.page.evaluate(() => {
        const frames = Array.from({ length: 21 }, (_, i) => `${i * 5}% { opacity: ${i / 20}; width: ${i}px }`);
        document.head.appendChild(document.createElement('style')).textContent =
          `@keyframes many { ${frames.join(' ')} } .many { animation: many 100s }`;
        for (let i = 0; i < 300; i++) document.body.appendChild(document.createElement('div')).className = 'many';
      });
      await until(
        async () => (await side.events('Animation.animationStarted')).length >= 300 || undefined,
        'the 300 starts'
      );
      await side.clear();
      await t.page.evaluate(() => {
        const last = document.body.lastElementChild;
        if (last instanceof HTMLElement) last.style.animationTimingFunction = 'linear';
      });
      await until(async () => (await updatesOf(side, 'many'))[0], 'the update');
      await fence(t, side);
      return updatesOf(side, 'many');
    });
    assert.equal(chrome.length, 1);
    assert.deepEqual(ours, chrome);
  });

  /**
   * Makes an animation, then in one task of the page changes its start time and duration, and at a
   * later frame, the first change taken, runs `then`. Chrome sends the update 50ms after the first
   * change: whether `then` came before that is told by the page's clock, and where a slow machine was
   * later, the whole is done again with another animation. Returns the animation's name.
   */
  const within = async (t: TestPage, side: Side, then: string): Promise<string> => {
    for (let i = 0; i < 40; i++) {
      const name = `within${i}`;
      await t.page.evaluate(WEB(name));
      await start(side, name);
      await fence(t, side);
      await side.clear();
      const elapsed = await t.page.evaluate(`(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const before = performance.now();
        a.startTime -= 1000;
        a.effect.updateTiming({ duration: 50000 });
        await frame();
        ${then};
        // Taken by the next frame.
        await frame();
        return performance.now() - before;
      })()`);
      if (Number(elapsed) < 50) return name;
    }
    throw new Error('no two frames within 50ms');
  };

  test('changes within 50ms are one update, later ones another, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      const name = await within(t, side, 'a.effect.updateTiming({ delay: 5 })');
      await fence(t, side);
      const together = await updatesOf(side, name);
      // Once the update is out, the next change has one of its own.
      await t.page.evaluate('a.effect.updateTiming({ delay: 6 })');
      await fence(t, side);
      return { together, later: (await updatesOf(side, name)).slice(together.length) };
    });
    assert.deepEqual(
      chrome.together.map(u => [u.duration, u.delay]),
      [[50000, 5]]
    );
    assert.deepEqual(
      chrome.later.map(u => [u.duration, u.delay]),
      [[50000, 6]]
    );
    assert.deepEqual(ours, chrome);
  });

  test('an animation paused or cancelled before its update is sent gets none, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      const out: Record<string, unknown> = {};
      for (const then of ['pause', 'cancel']) {
        const name = await within(t, side, `a.${then}()`);
        const canceled = (await until(async () => (await side.events('Animation.animationCanceled'))[0], 'the cancel'))
          .id;
        await fence(t, side);
        const dropped = await updatesOf(side, name);
        await t.page.evaluate('a.play()');
        await fence(t, side);
        out[then] = { canceled: !!canceled, dropped, played: await updatesOf(side, name) };
      }
      return out;
    });
    const played = [
      {
        playState: 'running',
        duration: 50000,
        delay: 0,
        endDelay: 0,
        iterations: 1,
        easing: 'linear',
        keyframes: '0% linear, 100% linear',
        range: undefined,
      },
    ];
    const expected = { canceled: true, dropped: [], played };
    assert.deepEqual(chrome, { pause: expected, cancel: expected });
    assert.deepEqual(ours, chrome);
  });

  test('an update not sent yet when the domain is disabled is dropped, as in Chrome', async () => {
    const [chrome, ours] = await onEachSide(async (t, side) => {
      const name = await within(t, side, '');
      await side.send('Animation.disable');
      await side.clear();
      await side.send('Animation.enable');
      const { duration } = seen((await start(side, name)).animation);
      // The fence's own update is posted, and so sent, after the one that was dropped.
      await fence(t, side);
      return { duration, updates: await updatesOf(side, name) };
    });
    assert.deepEqual(chrome, { duration: 50000, updates: [] });
    assert.deepEqual(ours, chrome);
  });
});
