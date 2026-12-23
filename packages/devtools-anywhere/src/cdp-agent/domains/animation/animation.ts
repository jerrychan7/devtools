import type { Protocol } from 'devtools-protocol';
import type { Context, MatchingStyle } from '../../core/context';
import { type Inspectable, isPseudoType } from '../../core/nodes/nodes';
import { windowOf } from '../../core/natives';
import { isNode, realmOf, styleOf } from '../../core/realm';
import { CdpError } from '../../core/session';
import {
  type Snapshot,
  keyframesOf,
  keyframesText,
  numberOf,
  rangeOf,
  scrollDriven,
  startOf,
  takeKeyframes,
  takeOffsets,
  takeStart,
  takeTiming,
} from './snapshot';

const NOT_FOUND = 'Could not find animation with given id';

/** What a tracked animation looked like when last reported, to tell when the page changed it. */
interface Tracked {
  id: string;
  animation: Animation;
  /** Whether `animationStarted` was sent: an animation is announced once it is no longer pending. */
  started: boolean;
  /** Its own playback rate, as the page set it, before the domain's rate (`setPlaybackRate`) is applied. */
  rate: number;
  /** `playbackRate` as last written or seen: another value is the page's doing. */
  seen: number;
  /** `CSSAnimation`, whose timing and keyframes a style changes unseen; a `CSSTransition` has no keyframes. */
  type: Protocol.Animation.Animation['type'];
  /** What was last compared, to tell a change Chrome reports with an update. */
  last: Snapshot;
  /**
   * Whether a script may have changed its timing, keyframes or effect since they were compared (the
   * probe told, or `setTiming`): compared once it runs or is finished, as in Chrome.
   */
  told: boolean;
  /** When its update was posted (see `post`), 0 while none is. */
  posted: number;
  /**
   * The state, paused or idle, last reported with `animationCanceled` (or the one it was first seen
   * in): Chrome reports one on every change of the play state to paused or idle (measured: the page
   * or the panel pausing it, the page cancelling it, pausing a finished or an idle one, cancelling a
   * paused one), none while it stays so. Null while it runs or is finished.
   */
  canceled: 'paused' | 'idle' | null;
  /** Released by the client: not reported again, nor found by id; still slowed by the domain's rate. */
  released: boolean;
  /** Whether a disable left it pending (see `owed`): a rate the page set meanwhile is reported after the start. */
  owing: boolean;
}

/**
 * Whether `value` has the getter `name` of `proto`, the brand check of a Web IDL interface. Unlike
 * `instanceof`, it holds across realms: an animation of a same-origin iframe is a `CSSAnimation` of
 * the iframe's window, not of the top page's.
 */
function hasGetter(proto: object | undefined, name: string, value: object): boolean {
  const get = proto && Object.getOwnPropertyDescriptor(proto, name)?.get;
  if (!get) return false;
  try {
    get.call(value);
    return true;
  } catch {
    return false;
  }
}

type Realm = Window & typeof globalThis;

/**
 * The window an animation belongs to, from its effect's target: an animation of a same-origin
 * iframe is a `CSSAnimation` of the iframe's window, not of the top page's. Null without a target
 * (a Web Animation the page made without one), when `hasGetter` decides instead: it is slower, as
 * it throws for every animation that is not of the interface.
 */
function realmOfAnimation(animation: Animation): Realm | null {
  const target: unknown = animation.effect ? Reflect.get(animation.effect, 'target') : null;
  return isNode(target) ? realmOf(target) : null;
}

const isCssAnimation = (a: Animation, realm: Realm | null): a is CSSAnimation =>
  realm
    ? typeof realm.CSSAnimation === 'function' && a instanceof realm.CSSAnimation
    : typeof CSSAnimation === 'function' && hasGetter(CSSAnimation.prototype, 'animationName', a);
const isCssTransition = (a: Animation, realm: Realm | null): a is CSSTransition =>
  realm
    ? typeof realm.CSSTransition === 'function' && a instanceof realm.CSSTransition
    : typeof CSSTransition === 'function' && hasGetter(CSSTransition.prototype, 'transitionProperty', a);
const isKeyframeEffect = (e: AnimationEffect | null, realm: Realm | null): e is KeyframeEffect =>
  !!e &&
  (realm
    ? typeof realm.KeyframeEffect === 'function' && e instanceof realm.KeyframeEffect
    : typeof KeyframeEffect === 'function' && hasGetter(KeyframeEffect.prototype, 'pseudoElement', e));

/** The animation's type and name, as Chrome names them. */
function kindOf(animation: Animation, realm: Realm | null): [Protocol.Animation.Animation['type'], string] {
  if (isCssAnimation(animation, realm)) return ['CSSAnimation', animation.animationName];
  if (isCssTransition(animation, realm)) return ['CSSTransition', animation.transitionProperty];
  return ['WebAnimation', animation.id];
}

const ANIMATION_LONGHANDS = [
  'animation-name',
  'animation-duration',
  'animation-timing-function',
  'animation-delay',
  'animation-iteration-count',
  'animation-direction',
  'animation-fill-mode',
  'animation-composition',
  'animation-timeline',
  'animation-range-start',
  'animation-range-end',
];
const TRANSITION_LONGHANDS = [
  'transition-property',
  'transition-duration',
  'transition-timing-function',
  'transition-delay',
  'transition-behavior',
];

/** FNV-1a, as base64 of its 4 bytes: short, and shaped like Chrome's ids. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return btoa(String.fromCharCode(h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255));
}

/**
 * The longhands Chrome's `InspectorAnimationAgent::CreateCSSId` looks up the rule of, for a CSS
 * animation; a transition's are `CSS_ID_TRANSITION` and the property it transitions.
 */
const CSS_ID_ANIMATION = [
  'animation-delay',
  'animation-direction',
  'animation-duration',
  'animation-fill-mode',
  'animation-iteration-count',
  'animation-name',
  'animation-timing-function',
];
const CSS_ID_TRANSITION = [
  'transition-delay',
  'transition-duration',
  'transition-property',
  'transition-timing-function',
];

/**
 * The style that wins `property` among `styles` (highest priority first), as Chrome's
 * `InspectorCSSAgent::FindEffectiveDeclaration` picks it: the first to declare it `!important`,
 * else the first to declare it, else the first style at all.
 */
function effectiveStyle(property: string, styles: MatchingStyle[]): MatchingStyle | undefined {
  let found: MatchingStyle | undefined;
  for (const style of styles) {
    const declared = style.declares(property);
    if (declared === 'important') return style;
    if (declared) found ??= style;
  }
  return found ?? styles[0];
}

/**
 * The `cssId` of a CSS animation or transition. The panel takes two groups of CSS animations with
 * the same ids for one, and replaces the first with the second, so without one every group of a
 * single CSS animation replaced the last. Like Chrome (`InspectorAnimationAgent::CreateCSSId`), it
 * hashes the type, the animation's `id`, and for each of its longhands (a transition's property
 * too) the style rule that wins it among those matching the element, from the CSS domain, enabled
 * or not: a declaration inline (or in a user agent or constructed sheet) counts for nothing, so
 * one rule gives one id on any element, the same declarations in another rule another, and a
 * transition into a hover state another than the one out of it, its property's value coming from
 * another rule. A pseudo-element's are the rules for it, whichever it is, though our DOM has nodes
 * for ::before, ::after and ::marker only: those of ::backdrop, ::scroll-button(…) or
 * ::view-transition-group(…), whose argument matches by name, `*` and view-transition-class, as in
 * Chrome. Without the CSS domain the pseudo-element and the computed longhands are hashed instead,
 * which tells fewer animations apart.
 */
const cssIds = new WeakMap<Animation, string>();
/** Taken when first described and kept, as in Chrome, where it does not change with the element. */
function cssIdOf(
  ctx: Context,
  animation: CSSAnimation | CSSTransition,
  effect: KeyframeEffect,
  type: 'CSSAnimation' | 'CSSTransition'
): string | undefined {
  const known = cssIds.get(animation);
  if (known) return known;
  const { target, pseudoElement } = effect;
  if (!target) return undefined;
  const pseudo = pseudoElement ? pseudoElement.replace(/^::?/, '') : null;
  const properties =
    type === 'CSSAnimation'
      ? CSS_ID_ANIMATION
      : [...CSS_ID_TRANSITION, (animation as CSSTransition).transitionProperty];
  let parts: string[] | undefined;
  if (ctx.matchingStyles) {
    try {
      const styles = ctx.matchingStyles(target, pseudo);
      parts = [type, animation.id];
      for (const property of properties) {
        const rule = effectiveStyle(property, styles)?.rule;
        if (rule) parts.push(property, rule);
      }
    } catch {
      parts = undefined;
    }
  }
  if (!parts) {
    let style: CSSStyleDeclaration;
    try {
      style = styleOf(target, pseudoElement ?? undefined);
    } catch {
      return undefined;
    }
    const longhands = type === 'CSSAnimation' ? ANIMATION_LONGHANDS : TRANSITION_LONGHANDS;
    parts = [type, pseudoElement ?? '', ...longhands.map(name => style.getPropertyValue(name))];
  }
  const id = hash(parts.join('\n'));
  cssIds.set(animation, id);
  return id;
}

/** `0.3` → `"30%"`: Blink multiplies and formats doubles as JS does, noise and all (`0.55` → `"55.00000000000001%"`). */
const percent = (offset: number) => `${offset * 100}%`;

/**
 * Who an effect animates: its element, or the pseudo-element of it the effect names. Of the other
 * pseudo-elements, Blink animates none of ::first-letter, ::first-line and ::selection (Chrome
 * announces no animation of theirs either); ::backdrop and the like, which Chrome names as nodes of
 * their own, our DOM has no node for, so their element stands in.
 */
function targetOf(ctx: Context, effect: KeyframeEffect): Inspectable | null {
  const { target, pseudoElement } = effect;
  if (!target || !pseudoElement) return target;
  const type = pseudoElement.replace(/^::?/, '');
  return isPseudoType(type) ? ctx.nodes.pseudoOf(target, type) : target;
}

/**
 * Blink's time unit of a scroll timeline, `kScrollTimelineMicrosecondsPerPixel`: Chrome reports a
 * scroll-driven animation's current time, and takes a seek, in milliseconds of 16µs per pixel of
 * the timeline's range (measured: 500px into a 2400px range is 8). Its start time and the effect's
 * timing stay in percent.
 */
const MS_PER_PX = 0.016;

/**
 * How long Chrome waits before it sends an update: what changes meanwhile is in that one update
 * (`InspectorAnimationAgent::AnimationUpdated` posts a task, `NotifyAnimationUpdated` sends it).
 */
const UPDATE_DELAY = 50;
/** After this long an update posted is taken for lost: the page cleared every timer there is. */
const UPDATE_LOST = 1000;
/**
 * The time, in ms, a frame spends on comparing the keyframes of CSS animations, which a style sheet
 * changes without the page being told: `getKeyframes()` takes 3 to 6µs each (measured), and more with
 * more keyframes. The next frame goes on where this one stopped, so with many of them a change is
 * seen some frames late.
 */
const KEYFRAMES_BUDGET = 0.5;

/** The scroll or view timeline driving an animation, as Chrome reports it; undefined for any other. */
function timelineOf(ctx: Context, animation: Animation): Protocol.Animation.ViewOrScrollTimeline | undefined {
  const range = rangeOf(animation.timeline);
  if (!range) return undefined;
  const { source, subject } = range;
  const result: Protocol.Animation.ViewOrScrollTimeline = {
    // Chrome names the document for the root scroller (measured), as the panel scrolls it.
    sourceNodeId: ctx.nodes.backendIdOf(
      source === source.ownerDocument.scrollingElement ? source.ownerDocument : source
    ),
    startOffset: range.start,
    endOffset: range.end,
    axis: range.horizontal ? 'horizontal' : 'vertical',
  };
  if (subject) result.subjectNodeId = ctx.nodes.backendIdOf(subject);
  return result;
}

/** Whether it is paused (pending a pause too) or idle, the states Chrome reports with a cancel. */
function pausedOrIdle(animation: Animation): 'paused' | 'idle' | null {
  const state = animation.playState;
  return state === 'paused' || state === 'idle' ? state : null;
}

/**
 * What a disable left of an animation pending then (see `stop`), across sessions: the page's own
 * rate, and the `playbackRate` last seen. A session enabled again before it is restored takes the
 * own rate from here, not the slowed `playbackRate`; one enabled after the page changed the rate
 * meanwhile compares with `seen` and reports the change, as Chrome does with an update.
 */
const owed = new WeakMap<Animation, { own: number; seen: number }>();

/**
 * Animation: the Animations panel, from `getAnimations()` of each document in the page, which has
 * the CSS animations and transitions and those of the Web Animations API. The page has no event for
 * an animation starting, so the documents are looked at on every frame while the domain is enabled.
 * The probe tells of those made with `animate()` or `new Animation()` too, which getAnimations()
 * misses when they have no target, one out of the document, or end before the next frame.
 *
 * The playback rate Chrome sets on the documents' timelines is set on each animation instead, so
 * the page reads the product of its own rate and the panel's in `playbackRate`; what the panel is
 * told is the animation's own.
 */
export function registerAnimation(ctx: Context) {
  const { session } = ctx;
  /** The animations that change on their own (running, paused, pending): looked at every frame. */
  const awake = new Map<string, Tracked>();
  /**
   * The finished, cancelled and released ones, kept only while the page keeps them: a page that runs
   * for long makes and drops animations without end. Still found by id, as in Chrome, and woken when
   * the page plays them again (back in `getAnimations()`, or through the probe's `play()` hook).
   * Chrome keeps every one until disable: here one the page dropped, and the garbage collector took,
   * is no longer found by id (Could not find animation, as for a released one): a trade, so that
   * the domain does not keep alive every animation and target a long-running page ever made.
   */
  const asleep = new Map<string, WeakRef<Tracked>>();
  const collected = new FinalizationRegistry<string>(id => {
    if (!asleep.get(id)?.deref()) asleep.delete(id);
  });
  /** By the animation, and by its effect, of which the probe tells when a script changes it. */
  let tracked = new WeakMap<Animation | AnimationEffect, Tracked>();
  let seq = 0;
  let rate = 1;
  let frame = 0;
  let stopAnimations: (() => void) | null = null;

  // The browser's own play(), pause() and accessors, as the probe took them before the page's
  // hooks: the page sees none of the domain's changes, as in Chrome, nor can it change them. The
  // page's ones without them (an older probe).
  const natives = ctx.probe.animation;
  const play = (a: Animation) => (natives ? Reflect.apply(natives.play, a, []) : a.play());
  const pause = (a: Animation) => (natives ? Reflect.apply(natives.pause, a, []) : a.pause());
  const rateOf = (a: Animation): number =>
    natives?.rate?.get ? Number(Reflect.apply(natives.rate.get, a, [])) : a.playbackRate;
  const setRateOf = (a: Animation, value: number) => {
    if (natives?.rate?.set) Reflect.apply(natives.rate.set, a, [value]);
    else a.playbackRate = value;
  };
  const seek = (a: Animation, value: CSSNumberish) => {
    if (natives?.time?.set) Reflect.apply(natives.time.set, a, [value]);
    else a.currentTime = value;
  };

  /** The current time Chrome reports: in its scroll-timeline milliseconds for a scroll-driven one. */
  const current = (t: Tracked, timeline = timelineOf(ctx, t.animation)) => {
    const value = numberOf(t.animation.currentTime) ?? 0;
    return timeline ? (value / 100) * ((timeline.endOffset ?? 0) - (timeline.startOffset ?? 0)) * MS_PER_PX : value;
  };

  /**
   * What `getCurrentTime` answers, as Chrome does (measured): null for an idle one, though the
   * protocol has a number; for one that runs or is finished, the time of its timeline since its
   * start time, which goes on past the end (400 for a finished animation of 100ms started 400ms
   * ago) and leaves out its own rate (-4683 where the page reads 9366 at a rate of -2), the
   * documents' rate (the domain's, here on the animation) in. A paused one's current time, and a
   * scroll-driven one's (see `current`), as reported in its events.
   */
  const timeOf = (t: Tracked): number | null => {
    const { animation } = t;
    if (animation.playState === 'idle') return null;
    const start = startOf(animation);
    const now = animation.timeline?.currentTime;
    if (animation.playState === 'paused' || start === null || typeof now !== 'number' || scrollDriven(animation))
      return current(t);
    return (now - start) * rate;
  };

  const describe = (t: Tracked): Protocol.Animation.Animation => {
    const { animation } = t;
    const realm = realmOfAnimation(animation);
    const [type, name] = kindOf(animation, realm);
    const timeline = timelineOf(ctx, animation);
    const result: Protocol.Animation.Animation = {
      id: t.id,
      name,
      pausedState: animation.playState === 'paused',
      playState: animation.playState,
      playbackRate: t.rate,
      startTime: numberOf(animation.startTime) ?? 0,
      // Chrome's `animationStarted` has the current time when the start time is set: about 0 (0 for
      // a CSS animation of the top document, -0.09 for a delayed Web Animation, a frame, 16.7, in
      // an iframe), not always 0. The page is looked at a frame later, so ours is a frame on. Left
      // so: it is the animation's real time, and faking 0 would be wrong for one running before enable.
      currentTime: current(t, timeline),
      type,
    };
    const effect = animation.effect;
    if (isKeyframeEffect(effect, realm)) {
      if (type !== 'WebAnimation') {
        const cssId = cssIdOf(ctx, animation as CSSAnimation | CSSTransition, effect, type);
        if (cssId) result.cssId = cssId;
      }
      const timing = effect.getComputedTiming();
      const source: Protocol.Animation.AnimationEffect = {
        delay: numberOf(timing.delay) ?? 0,
        endDelay: numberOf(timing.endDelay) ?? 0,
        iterationStart: timing.iterationStart ?? 0,
        duration: numberOf(timing.duration) ?? 0,
        direction: timing.direction ?? 'normal',
        fill: timing.fill ?? 'none',
        easing: timing.easing ?? 'linear',
      };
      // Infinite iterations are left out, as in Chrome.
      if (timing.iterations !== undefined && Number.isFinite(timing.iterations)) source.iterations = timing.iterations;
      const target = targetOf(ctx, effect);
      if (target) source.backendNodeId = ctx.nodes.backendIdOf(target);
      // A transition's keyframes are not a rule, and Chrome sends none.
      if (type !== 'CSSTransition') {
        const keyframes = keyframesOf(effect, type === 'CSSAnimation');
        // Reported with this: no change to report later.
        t.last.keyframes = keyframesText(keyframes);
        source.keyframesRule = {
          keyframes: keyframes.map(k => ({ offset: percent(k.computedOffset), easing: k.easing ?? 'linear' })),
        };
      }
      result.source = source;
    }
    if (timeline) result.viewOrScrollTimeline = timeline;
    return result;
  };

  const documents = () => Array.from(ctx.frames, f => f.document);

  /**
   * A document's `getAnimations()` leaves out the animations in its shadow trees, which Chrome's
   * panel shows; the shared tracker lists those while the domain is enabled.
   */
  let stopShadowRoots: (() => void) | null = null;

  const sleep = (t: Tracked) => {
    awake.delete(t.id);
    asleep.set(t.id, new WeakRef(t));
  };
  const wake = (t: Tracked) => {
    if (t.released || awake.has(t.id)) return;
    asleep.delete(t.id);
    awake.set(t.id, t);
  };
  /** Every tracked animation still in the page; a copy, so that they can move while it is gone through. */
  const all = (): Tracked[] => {
    const list = [...awake.values()];
    for (const ref of asleep.values()) {
      const t = ref.deref();
      if (t) list.push(t);
    }
    return list;
  };

  /**
   * Starts tracking an animation, or wakes one the page plays again or cancels: any the probe tells
   * of, which the next frame lets sleep again if it has still ended. Without the probe's hooks (an
   * older probe), a finished one cancelled, or one out of getAnimations() played again, goes unseen.
   */
  const track = (animation: Animation, told = false) => {
    const known = tracked.get(animation);
    // It may have been given another effect.
    if (told && animation.effect && known) tracked.set(animation.effect, known);
    // Cancelled or paused before it started, Chrome reports a start (running, at 0) before the
    // cancel only when a frame's animation update ran since the animation was made; one cancelled
    // in the page's rAF callbacks of that frame gets none (measured, both timed in the page with
    // performance.now()). None is sent here: our frame loop is a rAF callback of the same frame as
    // the page's, and ahead of them, so seeing the animation there does not tell a cancel in the
    // page's callbacks from one in a later task. Telling them apart would need the probe to wrap
    // the page's requestAnimationFrame, for this one event. So where a frame came before a timer
    // that cancels it, Chrome sends a start that is missing here.
    if (known) {
      // Finished ones with `fill: forwards` stay in getAnimations(): only one that runs again wakes.
      if (told) known.told = true;
      if (told || (animation.playState !== 'finished' && animation.playState !== 'idle')) wake(known);
      return;
    }
    const t: Tracked = {
      id: String(++seq),
      animation,
      started: false,
      rate: owed.get(animation)?.own ?? rateOf(animation),
      seen: 0,
      type: kindOf(animation, realmOfAnimation(animation))[0],
      last: { start: null, timing: null, keyframes: '', offsets: '' },
      told: false,
      posted: 0,
      // Chrome reports a cancel on the change to idle or paused: one made idle (`new Animation()`)
      // never had it, nor one already paused when first seen.
      canceled: pausedOrIdle(animation),
      released: false,
      owing: owed.has(animation),
    };
    tracked.set(animation, t);
    if (animation.effect) tracked.set(animation.effect, t);
    collected.register(t, t.id);
    awake.set(t.id, t);
    // The slowed rate a disable left is no change of the page's; one the page set since is.
    t.seen = owed.get(animation)?.seen ?? rateOf(animation);
    owed.delete(animation);
    syncRate(t);
    session.emit('Animation.animationCreated', { id: t.id });
  };

  /** What the probe tells of: an animation, or the effect of one, whose timing or keyframes a script changed. */
  const tell = (changed: Animation | AnimationEffect) => {
    if (!('getComputedTiming' in changed)) {
      track(changed, true);
      return;
    }
    const t = tracked.get(changed);
    if (t) track(t.animation, true);
  };

  /**
   * Takes a playback rate other than the one last written or seen as the page's, and applies the
   * domain's to it; whether the page changed it. `reverse()` negates the rate it reads, the
   * domain's included; any other value is one the page set (one equal to the negated rate is taken
   * for `reverse()` as well).
   *
   * Not while pending: a rate the page set with `reverse()` or `updatePlaybackRate()` is pending
   * until the animation is ready, `playbackRate` still reads the old one, and writing it would drop
   * the page's. The domain's rate is applied once the animation is ready, a frame late at most.
   */
  const syncRate = (t: Tracked): boolean => {
    const { animation } = t;
    if (animation.pending) return false;
    const now = rateOf(animation);
    const changed = now !== t.seen;
    if (changed) t.rate = now === -t.seen ? -t.rate : now;
    // The domain's rate is that of the documents' timelines in Chrome: a scroll-driven animation
    // keeps its own (measured: its playbackRate stays 1 at a panel rate of 0.5).
    const wanted = scrollDriven(animation) ? t.rate : t.rate * rate;
    if (now !== wanted) {
      // The start time this moves is the domain's doing, not the page's.
      const known = startOf(animation) === t.last.start;
      setRateOf(animation, wanted);
      if (known) t.last.start = startOf(animation) ?? t.last.start;
    }
    t.seen = rateOf(animation);
    return changed;
  };

  /** The updates one timer sends, those posted by one look at the animations; null for none yet. */
  let batch: Tracked[] | null = null;

  /**
   * Has an update sent 50ms from now, unless one is on its way, which will have the change in it, as
   * in Chrome. Also as there, the start and the cancel are sent at once, and the update is dropped if
   * the animation is paused or idle by then (`send`), or released, or the domain disabled.
   */
  const post = (t: Tracked) => {
    const now = windowOf().now();
    if (t.posted && now - t.posted < UPDATE_LOST) return;
    t.posted = now;
    if (batch) {
      batch.push(t);
      return;
    }
    const list = (batch = [t]);
    Reflect.apply(windowOf().timeout, globalThis, [
      () => {
        if (batch === list) batch = null;
        list.forEach(send);
      },
      UPDATE_DELAY,
    ]);
  };

  const send = (t: Tracked) => {
    if (!t.posted) return;
    // What changed since the last frame is in this update: not to be reported again.
    check(t);
    t.posted = 0;
    if (!pausedOrIdle(t.animation)) session.emit('Animation.animationUpdated', { animation: describe(t) });
  };

  /** The offsets of the scroll and view timelines, read once a frame each: it takes a layout. */
  const offsets = new Map<AnimationTimeline, string>();
  const offsetsOf = (timeline: AnimationTimeline): string => {
    let text = offsets.get(timeline);
    if (text === undefined) {
      const range = rangeOf(timeline);
      offsets.set(timeline, (text = range ? `${range.start} ${range.end}` : ''));
    }
    return text;
  };

  /** Takes what `t` looks like now (see `Snapshot`), its keyframes too if asked; whether it is another. */
  const take = ({ animation, last, type }: Tracked, keyframes: boolean): boolean => {
    let found = takeStart(last, animation);
    const effect = animation.effect;
    if (effect) {
      if (takeTiming(last, effect)) found = true;
      if (keyframes && type !== 'CSSTransition' && 'getKeyframes' in effect)
        if (takeKeyframes(last, effect as KeyframeEffect, type === 'CSSAnimation')) found = true;
    }
    if (animation.timeline && scrollDriven(animation))
      if (takeOffsets(last, offsetsOf(animation.timeline))) found = true;
    return found;
  };

  /**
   * Whether `t` changed as Chrome reports it. All of it is compared when a script may have changed it.
   * Otherwise what changes without the page being told: the start time (the frame a play is taken in
   * gives it), and the timing of a CSS animation, by its style, or of a scroll-driven one, by a
   * layout. `keyframes`: whether to look at a CSS animation's too.
   */
  const changed = (t: Tracked, keyframes: boolean): boolean => {
    const { told } = t;
    t.told = false;
    return told || t.type === 'CSSAnimation' || scrollDriven(t.animation)
      ? take(t, told || keyframes)
      : takeStart(t.last, t.animation);
  };

  /** Reports the start (Chrome's `animationStarted`), and posts an update for what changed since. */
  const check = (t: Tracked, keyframes = false) => {
    const { animation } = t;
    const rated = syncRate(t);
    // One pending has no start time yet, and Chrome looks at it once it has. A paused one's start
    // time is the pause's doing (or the page's in the task that paused it), which Chrome reports with
    // the cancel alone (measured); so is a rate the page sets while it is paused (measured, with
    // `playbackRate` and `updatePlaybackRate()`): the rate is taken above, and reported with the
    // update when it plays again, as in Chrome. A timing set while it is paused, pending or idle waits
    // for it to run too, as in Chrome, which announces no start of one paused before it started either
    // (measured).
    if (t.released || animation.pending || pausedOrIdle(animation)) return;
    if (!t.started) {
      t.started = true;
      t.told = false;
      take(t, false);
      session.emit('Animation.animationStarted', { animation: describe(t) });
      // A rate the page set while it was pending, taken over from a disable (see `owed`): Chrome
      // reports it with an update after the start. One the page set before the start otherwise
      // (`playbackRate = 2` right after `animate()`) is in the start alone (measured).
      if (rated && t.owing) post(t);
      return;
    }
    if (changed(t, keyframes) || rated) post(t);
  };

  /**
   * Reports a change to paused or idle as Chrome does, with a cancel (even before the start), and
   * lets ended ones sleep. The panel keeps showing a paused one: its model only drops the id from
   * the ones waiting to be grouped.
   */
  const settle = (t: Tracked) => {
    const state = pausedOrIdle(t.animation);
    if (state !== t.canceled) {
      t.canceled = state;
      if (state === 'idle') t.last.start = null;
      if (state && !t.released) session.emit('Animation.animationCanceled', { id: t.id });
    }
    if (t.animation.playState === 'idle' || t.animation.playState === 'finished') sleep(t);
  };

  /** Of the awake CSS animations, the one whose keyframes are compared next (see `KEYFRAMES_BUDGET`). */
  let turn = 0;

  /** Announces new animations, and changes the page made to the ones announced. */
  const scan = () => {
    batch = null;
    offsets.clear();
    for (const tree of [...documents(), ...ctx.shadowRoots.roots()]) {
      let animations: Animation[];
      try {
        animations = tree.getAnimations();
      } catch {
        continue;
      }
      for (const animation of animations) track(animation);
    }
    const now = windowOf().now;
    const from = turn;
    let index = 0;
    let end = 0;
    for (const t of awake.values()) {
      let keyframes = false;
      if (t.type === 'CSSAnimation' && index++ === turn) {
        end ||= now() + KEYFRAMES_BUDGET;
        keyframes = turn === from || now() < end;
        if (keyframes) turn++;
      }
      check(t, keyframes);
      settle(t);
    }
    if (turn >= index) turn = 0;
    batch = null;
    offsets.clear();
  };

  const loop = () => {
    scan();
    frame = requestAnimationFrame(loop);
  };

  const find = (id: string) => {
    const t = awake.get(id) ?? asleep.get(id)?.deref();
    if (!t || t.released) throw new CdpError(NOT_FOUND);
    return t;
  };

  const setRate = (value: number) => {
    const list = all();
    // What the page changed is the page's under the old rate.
    for (const t of list) check(t);
    rate = value;
    for (const t of list) syncRate(t);
  };

  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    stopShadowRoots?.();
    stopShadowRoots = null;
    stopAnimations?.();
    stopAnimations = null;
    // Every animation slowed down gets its own rate back: cancelled and released ones too, and
    // pending ones once they are ready (or cancelled), not to drop a rate the page set meanwhile.
    // The rate to restore is fixed now: by the time a pending one is ready the domain may be enabled
    // again with another rate, and tracking it anew. The page's change meanwhile is kept (its
    // reverse() negated). One pending for good (its timeline inactive) keeps the panel's rate.
    rate = 1;
    for (const t of all()) {
      const { animation } = t;
      t.posted = 0;
      if (!animation.pending) {
        syncRate(t);
        continue;
      }
      const { rate: own, seen } = t;
      owed.set(animation, { own, seen });
      const restore = () => {
        // Pending again (the page played or changed its rate meanwhile): writing now would drop it.
        // Watch here: once, under load, the panel at 25%, the page's updatePlaybackRate(2), then
        // disable and enable at once, left the page at rate 1 instead of 2. It was never seen again
        // and no order of the ready callbacks and the next session's frames found here leads to it;
        // this wait is a guard against it, not a proven fix.
        if (animation.pending) {
          animation.ready.then(restore, restore);
          return;
        }
        // Taken by a session enabled since, which writes the rate itself: no longer `seen`. A rate
        // the page set meanwhile is kept, and stays owed for the next session to report.
        const now = rateOf(animation);
        if (now !== seen && now !== -seen) return;
        owed.delete(animation);
        setRateOf(animation, now === seen ? own : -own);
        // A session enabled since that took it over saw the slowed rate: the one written here is
        // ours too, not the page's change to report.
        const taken = tracked.get(animation);
        if (taken) taken.seen = rateOf(animation);
      };
      animation.ready.then(restore, restore);
    }
    awake.clear();
    asleep.clear();
    tracked = new WeakMap();
  };
  session.onReset(stop);

  session.register('Animation', {
    enable: () => {
      stopShadowRoots ??= ctx.shadowRoots.acquire();
      stopAnimations ??= ctx.probe.onAnimation(tell);
      if (!frame) loop();
    },
    disable: stop,
    getPlaybackRate: () => ({ playbackRate: rate }),
    setPlaybackRate: ({ playbackRate }: Protocol.Animation.SetPlaybackRateRequest) => setRate(playbackRate),
    getCurrentTime: ({ id }: Protocol.Animation.GetCurrentTimeRequest) => ({ currentTime: timeOf(find(id)) }),
    setPaused: ({ animations, paused }: Protocol.Animation.SetPausedRequest) => {
      const list = animations.map(find);
      for (const t of list) {
        check(t);
        if (paused) pause(t.animation);
        else if (t.animation.playState === 'paused') play(t.animation);
        wake(t);
      }
    },
    seekAnimations: ({ animations, currentTime, currentTimes }: Protocol.Animation.SeekAnimationsRequest) => {
      // The panel sends one time per animation, `currentTimes`; Chrome's messages.
      if ((currentTime === undefined) === (currentTimes === undefined))
        throw new CdpError('Only one of current_time or current_times may be set.');
      if (currentTimes && currentTimes.length !== animations.length)
        throw new CdpError('current_times should be the same size as animation_ids.');
      const list = animations.map(find);
      // A running animation seeked gets a new start time, which Chrome reports with `animationUpdated`,
      // and the panel's play button waits for it to show it playing. The panel reads its own scrubber
      // then, which it starts as it seeks: told in the very next frame, it would find the scrubber not
      // started yet and show "Replay". The wait of `post` covers that, as Chrome's does.
      // As in Chrome, one not paused is played first (a finished or cancelled one starts over), and
      // the time stops at the end of the effect; a negative one is kept.
      // A scroll-driven one follows its scroller while it runs: Chrome leaves it be (its seek throws
      // inside and is ignored), and moves a paused one, taking the time in its scroll-timeline
      // milliseconds (see `MS_PER_PX`). What the page throws for one animation (`play()` of one
      // that cannot be played) is ignored, as Chrome ignores it, so the others are still seeked.
      for (const [i, t] of list.entries()) {
        const { animation } = t;
        check(t);
        const time = currentTimes?.[i] ?? currentTime ?? 0;
        const end = numberOf(animation.effect?.getComputedTiming().endTime);
        const timeline = timelineOf(ctx, animation);
        let value: CSSNumberish | null = null;
        if (!timeline) value = end === null ? time : Math.min(time, end);
        else if (animation.playState === 'paused') {
          const range = (timeline.endOffset ?? 0) - (timeline.startOffset ?? 0);
          const percent = range > 0 ? (time / MS_PER_PX / range) * 100 : 0;
          value = CSS.percent(end === null ? percent : Math.min(percent, end));
        }
        // The browser's own calls: they throw a DOMException (or a TypeError) for what the page set.
        try {
          if (animation.playState !== 'paused') play(animation);
          if (value !== null) seek(animation, value);
        } catch (error) {
          // Of any realm: an iframe's animation throws its window's errors.
          const pageError =
            Object.prototype.toString.call(error) === '[object DOMException]' ||
            (typeof error === 'object' && error !== null && Reflect.get(error, 'name') === 'TypeError');
          if (!pageError) throw error;
        }
        wake(t);
      }
    },
    setTiming: ({ animationId, duration, delay }: Protocol.Animation.SetTimingRequest) => {
      const t = find(animationId);
      t.animation.effect?.updateTiming({ duration, delay });
      // The probe told of it too, unless it is an older one.
      t.told = true;
      wake(t);
    },
    releaseAnimations: ({ animations }: Protocol.Animation.ReleaseAnimationsRequest) => {
      for (const id of animations) {
        const t = awake.get(id) ?? asleep.get(id)?.deref();
        if (!t) continue;
        t.released = true;
        t.posted = 0;
        sleep(t);
      }
    },
    resolveAnimation: ({ animationId }: Protocol.Animation.ResolveAnimationRequest) => ({
      remoteObject: ctx.objects.wrap(find(animationId).animation),
    }),
  });
}
