import type { Protocol } from 'devtools-protocol';
import { documentOf, isCssom, isDocument, isNode, isShadowRoot, realmOf } from '../../../core/realm';
import { type PseudoType } from '../../../core/nodes/nodes';
import { type Context } from '../../../core/context';
import { type SheetRegistry } from '../sheets/sheet-registry';
import { type RuleView } from './rule-view';

/**
 * The @keyframes of the element's animations, as Chrome's FindKeyframesRule: of the element's
 * own shadow tree, then of its tree, then of its document, the last of each name in effect (not
 * in a disabled sheet, nor under a media or condition that does not apply), in their order.
 */
export function keyframesOf(
  nodes: Context['nodes'],
  sheets: SheetRegistry,
  rules: RuleView,
  el: Element,
  pseudo: PseudoType | null
): Protocol.CSS.CSSKeyframesRule[] {
  const value = realmOf(el).getComputedStyle(el, pseudo ? `::${pseudo}` : null).animationName;
  const names = [...new Set(value.split(',').map(n => n.trim()))].filter(n => n && n !== 'none');
  if (!names.length) return [];
  const scopes = [nodes.shadowRootOf(el), el.getRootNode(), documentOf(el)];
  const byTree = new Map(sheets.trees().map(({ tree, sheets }) => [tree, sheets]));
  const found = new Map<string, { sheet: CSSStyleSheet; rule: CSSKeyframesRule }>();
  const inScope = new Map<string, { sheet: CSSStyleSheet; rule: CSSKeyframesRule }>();
  const realm = realmOf(el);
  const applies = (media: MediaList) => !media.mediaText || realm.matchMedia(media.mediaText).matches;
  const walk = (sheet: CSSStyleSheet, list: CSSRule[]) => {
    for (const rule of list)
      if (isCssom(rule, 'CSSKeyframesRule')) inScope.set(rule.name, { sheet, rule });
      else if (isCssom(rule, 'CSSImportRule')) {
        if (rule.styleSheet && applies(rule.media)) walk(rule.styleSheet, sheets.rulesOf(rule.styleSheet));
      } else if (isCssom(rule, 'CSSMediaRule')) {
        if (applies(rule.media)) walk(sheet, sheets.rulesOf(rule));
      } else if (isCssom(rule, 'CSSSupportsRule')) {
        if (realm.CSS.supports(rule.conditionText)) walk(sheet, sheets.rulesOf(rule));
      } else if (isCssom(rule, 'CSSGroupingRule')) walk(sheet, sheets.rulesOf(rule));
  };
  for (const scope of new Set(scopes)) {
    const list = isNode(scope) && (isDocument(scope) || isShadowRoot(scope)) ? byTree.get(scope) : undefined;
    inScope.clear();
    for (const sheet of list ?? []) if (!sheet.disabled && applies(sheet.media)) walk(sheet, sheets.rulesOf(sheet));
    for (const [name, f] of inScope) if (!found.has(name)) found.set(name, f);
  }
  return names.flatMap(name => {
    const f = found.get(name);
    return f ? [rules.keyframes(f.sheet, f.rule)] : [];
  });
}
