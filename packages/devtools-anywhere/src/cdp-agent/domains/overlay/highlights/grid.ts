// The grid overlay's data, as Blink gives it to Chrome's overlay (`gridInfo`, drawn by
// inspector_overlay's drawLayoutGridHighlight): a port of BuildGridInfoForGrid and its helpers
// (inspector_highlight.cc), Blink's quirks included, from the layout grid-layout.ts works out.
// Like Blink's, the coordinates are logical ones taken as physical (x along the inline axis, y
// along the block axis): the overlay turns the drawing for vertical writing modes.
import type { Protocol } from 'devtools-protocol';
import { borderBoxToTop } from '../../dom/dom';
import { linePath, rectPath, rotationOf, type PathCommands } from './common';
import { gridLayout, type DeclaredValue, type GridAxis } from './grid-layout';

type Point = { x: number; y: number };

/** A color as Blink serializes it (SerializeAsCSSColor), or undefined for none or transparent black. */
function color(c: Protocol.DOM.RGBA | undefined): string | undefined {
  if (!c) return undefined;
  const a = c.a ?? 1;
  if (!c.r && !c.g && !c.b && !a) return undefined;
  return a === 1 ? `rgb(${c.r}, ${c.g}, ${c.b})` : `rgba(${c.r}, ${c.g}, ${c.b}, ${a})`;
}

/** The config as Blink reads it (ToGridHighlightConfig) and gives it back (BuildGridHighlightConfigInfo). */
function configInfo(config: Protocol.Overlay.GridHighlightConfig) {
  // The deprecated cell border stands for the lines when neither of them is given.
  const legacyDash = config.rowLineDash === undefined && config.columnLineDash === undefined;
  const legacyColor = !config.rowLineColor && !config.columnLineColor;
  const colors = {
    gridBorderColor: color(config.gridBorderColor),
    rowLineColor: color(legacyColor ? config.cellBorderColor : config.rowLineColor),
    columnLineColor: color(legacyColor ? config.cellBorderColor : config.columnLineColor),
    rowGapColor: color(config.rowGapColor),
    columnGapColor: color(config.columnGapColor),
    rowHatchColor: color(config.rowHatchColor),
    columnHatchColor: color(config.columnHatchColor),
    areaBorderColor: color(config.areaBorderColor),
    gridBackgroundColor: color(config.gridBackgroundColor),
  };
  return {
    gridBorderDash: !!config.gridBorderDash,
    rowLineDash: !!(legacyDash ? config.cellBorderDash : config.rowLineDash),
    columnLineDash: !!(legacyDash ? config.cellBorderDash : config.columnLineDash),
    showGridExtensionLines: !!config.showGridExtensionLines,
    showPositiveLineNumbers: !!config.showPositiveLineNumbers,
    showNegativeLineNumbers: !!config.showNegativeLineNumbers,
    showAreaNames: !!config.showAreaNames,
    showLineNames: !!config.showLineNames,
    ...Object.fromEntries(Object.entries(colors).filter(([, value]) => value !== undefined)),
  };
}

/**
 * The grid overlay's data for a grid container, or null for an element that is none or is not
 * rendered (in a hidden iframe, say), as in Chrome. `declared` reads the authored track sizes.
 */
export function gridHighlight(el: Element, config: Protocol.Overlay.GridHighlightConfig, declared?: DeclaredValue) {
  if (!el.getClientRects().length) return null;
  const { m, width, height } = borderBoxToTop(el);
  const layout = gridLayout(el, declared, width, height);
  if (!layout) return null;
  const { columns, rows } = layout;
  const cols = columns.positions;
  const back = cols[cols.length - 1] ?? 0;
  const front = cols[0] ?? 0;
  // Blink's rtl_offset: the columns are mirrored around the inline end's border and padding.
  const rtl = layout.rtl ? layout.inlineSize - back - layout.inlineEndInset : null;
  /** GetPositionForTrackAt: columns translated for right to left. */
  const at = (axis: GridAxis, i: number) => {
    const p = axis.positions[i] ?? 0;
    return axis === columns && rtl !== null ? back + front - p : p;
  };
  const isColumns = (axis: GridAxis) => axis === columns;
  /** A point along `axis` at `main`, at `alt` along the other. */
  const point = (axis: GridAxis, main: number, alt: number): Point => {
    const p = m.transformPoint(isColumns(axis) ? { x: main, y: alt } : { x: alt, y: main });
    return { x: p.x, y: p.y };
  };
  const other = (axis: GridAxis) => (isColumns(axis) ? rows : columns);
  const altStart = (axis: GridAxis) => at(other(axis), 0) + (!isColumns(axis) && rtl !== null ? rtl : 0);
  const shift = (axis: GridAxis) => (isColumns(axis) && rtl !== null ? rtl : 0);
  const sign = (axis: GridAxis) => (isColumns(axis) && rtl !== null ? -1 : 1);

  function trackSizes(axis: GridAxis) {
    const p = axis.positions;
    const authored = axis.authored();
    const alt = altStart(axis);
    const out = [];
    for (let i = 1; i < p.length; i++) {
      const current = at(axis, i);
      const previous = at(axis, i - 1);
      const gap = i < p.length - 1 ? axis.gap : 0;
      const backwards = isColumns(axis) && rtl !== null;
      const size = backwards ? previous - current - gap : current - previous - gap;
      const main = backwards ? shift(axis) + previous - size / 2 : previous + size / 2;
      out.push({
        ...point(axis, main, alt),
        computedSize: size,
        ...(i - 1 < authored.length && { authoredSize: authored[i - 1] }),
      });
    }
    return out;
  }

  function positiveNumbers(axis: GridAxis) {
    const p = axis.positions;
    const alt = altStart(axis);
    const out: Point[] = [];
    for (let i = Math.max(axis.explicitStart, 0); i < p.length; i++) {
      const offset = axis.gap === 0 || i === 0 || i === p.length - 1 ? 0 : (sign(axis) * axis.gap) / 2;
      out.push(point(axis, at(axis, i) + shift(axis) - offset, alt));
    }
    return out;
  }

  function negativeNumbers(axis: GridAxis) {
    const p = axis.positions;
    const alts = other(axis).positions;
    if (!p.length || !alts.length) return [];
    const alt = at(other(axis), alts.length - 1) + (!isColumns(axis) && rtl !== null ? rtl : 0);
    const end = axis.explicitEnd;
    const out = [point(axis, at(axis, 0) + shift(axis), alt)];
    for (let i = 1; i <= end && i < p.length; i++) {
      const offset = axis.gap === 0 || (i === end && i === p.length - 1) ? 0 : (sign(axis) * axis.gap) / 2;
      out.push(point(axis, at(axis, i) + shift(axis) - offset, alt));
    }
    return out;
  }

  function lineNames(axis: GridAxis) {
    const p = axis.positions;
    if (!other(axis).positions.length) return [];
    // Unlike the numbers, neither the other axis's start nor these lines get the RTL offset.
    const alt = at(other(axis), 0);
    const out = [];
    // The indexes count from the explicit grid's start, taken as the first track's (as Blink does).
    for (const map of [axis.names, axis.implicitNames])
      for (const [name, lines] of map)
        for (const index of lines) {
          if (index >= p.length) continue;
          const offset = index > 0 && index < p.length - 1 ? (sign(axis) * axis.gap) / 2 : 0;
          out.push({ ...point(axis, at(axis, index) - offset, alt), name });
        }
    return out;
  }

  /** BuildTrackPaths: each track's start line, and its end line too where a gap or the end follows. */
  function trackPaths(axis: GridAxis, spanStart: number, spanSize: number): PathCommands {
    const p = axis.positions;
    const out: PathCommands = [];
    for (let i = 1; i < p.length; i++) {
      let start = at(axis, i - 1);
      const size = (p[i] ?? 0) - (p[i - 1] ?? 0) - (i !== p.length - 1 ? axis.gap : 0);
      if (isColumns(axis) && rtl !== null) start += rtl - size;
      const drawEnd = (isColumns(axis) && rtl !== null ? i === 1 : i === p.length - 1) || axis.gap > 0;
      // A collapsed track's is negative (its gutter collapsed too): its quad has no size.
      const extent = Math.max(size, 0);
      if (isColumns(axis)) {
        const [left, right, top, bottom] = [start, start + extent, spanStart, spanStart + spanSize];
        out.push(...linePath(m, left, top, left, bottom));
        if (drawEnd) out.push(...linePath(m, right, bottom, right, top));
      } else {
        const [left, right, top, bottom] = [spanStart, spanStart + spanSize, start, start + extent];
        out.push(...linePath(m, left, top, right, top));
        if (drawEnd) out.push(...linePath(m, right, bottom, left, bottom));
      }
    }
    return out;
  }

  function gapPaths(axis: GridAxis, spanStart: number, spanSize: number): PathCommands {
    const p = axis.positions;
    const out: PathCommands = [];
    for (let i = 1; i < p.length - 1; i++) {
      if (!isColumns(axis)) {
        const start = (p[i] ?? 0) - axis.gap;
        out.push(...rectPath(m, spanStart, start, spanStart + spanSize, start + axis.gap));
      } else {
        const start = at(axis, i) + (rtl !== null ? rtl : -axis.gap);
        out.push(...rectPath(m, start, spanStart, start + axis.gap, spanStart + spanSize));
      }
    }
    return out;
  }

  function areaPaths() {
    const out: Record<string, PathCommands> = {};
    const rowGap = rows.gap;
    const columnGap = columns.gap;
    const nc = cols.length;
    const nr = rows.positions.length;
    for (const [name, area] of layout?.areas ?? []) {
      const [c0, c1] = area.columns;
      const [r0, r1] = area.rows;
      if (c0 >= nc || c1 >= nc || r0 >= nr || r1 >= nr) continue;
      let startColumn = at(columns, c0);
      let endColumn = at(columns, c1);
      const startRow = at(rows, r0);
      const endRow = at(rows, r1) - (r1 === nr - 1 ? 0 : rowGap);
      const columnGapOffset = c1 === nc - 1 ? 0 : columnGap;
      if (rtl !== null) {
        startColumn += rtl;
        endColumn += rtl + columnGapOffset;
      } else endColumn -= columnGapOffset;
      out[name] = rectPath(m, startColumn, startRow, endColumn, endRow);
    }
    return out;
  }

  const rowLeft = front + (rtl ?? 0);
  const rowWidth = back - front;
  const columnTop = rows.positions[0] ?? 0;
  const columnHeight = (rows.positions[rows.positions.length - 1] ?? 0) - columnTop;
  const root = m.transformPoint({ x: layout.contentOffset[0], y: layout.contentOffset[1] });
  return {
    rotationAngle: rotationOf(m),
    writingMode: layout.writingMode,
    ...(config.showTrackSizes && { columnTrackSizes: trackSizes(columns), rowTrackSizes: trackSizes(rows) }),
    rows: trackPaths(rows, rowLeft, rowWidth),
    rowGaps: gapPaths(rows, rowLeft, rowWidth),
    ...(layout.writingMode === 'vertical-lr' && { writingModeRoot: { x: root.x, y: root.y } }),
    columns: trackPaths(columns, columnTop, columnHeight),
    columnGaps: gapPaths(columns, columnTop, columnHeight),
    ...(config.showPositiveLineNumbers && {
      positiveRowLineNumberPositions: positiveNumbers(rows),
      positiveColumnLineNumberPositions: positiveNumbers(columns),
    }),
    ...(config.showNegativeLineNumbers && {
      negativeRowLineNumberPositions: negativeNumbers(rows),
      negativeColumnLineNumberPositions: negativeNumbers(columns),
    }),
    ...(config.showAreaNames && { areaNames: areaPaths() }),
    ...(config.showLineNames && { rowLineNameOffsets: lineNames(rows), columnLineNameOffsets: lineNames(columns) }),
    gridBorder: rectPath(m, rowLeft, columnTop, rowLeft + rowWidth, columnTop + columnHeight),
    gridHighlightConfig: configInfo(config),
    isPrimaryGrid: true,
  };
}
