// Emulation.setDefaultBackgroundColorOverride on screen: Chrome paints the color where the page has
// no background of its own, its root's and body's being transparent; the page's styles and DOM do not
// change. Here, the root's ::before of the top document, fixed and at the lowest z-index of the root's
// stacking context, from a style sheet of ours adopted hidden from the page (core/nodes/adopted.ts): no
// element the page's queries or mutation observers see. Shown while neither the root nor the body has
// a background: one the body has is the canvas's then, which ours would cover. Checked on each frame
// while set. A ::before of the root the page styles itself is replaced meanwhile.
import { frames } from '../../../core/frames/frames';
import { hideAdopted } from '../../../core/nodes/adopted';
import { realmOf, styleOf } from '../../../core/realm';

let color: string | undefined;
let frame = 0;
/** The sheet in the top document, with the function taking it out, and the rule it has. */
let adopted: { doc: Document; sheet: CSSStyleSheet; remove: () => void; css: string } | undefined;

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
  const show = !!root && bare(root) && bare(doc.body);
  const css = show
    ? `:root::before{content:''!important;display:block!important;position:fixed!important;inset:0!important;z-index:-2147483648!important;pointer-events:none!important;background:${color}!important}`
    : '';
  if (adopted && adopted.doc !== doc) {
    adopted.remove();
    adopted = undefined;
  }
  if (root && !adopted) {
    const sheet = new (realmOf(root).CSSStyleSheet)();
    adopted = { doc, sheet, remove: hideAdopted(doc, sheet), css: '' };
  }
  // Written only when it changes.
  if (adopted && adopted.css !== css) {
    adopted.sheet.replaceSync(css);
    adopted.css = css;
  }
  frame = requestAnimationFrame(check);
}

/** Paints `css` behind the page, or with undefined, stops. */
export function paintDefaultBackground(css: string | undefined): void {
  color = css;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  if (css === undefined) {
    adopted?.remove();
    adopted = undefined;
    return;
  }
  check();
}
