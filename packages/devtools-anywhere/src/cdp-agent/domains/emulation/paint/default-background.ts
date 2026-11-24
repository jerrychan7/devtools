// Emulation.setDefaultBackgroundColorOverride on screen: Chrome paints the color where the page has
// no background of its own, its root's and body's being transparent; the page's styles do not change.
// Here, an element of ours below everything else of the top document (fixed, the lowest z-index of
// the root's stacking context), shown while neither the root nor the body has a background: one the
// body has is the canvas's then, which ours would cover. Checked on each frame while set.
import { frames } from '../../../core/frames/frames';
import { markOwn } from '../../../core/nodes/nodes';
import { styleOf } from '../../../core/realm';

let color: string | undefined;
let layer: HTMLElement | undefined;
let frame = 0;
/** The style last written to the element. */
let written = '';

/** Whether an element's background shows nothing: no color, no image. */
function bare(el: Element | null): boolean {
  if (!el) return true;
  const style = styleOf(el);
  return /^(transparent|rgba\(.*,\s*0\))$/.test(style.backgroundColor) && style.backgroundImage === 'none';
}

function check() {
  frame = 0;
  if (color === undefined) return;
  // The page's own document, which Chrome's override paints behind: the top frame's.
  const doc = frames.top.document;
  const root = doc.documentElement;
  const show = bare(root) && bare(doc.body);
  if (!layer || layer.ownerDocument !== doc) {
    layer?.remove();
    layer = doc.createElement('div');
    markOwn(layer);
    written = '';
  }
  // Written only when it changes: the page's observers would see each write.
  const css = `position:fixed!important;inset:0!important;z-index:-2147483648!important;pointer-events:none!important;background:${color}!important;display:${show ? 'block' : 'none'}!important`;
  if (css !== written) layer.style.cssText = written = css;
  if (layer.parentNode !== root) root.append(layer);
  frame = requestAnimationFrame(check);
}

/** Paints `css` behind the page, or with undefined, stops. */
export function paintDefaultBackground(css: string | undefined): void {
  color = css;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  if (css === undefined) {
    layer?.remove();
    written = '';
    return;
  }
  check();
}
