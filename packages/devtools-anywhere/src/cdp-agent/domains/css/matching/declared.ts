import { type Context, type MatchingStyle } from '../../../core/context';
import { type SheetRegistry } from '../sheets/sheet-registry';
import { ownStyle } from '../sheets/watch/cssom-watch';
import { normalizePseudo } from '../style';
import { type Cascade } from './cascade';

/** What other domains ask of the cascade: the styles matching an element, a declared value, its container queries. */
export function exposeMatching(ctx: Context, cascade: Cascade, sheets: SheetRegistry) {
  ctx.matchingStyles = (el, pseudo) => {
    // As Chrome reads them, with getPropertyValue: a longhand of a shorthand with var() is empty.
    const declares = (decl: CSSStyleDeclaration) => (name: string) =>
      decl.getPropertyValue(name) === ''
        ? null
        : decl.getPropertyPriority(name) === 'important'
          ? 'important'
          : 'normal';
    const styles: MatchingStyle[] = [];
    // Like Chrome's element->style(), there even without a style attribute.
    const inline = (el as Partial<ElementCSSInlineStyle>).style;
    if (!pseudo && inline) styles.push({ rule: null, declares: declares(inline) });
    for (const { rule } of cascade.matchedRules(el, pseudo && normalizePseudo(pseudo)).reverse()) {
      if (rule.origin === 'user-agent' || !rule.styleSheetId || !rule.style.range) continue;
      const sheet = sheets.get(rule.styleSheetId);
      if (!sheet.ownerNode) continue;
      const decl = ownStyle(sheets.findRule(sheet, rule.style.range, 'style'));
      // Nested declarations, which have no selectors of their own, are not style rules.
      const own = rule.selectorList.selectors.length ? `${rule.styleSheetId}\n${rule.selectorList.text}` : null;
      styles.push({ rule: own, declares: declares(decl) });
    }
    return styles;
  };
  ctx.declaredValue = (el, property) => {
    const inline = (el as Partial<ElementCSSInlineStyle>).style;
    const declarations: CSSStyleDeclaration[] = inline ? [inline] : [];
    for (const { rule } of cascade.matchedRules(el).reverse()) {
      if (rule.origin === 'user-agent' || !rule.styleSheetId || !rule.style.range) continue;
      try {
        declarations.push(ownStyle(sheets.findRule(sheets.get(rule.styleSheetId), rule.style.range, 'style')));
      } catch {}
    }
    // Highest priority first: an important declaration wins over normal ones. A shorthand with
    // var() declares its longhands too, which read as '' until substituted: none to give then.
    const declares = (d: CSSStyleDeclaration) =>
      d.getPropertyValue(property) !== '' || Array.prototype.includes.call(d, property);
    const winner =
      declarations.find(d => d.getPropertyPriority(property) === 'important') ?? declarations.find(declares);
    return winner?.getPropertyValue(property) || null;
  };
  ctx.containerQueries = els =>
    cascade.forRequest(() =>
      els.map(el => cascade.matchedRules(el).flatMap(({ rule }) => rule.containerQueries ?? []))
    );
}
