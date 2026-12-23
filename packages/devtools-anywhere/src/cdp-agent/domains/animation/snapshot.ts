import { isElement, isNode, styleOf } from '../../core/realm';

/**
 * What `Animation.animationUpdated` follows, as Chrome 159's `InspectorAnimationAgent` compares it
 * (`CompareAndUpdateInternalSnapshot`, and measured): the start time, the duration, delays, iterations
 * and easing, the keyframes' offsets and easings, and a scroll or view timeline's offsets. The
 * direction, fill, iteration start, name and the values of the keyframes bring no update.
 */
export interface Snapshot {
  /** The start time, kept while there is none (paused or pending), which is no update. */
  start: number | null;
  /** Kept while the animation has no effect, as in Chrome. */
  timing: ComputedEffectTiming | null;
  /** The keyframes' offsets and easings (`keyframesText`). */
  keyframes: string;
  /** The offsets of its scroll or view timeline. */
  offsets: string;
}

/**
 * A time as a number: a scroll-driven animation's times and durations are `CSSUnitValue`s, in
 * percent of its timeline, whose value Chrome reports as is (or null, as `currentTime` of one whose
 * timeline is inactive).
 */
export function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return value;
  const inner: unknown = typeof value === 'object' && value ? Reflect.get(value, 'value') : null;
  return typeof inner === 'number' ? inner : null;
}

/** Whether a scroll or view timeline drives it: cheap, for every frame. */
export const scrollDriven = (animation: Animation): boolean =>
  !!animation.timeline && typeof Reflect.get(animation.timeline, 'axis') === 'string';

/** The start time, to the microsecond as Chrome compares it; null while paused or pending. */
export function startOf(animation: Animation): number | null {
  const { startTime } = animation;
  return typeof startTime === 'number' ? Math.round(startTime * 1000) / 1000 : numberOf(startTime);
}

/** The scroll positions a scroll or view timeline runs between, and what it runs on. */
export interface ScrollRange {
  source: Element;
  subject: Element | null;
  horizontal: boolean;
  start: number;
  end: number;
}

/**
 * The scroll range for a scroll timeline, its subject's cover range for a view timeline
 * (`animation-range` is left to the start time and duration, as in Chrome); undefined for any other
 * timeline, or one without a source.
 */
export function rangeOf(timeline: AnimationTimeline | null): ScrollRange | undefined {
  if (!timeline) return undefined;
  const source: unknown = Reflect.get(timeline, 'source');
  const axis: unknown = Reflect.get(timeline, 'axis');
  if (!isNode(source) || !isElement(source) || typeof axis !== 'string') return undefined;
  // The root scroller (`scroll(root)`) is `document.scrollingElement`, whose client size is the
  // viewport's: its range is the document's beyond the viewport (measured: 3000px in a 600px
  // viewport is 2400, as in Chrome). In quirks mode that element is the body, whose client size is
  // the viewport's too (measured in the page); what Chrome reports for it is not measured.
  // `block` and `inline` follow the scroller's writing mode.
  const lines = styleOf(source).writingMode.startsWith('horizontal');
  const horizontal = axis === 'x' || (axis !== 'y' && (axis === 'inline') === lines);
  const subject: unknown = Reflect.get(timeline, 'subject');
  if (isNode(subject) && isElement(subject))
    return {
      source,
      subject,
      horizontal,
      start: numberOf(Reflect.get(timeline, 'startOffset')) ?? 0,
      end: numberOf(Reflect.get(timeline, 'endOffset')) ?? 0,
    };
  const end = horizontal ? source.scrollWidth - source.clientWidth : source.scrollHeight - source.clientHeight;
  return { source, subject: null, horizontal, start: 0, end };
}

/**
 * The keyframes Chrome reports. A CSS animation's rule lists only the keyframes written in it; the 0%
 * and 100% the browser fills in are left out, as in Chrome. They are the ones whose composite is
 * `replace`: written ones have `auto`, whatever `animation-composition` says.
 */
export const keyframesOf = (effect: KeyframeEffect, css: boolean): ComputedKeyframe[] =>
  effect.getKeyframes().filter(k => !css || k.composite !== 'replace');

/** What of the keyframes is compared. */
export const keyframesText = (keyframes: ComputedKeyframe[]): string =>
  keyframes.map(k => `${k.computedOffset} ${k.easing}`).join('\n');

const sameTiming = (a: ComputedEffectTiming, b: ComputedEffectTiming): boolean =>
  numberOf(a.duration) === numberOf(b.duration) &&
  numberOf(a.delay) === numberOf(b.delay) &&
  numberOf(a.endDelay) === numberOf(b.endDelay) &&
  a.iterations === b.iterations &&
  a.easing === b.easing;

/** Takes the start time into `last`; whether it is another. */
export function takeStart(last: Snapshot, animation: Animation): boolean {
  const start = startOf(animation);
  if (start === null || start === last.start) return false;
  last.start = start;
  return true;
}

/** Takes the timing into `last`; whether it is another. */
export function takeTiming(last: Snapshot, effect: AnimationEffect): boolean {
  const timing = effect.getComputedTiming();
  const changed = !!last.timing && !sameTiming(timing, last.timing);
  last.timing = timing;
  return changed;
}

/**
 * Takes the keyframes into `last`; whether they are others. The first ones an effect without any gets
 * are not, as in Chrome. Chrome 159 takes a new number of keyframes for a change on every frame from
 * then on, and sends an update every 50ms for as long as the animation runs (measured): one is sent here.
 */
export function takeKeyframes(last: Snapshot, effect: KeyframeEffect, css: boolean): boolean {
  const text = keyframesText(keyframesOf(effect, css));
  if (text === last.keyframes) return false;
  const changed = last.keyframes !== '';
  last.keyframes = text;
  return changed;
}

/** Takes the timeline's offsets into `last`; whether they are others. */
export function takeOffsets(last: Snapshot, offsets: string): boolean {
  if (!offsets || offsets === last.offsets) return false;
  last.offsets = offsets;
  return true;
}
