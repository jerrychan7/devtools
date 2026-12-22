// A grid container's tracks as Blink's layout gives them to its overlay (inspector_highlight.cc reads
// LayoutGrid), worked out from what the page's styles tell: the resolved track sizes, gaps and
// alignment, the templates' line names and areas, the items' placement.
import { zoomOf } from '../../../core/frames/geometry';
import { isElement, realmOf } from '../../../core/realm';
import { borderBoxToTop } from '../../dom/dom';
import { laysOutItems } from './common';
import { flatChildren, layoutParent } from './flex-items';

/** One axis of a grid: columns (inline) or rows (block). */
export interface GridAxis {
  /**
   * Where each track starts, then where the last one ends: Blink's GridTrackPositions, in px from
   * the border box's start edge along the axis (logical: the right one for columns right to left).
   */
  positions: number[];
  /** The gutter: the gap and the space content distribution adds between tracks (Blink's GridGap). */
  gap: number;
  /** The implicit tracks before the explicit grid (Blink's ExplicitGridStartForDirection). */
  explicitStart: number;
  /** The explicit grid's end, from the first track (Blink's ExplicitGridEndForDirection). */
  explicitEnd: number;
  /** The template's explicit line names, at their lines from the explicit grid's start. */
  names: Map<string, number[]>;
  /** The lines `grid-template-areas` names (`a-start`, `a-end`). */
  implicitNames: Map<string, number[]>;
  /** Track sizes as authored, read when asked for (Blink's GetAuthoredGridTrackSizes). */
  authored(): string[];
}

/** A named area, by its lines from the explicit grid's start. */
export interface GridArea {
  columns: [number, number];
  rows: [number, number];
}

export interface GridLayout {
  columns: GridAxis;
  rows: GridAxis;
  areas: Map<string, GridArea>;
  /** The border box's inline size, and its border and padding at the inline end, for right to left. */
  inlineSize: number;
  inlineEndInset: number;
  rtl: boolean;
  writingMode: string;
  /** The content box's top left, from the border box's (writingModeRoot, for vertical-lr). */
  contentOffset: [number, number];
}

/** Where to read an element's declared value of a property (the CSS domain's cascade), if anywhere. */
export type DeclaredValue = (el: Element, property: string) => string | null;

/** A resolved length in px, 0 for `normal`, `auto` and the like. */
const px = (value: string) => parseFloat(value) || 0;

/** Splits a value at its top-level spaces, keeping `[…]` and `f(…)` whole. */
export function tokens(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value.trim()) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (depth === 0 && /\s/.test(ch)) {
      if (current) out.push(current);
      current = '';
    } else current += ch;
  }
  if (current) out.push(current);
  return out;
}

const namesOf = (list: string) => list.slice(1, -1).trim().split(/\s+/).filter(Boolean);

/** `repeat(<count>, <tracks>)` split up, or null for another token. */
function repeatOf(token: string): { count: string; body: string[] } | null {
  const match = /^repeat\((.*)\)$/is.exec(token);
  if (!match) return null;
  const inner = match[1] ?? '';
  const comma = inner.indexOf(',');
  return { count: inner.slice(0, comma).trim(), body: tokens(inner.slice(comma + 1)) };
}

/** A computed `grid-template-*` value read as Blink's line resolver does. */
interface Template {
  /** The track sizes, an auto repeat's once. */
  sizes: string[];
  /** The auto repeat's tracks and where they start among `sizes`. */
  auto: { at: number; sizes: string[]; fit: boolean } | null;
  names: Map<string, number[]>;
  /** The lines a subgrid has (its line name lists), or null for no subgrid. */
  subgridLines: number | null;
}

function addName(names: Map<string, number[]>, name: string, at: number) {
  const list = names.get(name);
  if (list) list.push(at);
  else names.set(name, [at]);
}

function parseTemplate(value: string): Template {
  const template: Template = { sizes: [], auto: null, names: new Map(), subgridLines: null };
  const list = tokens(value);
  if (list[0] === 'subgrid') {
    let line = 0;
    const lists = (items: string[]) => {
      for (const item of items) {
        const repeat = repeatOf(item);
        if (repeat) {
          // An auto repeat of line names: as many as there are lines left (counted once here).
          const times = repeat.count.startsWith('auto') ? 1 : parseInt(repeat.count, 10) || 0;
          for (let i = 0; i < times; i++) lists(repeat.body);
        } else if (item.startsWith('[')) {
          for (const name of namesOf(item)) addName(template.names, name, line);
          line++;
        }
      }
    };
    lists(list.slice(1));
    template.subgridLines = line;
    return template;
  }
  if (value === 'none' || value === 'masonry') return template;
  for (const token of list) {
    const repeat = repeatOf(token);
    if (token.startsWith('[')) for (const name of namesOf(token)) addName(template.names, name, template.sizes.length);
    else if (repeat && /^auto-(fill|fit)$/i.test(repeat.count)) {
      // Blink keeps an auto repeat's names apart, and counts its tracks once in the others' lines.
      const sizes = repeat.body.filter(b => !b.startsWith('['));
      template.auto = { at: template.sizes.length, sizes, fit: /fit/i.test(repeat.count) };
      template.sizes.push(...sizes);
    } else if (repeat) {
      for (let i = 0; i < (parseInt(repeat.count, 10) || 0); i++)
        for (const item of repeat.body)
          if (item.startsWith('['))
            for (const name of namesOf(item)) addName(template.names, name, template.sizes.length);
          else template.sizes.push(item);
    } else template.sizes.push(token);
  }
  return template;
}

/** A value's track sizes, `repeat()` expanded (an auto one `autoCount` times), as Blink lists them. */
export function authoredSizes(value: string, autoCount: number): string[] {
  const out: string[] = [];
  // Blink reads a list of values: none with var(), which is substituted later.
  if (/var\(/i.test(value)) return out;
  for (const token of tokens(value)) {
    if (token.startsWith('[')) continue;
    const repeat = repeatOf(token);
    const sizes = repeat?.body.filter(b => !b.startsWith('[')) ?? [];
    const times = !repeat ? 0 : /^auto-(fill|fit)$/i.test(repeat.count) ? autoCount : parseInt(repeat.count, 10);
    if (repeat) for (let i = 0; i < times; i++) out.push(...sizes);
    else out.push(token);
  }
  return out;
}

/** How long a value read from the cascade is kept for an element: reading it matches every rule. */
const KEEP_MS = 1000;

/** The last declared values read, by element and property, with what and when they were read for. */
const declaredCache = new WeakMap<Element, Map<string, { key: string; at: number; value: string | null }>>();

/**
 * An element's declared value of a property, read from the cascade again only when its computed
 * value or style attribute changed, or a second after it was read: a rule edited to a value of the
 * same computed size changes no key.
 */
function declaredOf(el: Element, property: string, declared?: DeclaredValue): string | null {
  if (!declared) return null;
  let typed = '';
  try {
    typed = String(el.computedStyleMap().get(property));
  } catch {}
  const resolved = realmOf(el).getComputedStyle(el).getPropertyValue(property);
  const key = `${typed}\n${resolved}\n${el.getAttribute('style') ?? ''}`;
  let byProperty = declaredCache.get(el);
  if (!byProperty) declaredCache.set(el, (byProperty = new Map()));
  const cached = byProperty.get(property);
  const now = performance.now();
  if (cached?.key === key && now - cached.at < KEEP_MS) return cached.value;
  const value = declared(el, property);
  byProperty.set(property, { key, at: now, value });
  return value;
}

/** A template as declared, if it can stand for the computed one (no var(), which is substituted later). */
function declaredTemplate(el: Element, property: string, declared?: DeclaredValue): string | null {
  const value = declaredOf(el, property, declared);
  // CSS-wide keywords neither: they name no tracks.
  return value && !/var\(/i.test(value) && !/^(inherit|initial|unset|revert(-layer)?)$/i.test(value.trim())
    ? value
    : null;
}

/** An element's authored track sizes for a property (Blink's GetAuthoredGridTrackSizes). */
function authoredOf(el: Element, property: string, autoCount: number, declared?: DeclaredValue): string[] {
  return authoredSizes(declaredOf(el, property, declared) ?? '', autoCount);
}

/** A length of a computed value (px or a percentage of `basis`), or NaN for another. */
function length(value: string, basis: number): number {
  if (/^-?[\d.]+px$/.test(value)) return parseFloat(value);
  if (/^-?[\d.]+%$/.test(value)) return (parseFloat(value) * basis) / 100;
  return NaN;
}

/** A track's size for repeat counting: its max sizing function if definite, else its min one, else 0. */
function fixedSize(size: string, basis: number): number {
  const minmax = /^minmax\((.*)\)$/i.exec(size);
  const [min = '', max = ''] = minmax ? (minmax[1] ?? '').split(',').map(s => s.trim()) : [size, size];
  const value = length(max, basis);
  if (!Number.isNaN(value)) return value;
  const lower = length(min, basis);
  return Number.isNaN(lower) ? 0 : lower;
}

/**
 * How many times an auto repeat repeats: as many as fit the available space, at least one; when
 * the space is indefinite, the fewest that reach `minimum`, or one (css-grid-2 §7.2.3.2).
 */
function autoRepeatCount(
  template: Template,
  available: number | null,
  gap: number,
  basis: number,
  minimum: number | null = null
): number {
  const auto = template.auto;
  if (!auto) return 0;
  if (available === null && minimum === null) return 1;
  const others = template.sizes.filter((_, i) => i < auto.at || i >= auto.at + auto.sizes.length);
  const fixed = others.reduce((sum, size) => sum + fixedSize(size, basis), 0) + gap * others.length;
  const each = auto.sizes.reduce((sum, size) => sum + fixedSize(size, basis), 0) + gap * auto.sizes.length;
  if (each <= 0) return 1;
  // Without a size, as many as it takes to reach the minimum one.
  if (available === null) return Math.max(1, Math.ceil(((minimum ?? 0) + gap - fixed) / each));
  return Math.max(1, Math.floor((available + gap - fixed) / each));
}

/** A numeric CSS value of the Typed OM in px, percentages of `basis`; NaN for what it cannot tell. */
function numeric(value: unknown, basis: number): number {
  const v = value as {
    unit?: string;
    value?: unknown;
    operator?: string;
    values?: Iterable<unknown>;
    lower?: unknown;
    upper?: unknown;
  };
  if (typeof v?.unit === 'string' && typeof v.value === 'number')
    return v.unit === 'px'
      ? v.value
      : v.unit === 'percent'
        ? (v.value * basis) / 100
        : v.unit === 'number'
          ? v.value
          : NaN;
  const all = () => [...(v.values ?? [])].map(item => numeric(item, basis));
  switch (v?.operator) {
    case 'sum':
      return all().reduce((a, b) => a + b, 0);
    case 'product':
      return all().reduce((a, b) => a * b, 1);
    case 'negate':
      return -numeric(v.value, basis);
    case 'invert':
      return 1 / numeric(v.value, basis);
    case 'min':
      return Math.min(...all());
    case 'max':
      return Math.max(...all());
    case 'clamp':
      return Math.max(numeric(v.lower, basis), Math.min(numeric(v.value, basis), numeric(v.upper, basis)));
  }
  return NaN;
}

/** A gap's used size: `normal` is 0, a percentage of `basis`, calc() worked out. */
function gapOf(el: Element, property: 'column-gap' | 'row-gap', basis: number): number {
  const value = realmOf(el).getComputedStyle(el).getPropertyValue(property);
  if (value === 'normal' || !value) return 0;
  if (/^-?[\d.]+px$/.test(value)) return parseFloat(value);
  try {
    const used = numeric(el.computedStyleMap().get(property), basis);
    return Number.isNaN(used) ? 0 : used;
  } catch {
    return 0;
  }
}

/**
 * Where the tracks start and how much space goes between them, by `align-content` or
 * `justify-content` (css-align-3 §5.1), for `free` space left over by `count` tracks.
 */
function distribute(value: string, free: number, count: number, rtl: boolean): { offset: number; extra: number } {
  const safe = /\bsafe\b/.test(value) && !/\bunsafe\b/.test(value);
  let position = value.replace(/\b(un)?safe\b/, '').trim();
  // Physical sides (justify-content only), left to right: right is the end. Right to left, Chrome
  // keeps both at the start (measured).
  if (position === 'right') position = rtl ? 'start' : 'end';
  if (!count) return { offset: 0, extra: 0 };
  switch (position) {
    case 'space-between':
      return free > 0 && count > 1 ? { offset: 0, extra: free / (count - 1) } : { offset: 0, extra: 0 };
    case 'space-around':
      return free > 0 ? { offset: free / count / 2, extra: free / count } : { offset: 0, extra: 0 };
    case 'space-evenly':
      return free > 0 ? { offset: free / (count + 1), extra: free / (count + 1) } : { offset: 0, extra: 0 };
    case 'center':
      return { offset: safe && free < 0 ? 0 : free / 2, extra: 0 };
    case 'end':
    case 'flex-end':
      return { offset: safe && free < 0 ? 0 : free, extra: 0 };
  }
  return { offset: 0, extra: 0 };
}

interface LineSide {
  span: number | null;
  line: number | null;
  name: string | null;
  /** A name without a number. */
  bare: boolean;
}

/** A computed `grid-{column,row}-{start,end}` value. */
function lineSide(value: string): LineSide | null {
  if (value === 'auto' || !value) return null;
  const parts = value.split(/\s+/);
  const span = parts.includes('span');
  const int = parts.find(p => /^-?\d+$/.test(p));
  const name = parts.find(p => p !== 'span' && !/^-?\d+$/.test(p)) ?? null;
  const n = int ? parseInt(int, 10) : null;
  return span ? { span: n ?? 1, line: null, name, bare: false } : { span: null, line: n ?? 1, name, bare: !int };
}

/**
 * The implicit tracks before the explicit grid along an axis: those the items' placements reach
 * back to (a negative line past the start, a span back from a line near it). `lines` are the
 * named lines, 1-based.
 */
function leadingTracks(el: Element, axis: 'column' | 'row', explicit: number, lines: Map<string, number[]>): number {
  // A bare name means an area's side first (`a` as `a-start` or `a-end`), else lines named so; with
  // a number, lines named so only (css-grid-2 §8.3.1).
  const named = (name: string, side: 'start' | 'end', bare = false) =>
    (bare ? lines.get(`${name}-${side}`) : undefined) ?? lines.get(name) ?? [];
  const definite = (side: LineSide, which: 'start' | 'end'): number | null => {
    if (side.line === null) return null;
    if (!side.name) return side.line > 0 ? side.line : explicit + 2 + side.line;
    const list = named(side.name, which, side.bare);
    const k = side.line;
    if (k > 0) return k <= list.length ? (list[k - 1] ?? 1) : explicit + 1 + k - list.length;
    // All implicit lines count as named: those before the start are 0, -1, …
    return -k <= list.length ? (list[list.length + k] ?? 1) : 1 - (-k - list.length);
  };
  let lead = 0;
  for (const item of items(el)) {
    const style = realmOf(item).getComputedStyle(item);
    const start = lineSide(style.getPropertyValue(`grid-${axis}-start`));
    const end = lineSide(style.getPropertyValue(`grid-${axis}-end`));
    let first = start ? definite(start, 'start') : null;
    if (first === null && end) {
      const last = definite(end, 'end');
      if (last !== null) {
        const span = start?.span ?? 1;
        const before = start?.name ? named(start.name, 'start').filter(l => l < last) : null;
        first = !before
          ? last - span
          : span <= before.length
            ? (before[before.length - span] ?? 1)
            : 1 - (span - before.length);
      }
    }
    if (first !== null && first < 1) lead = Math.max(lead, 1 - first);
  }
  return lead;
}

/** A grid container's items: its element children in the flat tree, those of `display: contents` ones, not out of flow. */
function items(el: Element): Element[] {
  const out: Element[] = [];
  for (const child of flatChildren(el).filter(isElement)) {
    const style = realmOf(child).getComputedStyle(child);
    if (style.display === 'contents') out.push(...items(child));
    else if (style.display !== 'none' && style.position !== 'absolute' && style.position !== 'fixed') out.push(child);
  }
  return out;
}

/** The areas of a computed `grid-template-areas` value, and how many rows and columns it makes. */
function parseAreas(value: string): { areas: Map<string, GridArea>; rows: number; columns: number } {
  const areas = new Map<string, GridArea>();
  const rows = [...value.matchAll(/"([^"]*)"/g)].map(m => (m[1] ?? '').trim().split(/\s+/));
  rows.forEach((cells, row) =>
    cells.forEach((cell, column) => {
      if (/^\.+$/.test(cell)) return;
      const area = areas.get(cell);
      if (!area) areas.set(cell, { columns: [column, column + 1], rows: [row, row + 1] });
      else {
        area.columns[1] = Math.max(area.columns[1], column + 1);
        area.rows[1] = Math.max(area.rows[1], row + 1);
      }
    })
  );
  return { areas, rows: rows.length, columns: rows[0]?.length ?? 0 };
}

const isVertical = (writingMode: string) => !writingMode.startsWith('horizontal');

/** A grid container's layout as Blink's, or null for an element that is no grid container. */
export function gridLayout(el: Element, declared?: DeclaredValue, width?: number, height?: number): GridLayout | null {
  const realm = realmOf(el);
  const style = realm.getComputedStyle(el);
  if (!style.display.endsWith('grid') || !laysOutItems(el, 'grid')) return null;
  const writingMode = style.writingMode;
  const vertical = isVertical(writingMode);
  const rtl = style.direction === 'rtl';
  const side = (prefix: string, name: string) =>
    px(style.getPropertyValue(`${prefix}-${name}${prefix === 'border' ? '-width' : ''}`));
  const inset = (name: string) => side('border', name) + side('padding', name);
  const rect = el.getBoundingClientRect();
  const boxWidth = width ?? rect.width;
  const boxHeight = height ?? rect.height;
  // The sides each logical edge is on.
  const inlineStart = vertical ? (rtl ? 'bottom' : 'top') : rtl ? 'right' : 'left';
  const inlineEnd = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[inlineStart] ?? 'right';
  const blockStart = !vertical
    ? 'top'
    : writingMode === 'vertical-rl' || writingMode === 'sideways-rl'
      ? 'right'
      : 'left';
  const blockEnd = { top: 'bottom', left: 'right', right: 'left' }[blockStart] ?? 'bottom';
  // Scrollbars take from the content box.
  const html = el instanceof realm.HTMLElement ? el : null;
  const scrollbarX = html
    ? Math.max(0, html.offsetWidth - html.clientWidth - side('border', 'left') - side('border', 'right'))
    : 0;
  const scrollbarY = html
    ? Math.max(0, html.offsetHeight - html.clientHeight - side('border', 'top') - side('border', 'bottom'))
    : 0;
  // What clientLeft has past the border is on the left (a right-to-left scroller, or a both-edges
  // gutter): the content box starts after it.
  const barLeft = html ? Math.min(scrollbarX, Math.max(0, html.clientLeft - side('border', 'left'))) : 0;
  const contentWidth = boxWidth - inset('left') - inset('right') - scrollbarX;
  const contentHeight = boxHeight - inset('top') - inset('bottom') - scrollbarY;
  const inlineContent = vertical ? contentHeight : contentWidth;
  const blockContent = vertical ? contentWidth : contentHeight;
  const { areas, rows: areaRows, columns: areaColumns } = parseAreas(style.gridTemplateAreas);
  const typed = (() => {
    try {
      return el.computedStyleMap();
    } catch {
      return null;
    }
  })();
  // Without the Typed OM (Firefox), the templates as declared, which keep repeat() and the explicit
  // tracks apart as computed values do; resolved values list every track.
  const computed = (property: string) =>
    typed
      ? String(typed.get(property))
      : (/^grid-template-(columns|rows)$/.test(property) && declaredTemplate(el, property, declared)) ||
        style.getPropertyValue(property);
  const definiteSize = (property: string) => {
    const value = computed(property);
    return value !== 'auto' && !/content|stretch/.test(value);
  };
  const shrinkToFit =
    style.display.startsWith('inline') || style.cssFloat !== 'none' || /absolute|fixed/.test(style.position);

  const axis = (kind: 'columns' | 'rows'): GridAxis => {
    const inline = kind === 'columns';
    const property = inline ? 'grid-template-columns' : 'grid-template-rows';
    const contentSize = inline ? inlineContent : blockContent;
    const gapProperty = inline ? 'column-gap' : 'row-gap';
    const gap = gapOf(el, gapProperty, contentSize);
    const resolved = inline ? style.gridTemplateColumns : style.gridTemplateRows;
    // A subgrid's computed value names no lines; its resolved one lists them all.
    const template = parseTemplate(resolved.startsWith('subgrid') ? resolved : computed(property));
    const implicitNames = new Map<string, number[]>();
    for (const [name, area] of areas) {
      addName(implicitNames, `${name}-start`, (inline ? area.columns : area.rows)[0]);
      addName(implicitNames, `${name}-end`, (inline ? area.columns : area.rows)[1]);
    }
    const startSide = inline ? inlineStart : blockStart;
    const startInset = inset(startSide) + (startSide === 'left' ? barLeft : 0);
    if (template.subgridLines !== null) {
      const own = realmOf(el).getComputedStyle(el).getPropertyValue(gapProperty) === 'normal' ? null : gap;
      const fromParent = subgridAxis(
        el,
        inline,
        template.subgridLines - 1,
        inline ? inlineStart : blockStart,
        inline ? inlineEnd : blockEnd,
        own,
        declared
      );
      if (fromParent)
        return {
          ...fromParent,
          explicitStart: 0,
          explicitEnd: template.subgridLines - 1,
          names: template.names,
          implicitNames,
          authored: () => authoredOf(el, property, 0, declared),
        };
    }
    const sizes = resolved
      .replace(/\[[^\]]*\]/g, ' ')
      .split(/\s+/)
      .filter(v => v.endsWith('px'))
      .map(px);
    const physical = vertical === inline ? 'height' : 'width';
    const available =
      definiteSize(physical) || (inline && !shrinkToFit)
        ? contentSize
        : computed(`max-${physical}`).endsWith('px')
          ? px(computed(`max-${physical}`))
          : null;
    const min = computed(`min-${physical}`);
    const autoCount = autoRepeatCount(
      template,
      available,
      gap,
      contentSize,
      min.endsWith('px') && px(min) > 0 ? px(min) : null
    );
    const autoTracks = template.auto?.sizes.length ?? 0;
    const explicit = Math.max(
      template.sizes.length - autoTracks + autoCount * autoTracks,
      inline ? areaColumns : areaRows
    );
    const oneBased = new Map<string, number[]>();
    for (const map of [template.names, implicitNames])
      for (const [name, lines] of map) for (const line of lines) addName(oneBased, name, line + 1);
    // Only items placed before the explicit grid add tracks there: none to look for when the
    // tracks are no more than the explicit ones.
    const lead = sizes.length > explicit ? leadingTracks(el, inline ? 'column' : 'row', explicit, oneBased) : 0;
    // auto-fit's empty tracks collapse, and so do the gutters after them: what is left of an
    // auto-fit repeat at 0px (its tracks have fixed sizes, so only collapsed ones are).
    const autoFrom = lead + (template.auto?.at ?? 0);
    const collapsed = (i: number) =>
      !!template.auto?.fit && i >= autoFrom && i < autoFrom + autoCount * autoTracks && sizes[i] === 0;
    const kept = sizes.filter((_, i) => !collapsed(i));
    const used = kept.reduce((sum, size) => sum + size, 0) + gap * Math.max(kept.length - 1, 0);
    const alignment = style.getPropertyValue(inline ? 'justify-content' : 'align-content');
    const { offset, extra } = distribute(alignment, contentSize - used, kept.length, rtl);
    const positions = [startInset + offset];
    sizes.forEach((size, i) =>
      positions.push((positions[i] ?? 0) + size + (i < sizes.length - 1 && !collapsed(i) ? gap + extra : 0))
    );
    return {
      positions,
      gap: gap + extra,
      explicitStart: lead,
      explicitEnd: lead + explicit,
      names: template.names,
      implicitNames,
      authored: () => authoredOf(el, property, autoCount, declared),
    };
  };

  const physicalSize = vertical ? boxHeight : boxWidth;
  return {
    columns: axis('columns'),
    rows: axis('rows'),
    areas,
    inlineSize: physicalSize,
    inlineEndInset: inset(inlineEnd),
    rtl,
    writingMode,
    contentOffset: [inset('left'), inset('top')],
  };
}

/** The parents' layouts worked out in this task: each subgrid axis asks for its parent's. */
let parents: Map<Element, GridLayout | null> | null = null;

function parentLayoutOf(parent: Element, declared?: DeclaredValue): GridLayout | null {
  if (!parents) {
    parents = new Map();
    queueMicrotask(() => (parents = null));
  }
  if (!parents.has(parent)) {
    const { width, height } = borderBoxToTop(parent);
    parents.set(parent, gridLayout(parent, declared, width, height));
  }
  return parents.get(parent) ?? null;
}

/**
 * A subgrid's tracks along an axis: its parent grid's, those its `count` tracks span, in its own
 * coordinates (both in the same writing mode); its edge tracks lose its margin, border and padding
 * on their side. `start` and `end` are the sides the axis starts and ends on.
 */
function subgridAxis(
  el: Element,
  inline: boolean,
  count: number,
  start: string,
  end: string,
  ownGap: number | null,
  declared?: DeclaredValue
): Pick<GridAxis, 'positions' | 'gap'> | null {
  const parent = layoutParent(el);
  const parentLayout = parent && parentLayoutOf(parent, declared);
  if (!parent || !parentLayout) return null;
  const axis = inline ? parentLayout.columns : parentLayout.rows;
  const style = realmOf(el).getComputedStyle(el);
  const edge = (side: string) =>
    px(style.getPropertyValue(`margin-${side}`)) +
    px(style.getPropertyValue(`border-${side}-width`)) +
    px(style.getPropertyValue(`padding-${side}`));
  // The subgrid's border box in its parent's, where the parent lays it out: unscrolled, untransformed.
  const theirs = borderBoxToTop(parent);
  const mine = borderBoxToTop(el);
  const toParent = theirs.m.inverse().multiply(mine.m);
  const corners = [toParent.transformPoint({ x: 0, y: 0 }), toParent.transformPoint({ x: mine.width, y: mine.height })];
  const scrolled = (axis: 'x' | 'y') => (axis === 'x' ? parent.scrollLeft : parent.scrollTop);
  const xs = corners.map(p => p.x + scrolled('x'));
  const ys = corners.map(p => p.y + scrolled('y'));
  /** How far in from the parent's `side` the subgrid's border box starts, in the parent's lengths. */
  const from = (side: string) =>
    side === 'left'
      ? Math.min(...xs)
      : side === 'right'
        ? theirs.width - Math.max(...xs)
        : side === 'top'
          ? Math.min(...ys)
          : theirs.height - Math.max(...ys);
  // The parent's lengths in the subgrid's own (each unzoomed by its own zoom).
  const scale = zoomOf(parent) / zoomOf(el);
  const offset = from(start);
  const margin = px(style.getPropertyValue(`margin-${start}`)) / scale;
  const p = axis.positions;
  let first = 0;
  p.forEach((at, i) => {
    if (Math.abs(at - offset + margin) < Math.abs((p[first] ?? 0) - offset + margin)) first = i;
  });
  const last = Math.min(first + count, p.length - 1);
  // A gap of its own takes the parent's gutters' place, their tracks growing by what is left on
  // each side.
  const gap = ownGap ?? axis.gap;
  const grow = (axis.gap - gap) / 2;
  const positions = p
    .slice(first, last + 1)
    .map((at, i, all) => (i === 0 ? at - offset : i < all.length - 1 ? at - offset - grow : at - offset));
  // The last line's position is the end of the last track, not the start of the next one.
  if (last < p.length - 1 && positions.length > 1)
    positions[positions.length - 1] = (positions[positions.length - 1] ?? 0) - axis.gap;
  if (scale !== 1) positions.forEach((at, i) => (positions[i] = at * scale));
  if (positions.length) {
    positions[0] = (positions[0] ?? 0) + edge(start);
    positions[positions.length - 1] = (positions[positions.length - 1] ?? 0) - edge(end);
  }
  return { positions, gap };
}
