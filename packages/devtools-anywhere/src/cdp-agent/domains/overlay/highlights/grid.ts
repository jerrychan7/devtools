// The grid overlay's data, as Blink gives it to Chrome's overlay (`gridInfo`, drawn by
// inspector_overlay's drawLayoutGridHighlight).
import type { Protocol } from 'devtools-protocol';
import { realmOf } from '../../../core/realm';
import { borderBoxToTop } from '../../dom/dom';
import { convert, linePath, rectPath, rgba, rotationOf, type PathCommands } from './common';

/** A CSS length in px, 0 for `normal`, `auto` and the like. */
const px = (value: string) => parseFloat(value) || 0;

/** The px sizes of a resolved `grid-template-*` value (`[a] 50px [b] 240px`), line names left out. */
function tracks(value: string): number[] {
  return value
    .replace(/\[[^\]]*\]/g, ' ')
    .split(/\s+/)
    .filter(v => v.endsWith('px'))
    .map(px);
}

/** The start and end of each track along an axis, from `start`, with `gap` between tracks. */
function edges(sizes: number[], start: number, gap: number): [number, number][] {
  const out: [number, number][] = [];
  for (let at = start, i = 0; i < sizes.length; i++) {
    const end = at + (sizes[i] ?? 0);
    out.push([at, end]);
    at = end + gap;
  }
  return out;
}

/**
 * The tracks' edges, gaps and border of a grid container, or null for an element that is none.
 * The tracks are those the computed style resolves (in px), from the content box's start: a grid
 * aligned otherwise (`justify-content`, `align-content`) or written right to left is drawn from
 * that corner still, and in a horizontal writing mode. Line numbers and names, track sizes and
 * area names are not given yet, so not drawn whatever the config says.
 */
export function gridHighlight(el: Element, config: Protocol.Overlay.GridHighlightConfig) {
  const style = realmOf(el).getComputedStyle(el);
  if (!/grid/.test(style.display)) return null;
  // Not rendered (in a hidden iframe, say): nothing to draw, as in Chrome.
  if (!el.getClientRects().length) return null;
  const { m } = borderBoxToTop(el);
  const left = px(style.borderLeftWidth) + px(style.paddingLeft);
  const top = px(style.borderTopWidth) + px(style.paddingTop);
  const columns = edges(tracks(style.gridTemplateColumns), left, px(style.columnGap));
  const rows = edges(tracks(style.gridTemplateRows), top, px(style.rowGap));
  const right = columns[columns.length - 1]?.[1] ?? left;
  const bottom = rows[rows.length - 1]?.[1] ?? top;
  const gaps = (list: [number, number][], gap: (end: number, next: number) => PathCommands) =>
    list.slice(1).flatMap(([next], i) => gap(list[i]?.[1] ?? next, next));
  return {
    rotationAngle: rotationOf(m),
    writingMode: 'horizontal-tb',
    // Each track's two edges: the start one along the axis, the end one back.
    rows: rows.flatMap(([a, b]) => [...linePath(m, left, a, right, a), ...linePath(m, right, b, left, b)]),
    rowGaps: gaps(rows, (end, next) => rectPath(m, left, end, right, next)),
    columns: columns.flatMap(([a, b]) => [...linePath(m, a, top, a, bottom), ...linePath(m, b, bottom, b, top)]),
    columnGaps: gaps(columns, (end, next) => rectPath(m, end, top, next, bottom)),
    areaNames: {},
    gridBorder: rectPath(m, left, top, right, bottom),
    gridHighlightConfig: {
      gridBorderDash: false,
      showGridExtensionLines: false,
      showPositiveLineNumbers: false,
      showNegativeLineNumbers: false,
      showAreaNames: false,
      showLineNames: false,
      ...convert(config),
      // The deprecated cell border stands for the lines not given.
      ...(config.cellBorderColor && {
        rowLineColor: rgba(config.rowLineColor ?? config.cellBorderColor),
        columnLineColor: rgba(config.columnLineColor ?? config.cellBorderColor),
      }),
      rowLineDash: config.rowLineDash ?? config.cellBorderDash ?? false,
      columnLineDash: config.columnLineDash ?? config.cellBorderDash ?? false,
    },
    isPrimaryGrid: true,
  };
}
