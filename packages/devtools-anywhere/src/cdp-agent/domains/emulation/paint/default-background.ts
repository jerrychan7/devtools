// Emulation.setDefaultBackgroundColorOverride on screen: Chrome paints the color where the page has
// no background of its own, its root's and body's being transparent; the page's styles and DOM do not
// change. Here, the root's ::before of the top document (its ::after when the page styles ::before),
// fixed and at the lowest z-index of the root's stacking context, from a style sheet of ours adopted
// hidden from the page (core/nodes/adopted.ts): no element the page's queries or mutation observers see,
// and no pseudo-element the page styles. Shown while neither the root nor the body has a background: one
// the body has is the canvas's then, which ours would cover. Checked on each frame while set, with our
// sheet left out of what is read. A page styling both pseudo-elements gets the root's own background
// instead, which getComputedStyle() shows.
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

/** Whether the page's own styles give the root's pseudo-element `pseudo` a box. */
function used(root: Element, pseudo: '::before' | '::after'): boolean {
  const content = styleOf(root, pseudo).content;
  return content !== 'none' && content !== 'normal';
}

/** The rule painting `color` behind the page, on what the page leaves free, or '' for none. */
function rule(doc: Document, color: string): string {
  const root = doc.documentElement;
  if (!root || !bare(root) || !bare(doc.body)) return '';
  const layer = `content:''!important;display:block!important;position:fixed!important;inset:0!important;z-index:-2147483648!important;pointer-events:none!important;background:${color}!important`;
  for (const pseudo of ['::before', '::after'] as const) if (!used(root, pseudo)) return `:root${pseudo}{${layer}}`;
  // Both styled by the page: the root's own background, which getComputedStyle() then shows.
  return `:root{background-color:${color}!important}`;
}

function check() {
  frame = 0;
  if (color === undefined) return;
  // The page's own document, which Chrome's override paints behind: the top frame's.
  const doc = frames.top.document;
  const root = doc.documentElement;
  if (adopted && adopted.doc !== doc) {
    adopted.remove();
    adopted = undefined;
  }
  if (root && !adopted) {
    const sheet = new (realmOf(root).CSSStyleSheet)();
    adopted = { doc, sheet, remove: hideAdopted(doc, sheet), css: '' };
  }
  if (adopted) {
    // The page's styles alone decide: ours is left out while they are read.
    adopted.sheet.disabled = true;
    const css = rule(doc, color);
    adopted.sheet.disabled = false;
    // Written only when it changes.
    if (adopted.css !== css) {
      adopted.sheet.replaceSync(css);
      adopted.css = css;
    }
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
