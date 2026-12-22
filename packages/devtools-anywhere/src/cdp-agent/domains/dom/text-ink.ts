// A text node's ink past its line boxes, which Blink's highlight of it takes in: the overlay draws
// the text's visual overflow rect, the union of its line boxes and of each line's ink bounds.
// Measured on Chrome 159: on Linux the ink is enclosed in whole pixels from the line's start, and
// glyphs such as Liberation Sans's `w` or `e` ink a pixel past their advance; on macOS it stays
// within the line boxes of the same text, unrounded.
import type { Box } from '../../core/frames/geometry';
import { platformOf } from '../../core/platform';
import { documentOf, realmOf, styleOf } from '../../core/realm';

/** Past this length, a text's ink is not measured: its lines' boxes stand for it. */
const MAX_LENGTH = 5000;

/** By realm: a canvas to measure text with. */
type Realm = ReturnType<typeof realmOf>;
const contexts = new WeakMap<Realm, OffscreenCanvasRenderingContext2D | null>();

function contextFor(win: Realm): OffscreenCanvasRenderingContext2D | null {
  if (!contexts.has(win)) {
    const Canvas = win.OffscreenCanvas;
    contexts.set(win, typeof Canvas === 'function' ? new Canvas(1, 1).getContext('2d') : null);
  }
  return contexts.get(win) ?? null;
}

/**
 * The line boxes `boxes` of `text` (in the coordinates `local` maps client rects to, the order
 * getClientRects gives them in), each grown to its ink as Blink encloses it. The boxes as they are
 * for text whose ink cannot be told here: vertical or right-to-left, transformed into a shape the
 * mapping does not give back, too long.
 */
export function inkedLineBoxes(text: Text, boxes: Box[], local: (rects: DOMRect[]) => Box[] | null): Box[] {
  const parent = text.parentElement;
  if (!parent || !boxes.length || text.length > MAX_LENGTH) return boxes;
  const style = styleOf(parent);
  if (style.writingMode !== 'horizontal-tb' || style.direction !== 'ltr') return boxes;
  const context = contextFor(realmOf(text));
  if (!context) return boxes;
  const range = documentOf(text).createRange();
  /** The local box of the character at `i`, if it shows. */
  const charBox = (i: number): Box | null => {
    range.setStart(text, i);
    range.setEnd(text, i + 1);
    const rect = Array.from(range.getClientRects()).find(r => r.width > 0);
    return rect ? (local([rect])?.[0] ?? null) : null;
  };
  /** The line a character is on: the box its middle is in, -1 for one that does not show. */
  const lineOf = (i: number): number => {
    const box = charBox(i);
    if (!box) return -1;
    const middle = (box.top + box.bottom) / 2;
    return boxes.findIndex(b => middle >= b.top && middle <= b.bottom);
  };
  // Each line's first character: the first that shows on it or a later line, by bisection.
  const firstOn = (line: number, from: number): number => {
    let [low, high] = [from, text.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      let at = mid;
      let found = -1;
      while (at < high && (found = lineOf(at)) === -1) at++;
      if (found === -1 || found >= line) high = mid;
      else low = at + 1;
    }
    return low;
  };
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  context.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
  context.wordSpacing = style.wordSpacing === 'normal' ? '0px' : style.wordSpacing;
  const transform = (s: string) =>
    style.textTransform === 'uppercase' ? s.toUpperCase() : style.textTransform === 'lowercase' ? s.toLowerCase() : s;
  const whole = platformOf(realmOf(text)) === 'linux';
  const [down, up] = whole ? [Math.floor, Math.ceil] : [(v: number) => v, (v: number) => v];
  const out: Box[] = [];
  let start = 0;
  for (let line = 0; line < boxes.length; line++) {
    const box = boxes[line] as Box;
    const end = line + 1 < boxes.length ? firstOn(line + 1, start) : text.length;
    const shown = transform(text.data.slice(start, end).replace(/\s+/g, ' '));
    const first = shown.trim() ? charBox(start + text.data.slice(start, end).search(/\S/)) : null;
    start = end;
    if (!first) {
      out.push(box);
      continue;
    }
    const m = context.measureText(shown.trim());
    // From the line's start: Blink encloses the ink in the text fragment's own pixels.
    const at = first.left - box.left;
    const ascent = m.fontBoundingBoxAscent;
    out.push({
      left: box.left + Math.min(0, down(at - m.actualBoundingBoxLeft)),
      right: box.left + Math.max(box.right - box.left, up(at + m.actualBoundingBoxRight)),
      top: box.top + Math.min(0, down(ascent - m.actualBoundingBoxAscent)),
      bottom: box.top + Math.max(box.bottom - box.top, up(ascent + m.actualBoundingBoxDescent)),
    });
  }
  return out;
}
