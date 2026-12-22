import type { Protocol } from 'devtools-protocol';
import { isCssom, isHtmlElement, isNode, isSvgElement } from '../../core/realm';
import { type Context } from '../../core/context';
import { CdpError } from '../../core/session';
import { nativeCall } from '../../core/natives';
import { type Action, type History } from '../../core/nodes/history';
import { shownAttribute } from '../../core/nodes/written-attributes';
import { keepBlock } from '../emulation/rewrite/rewrite';
import { shownCssText } from '../emulation/rewrite/shown-style';
import { type RuleView } from './matching/rule-view';
import {
  OUT_OF_BOUNDS,
  RANGE_MISMATCH,
  type SheetRegistry,
  assertOrdered,
  isConstructed,
} from './sheets/sheet-registry';
import { offsetsOf } from './sheets/text/ranges';
import { ROOT } from './sheets/parse/css-outline';
import { outline } from './sheets/parse/css-outline-wasm';
import {
  editedBy,
  noteWritten,
  ownCall,
  ownEdit,
  ownSet,
  ownSheet,
  ownSheetText,
  ownStyle,
} from './sheets/watch/cssom-watch';
import { type CSSStyle, INLINE_PREFIX, INVALID_STYLE, buildStyle, setStyleText, styleTextFits, sources } from './style';

/**
 * The CSS domain's edits of style sheets and inline styles (css.ts): each recorded for DOM.undo,
 * and the sheet's text kept in step with its CSSOM.
 */
export function sheetEditor(
  ctx: Context,
  sheets: SheetRegistry,
  rules: RuleView,
  history: History,
  stylesChanged: () => void
) {
  /** The edits of a setStyleTexts so far, recorded once all are applied; null outside of one. */
  let batch: { revert: () => void; action: Action }[] | null = null;

  /** Runs `apply` and records it for DOM.undo, `revert` taking it back. */
  function perform(apply: () => void, revert: () => void) {
    apply();
    const action: Action = {
      undo: () => {
        revert();
        stylesChanged();
      },
      redo: () => {
        apply();
        stylesChanged();
      },
    };
    if (batch) batch.push({ revert, action });
    else history.record(action);
  }

  /** Rules of fetched copies are shown, but editing them would not affect the page. */
  function assertEditable(sheet: CSSStyleSheet) {
    if (sheets.isCopy(sheet)) throw new CdpError('This style sheet comes from another origin and cannot be edited');
  }

  function applyEdit(edit: Protocol.CSS.StyleDeclarationEdit): CSSStyle {
    if (edit.styleSheetId.startsWith(INLINE_PREFIX)) {
      const el = ctx.nodes.getByBackendId(Number(edit.styleSheetId.slice(INLINE_PREFIX.length)));
      if (!isNode(el) || !(isHtmlElement(el) || isSvgElement(el))) throw new CdpError('Node not found');
      // As the page wrote it: an undo gives the page's text back, not the one the emulation rewrote.
      const old = shownAttribute(el, 'style', nativeCall<string | null>(el, 'getAttribute', 'style'));
      const oldSource = sources.get(el.style);
      if (!styleTextFits(edit.text)) throw new CdpError(INVALID_STYLE); // As Chrome, as for a rule's.
      perform(
        () => setStyleText(el.style, edit.text, () => nativeCall(el, 'setAttribute', 'style', edit.text)),
        () => {
          if (old === null) nativeCall(el, 'removeAttribute', 'style');
          else nativeCall(el, 'setAttribute', 'style', old);
          if (oldSource) sources.set(el.style, oldSource);
          else sources.delete(el.style);
        }
      );
      return buildStyle(edit.styleSheetId, el.style, 0, 0);
    }
    const sheet = sheets.get(edit.styleSheetId);
    assertEditable(sheet);
    const rule = sheets.findRule(sheet, edit.range, 'style');
    if (!styleTextFits(edit.text)) throw new CdpError(INVALID_STYLE);
    const style = ownStyle(rule);
    const old = shownCssText(style);
    // Put back by what the page wrote the block in, where its text does not hold what it declares.
    const putBack = keepBlock(style, old);
    const oldSource = sources.get(style);
    editSheet(
      sheet,
      splice(sheet, edit.range, edit.text),
      () => {
        setStyleText(style, edit.text, () => ownSet(style, 'cssText', edit.text));
        // The text is kept as the one the style was last written in, for the emulation's rewrites.
        noteWritten(style, edit.text);
      },
      () => {
        putBack();
        if (oldSource) sources.set(style, oldSource);
        else sources.delete(style);
      },
      edit.range
    );
    return rules.ruleStyle(sheet, rule);
  }

  /** The text of the sheet with `range` replaced by `insert`, as written; null without one. */
  const splice =
    (sheet: CSSStyleSheet, range: Protocol.CSS.SourceRange, insert: string) =>
    (text: string | null): string | null => {
      const source = sheets.sourceOf(sheet);
      const offsets = source && offsetsOf(source, range);
      return text !== null && offsets ? text.slice(0, offsets[0]) + insert + text.slice(offsets[1]) : null;
    };

  /**
   * Edits a sheet through the CSSOM with `apply` (`revert` undoes it), and its text the same way:
   * `next` gives the new one from the old, null when the text is not known. The edit is the
   * CSS domain's own: no CSS.styleSheetChanged for it. `recorded` tells whether `apply` or `revert`
   * recorded the text it left itself, with its rules paired.
   */
  function editSheet(
    sheet: CSSStyleSheet,
    next: (text: string | null) => string | null,
    apply: () => void,
    revert: () => void,
    span?: Protocol.CSS.SourceRange,
    recorded?: () => boolean
  ) {
    const source = sheets.sourceOf(sheet);
    const before = source?.text ?? null;
    const after = next(before);
    // A change of a part of the text: only the rule around it is outlined again.
    const offsets = source && span && offsetsOf(source, span);
    const record = (text: string | null) =>
      text === null ? sheets.texts.invalidate(sheet) : sheets.texts.set(sheet, text);
    // The generation of the text this edit left (-1: not made yet): undo and redo put back theirs
    // only if no one (a session, the page) changed it since; the text is unknown otherwise, and
    // stays so for later ones (-2).
    let left = -1;
    // Told before the edit, which may record its text itself (`recorded`).
    const fresh = () => sheets.texts.generation(sheet) === left;
    const restore = (text: string | null, unchanged: boolean) => {
      const known = unchanged ? text : null;
      if (known === null || !recorded?.()) record(known);
      left = known === null ? -2 : sheets.texts.generation(sheet);
      editedBy(sheets, sheet, known ?? undefined);
    };
    perform(
      () => {
        const unchanged = fresh();
        ownEdit(apply);
        if (left !== -1) return restore(after, unchanged);
        if (offsets && before !== null && after !== null)
          sheets.texts.splice(
            sheet,
            offsets[0],
            offsets[1],
            after.slice(offsets[0], after.length - (before.length - offsets[1]))
          );
        else if (after === null || !recorded?.()) record(after);
        left = sheets.texts.generation(sheet);
        editedBy(sheets, sheet, after ?? undefined);
      },
      () => {
        const unchanged = fresh();
        ownEdit(revert);
        restore(before, unchanged);
      }
    );
  }

  /**
   * The rule `is` picks whose prelude (condition, key) is at `range`: only the text the sheet was
   * written in has ranges for them.
   */
  function atPrelude(sheet: CSSStyleSheet, range: Protocol.CSS.SourceRange, is: (r: CSSRule) => boolean): CSSRule {
    assertOrdered(range);
    const source = sheets.sourceOf(sheet);
    const offsets = source && offsetsOf(source, range);
    if (source && !offsets) throw new CdpError(OUT_OF_BOUNDS);
    if (source && offsets)
      for (const [r, node] of source.nodes)
        if (is(r) && source.outline.preludeStart(node) === offsets[0] && source.outline.preludeEnd(node) === offsets[1])
          return r;
    throw new CdpError(RANGE_MISMATCH);
  }

  /**
   * Writes a group rule's condition as given. Its CSSOM has no setter for it (@supports,
   * @container, @scope): the rule is replaced by one parsed from its text with the new condition.
   */
  function setPrelude(
    sheet: CSSStyleSheet,
    range: Protocol.CSS.SourceRange,
    text: string,
    is: (r: CSSRule) => boolean
  ): CSSRule {
    assertEditable(sheet);
    let current = atPrelude(sheet, range, is);
    const source = sheets.sourceOf(sheet);
    const node = source?.nodes.get(current);
    const parent = current.parentRule ?? current.parentStyleSheet;
    if (!source || node === undefined || !(isCssom(parent, 'CSSGroupingRule') || isCssom(parent, 'CSSStyleSheet')))
      throw new CdpError(RANGE_MISMATCH);
    const o = source.outline;
    const before = source.text.slice(o.start(node), o.end(node));
    const after =
      source.text.slice(o.start(node), o.preludeStart(node)) +
      text +
      source.text.slice(o.preludeEnd(node), o.end(node));
    // A condition that leaves the rule unparsable is refused before the rule is taken out, as
    // Chrome leaves it.
    try {
      ownCall(ownSheet(), 'insertRule', after, 0);
    } catch {
      throw new CdpError('SyntaxError Rule text is not valid.');
    }
    const swap = (ruleText: string) => {
      const i = Array.from(parent.cssRules).indexOf(current);
      ownCall(parent, 'deleteRule', i);
      ownCall(parent, 'insertRule', ruleText, i);
      current = parent.cssRules[i] ?? current;
    };
    // The rule objects change: the text is paired again whole.
    editSheet(
      sheet,
      splice(sheet, range, text),
      () => swap(after),
      () => swap(before)
    );
    stylesChanged();
    return current;
  }

  /** Starts (an array) or ends (null) the batch of a setStyleTexts. */
  function setBatch(edits: { revert: () => void; action: Action }[] | null) {
    batch = edits;
  }

  /** CSS.setStyleSheetText's edit of the sheet's text and rules. */
  function setText(sheet: CSSStyleSheet, given: string) {
    assertEditable(sheet);
    // Like Chrome, the text is the sheet's as given, invalid rules and all; that of a <style> is
    // left as it is (setting it would make another sheet). Its rules are replaced through the CSSOM.
    // Only the top-level rules whose text changed are replaced, when that can be told; the
    // others stay the same objects, and the text is recorded with them paired (`recorded`).
    let recorded = false;
    const replace = (text: string) => {
      recorded = false;
      if (isConstructed(sheet)) return ownCall<void>(sheet, 'replaceSync', text);
      if (sheets.texts.retext(sheet, text, s => sheets.rulesOf(s))) {
        recorded = true;
        return ownSheetText(sheet, text);
      }
      while (sheet.cssRules.length) ownCall(sheet, 'deleteRule', sheet.cssRules.length - 1);
      const o = outline(text);
      for (let node = o.firstChild(ROOT); node >= 0; node = o.next(node))
        try {
          ownCall(sheet, 'insertRule', text.slice(o.start(node), o.end(node)), sheet.cssRules.length);
        } catch {
          // Dropped, as the parser drops it.
        }
      ownSheetText(sheet, text);
    };
    const old = sheets.text(sheet);
    editSheet(
      sheet,
      () => given,
      () => replace(given),
      () => replace(old),
      undefined,
      () => recorded
    );
  }

  /** CSS.addRule. */
  function addRule(params: Protocol.CSS.AddRuleRequest): Protocol.CSS.AddRuleResponse {
    const sheet = sheets.get(params.styleSheetId);
    assertEditable(sheet);
    // Like Chrome, a location is a range: one that starts past its end is refused first.
    assertOrdered(params.location);
    // Like Chrome, a location in an @media (or another group rule) puts the rule in it.
    const { startLine, startColumn } = params.location;
    const entries = sheets.entries(sheet).map(e => e.rule);
    const onLine = entries.find(r => sheets.ruleId(sheet, r) === startLine);
    let parent: CSSStyleSheet | CSSGroupingRule = sheet;
    let at = -1;
    const source = sheets.sourceOf(sheet);
    if (source) {
      // Where the text is inserted, as written: after the rules before it, in the innermost group
      // rule (not a style rule: addRule does not nest) around it.
      const offset = offsetsOf(source, params.location)?.[0];
      if (offset === undefined) throw new CdpError(OUT_OF_BOUNDS);
      const around = (r: CSSRule) => {
        const node = source.nodes.get(r);
        const o = source.outline;
        return (
          node !== undefined && o.blockStart(node) >= 0 && o.blockStart(node) < offset && offset < o.blockEnd(node)
        );
      };
      for (let inner = Array.from(parent.cssRules).find(around); inner;) {
        if (!isCssom(inner, 'CSSGroupingRule') || isCssom(inner, 'CSSStyleRule')) break;
        parent = inner;
        inner = Array.from(parent.cssRules).find(around);
      }
      at = Array.from(parent.cssRules).filter(r => {
        const node = source.nodes.get(r);
        return (node === undefined ? offset : source.outline.start(node)) < offset;
      }).length;
    } else if (onLine) {
      // Before the rule at `location`, or after it when the location is inside it (in the
      // serialized text, rules are one per line).
      // The group rule (not a style rule: addRule does not nest) the rule is in.
      let child: CSSRule = onLine;
      for (let p = child.parentRule; p; child = p, p = p.parentRule)
        if (isCssom(p, 'CSSGroupingRule') && !isCssom(p, 'CSSStyleRule')) {
          parent = p;
          break;
        }
      at = Array.from(parent.cssRules).indexOf(child) + (startColumn === 0 ? 0 : 1);
    } else {
      // Before the top-level rule of the next style rule.
      let next: CSSRule | null | undefined = entries.find(r => sheets.ruleId(sheet, r) > startLine);
      while (next?.parentRule) next = next.parentRule;
      at = next ? Array.from(sheet.cssRules).indexOf(next) : -1;
    }
    // As measured in Chrome 156, a rule asked for before @namespace rules (which only @import may
    // precede) goes in after them, its text still where asked; one before an @import is refused.
    if (parent === sheet) while (at >= 0 && isCssom(sheet.cssRules[at], 'CSSNamespaceRule')) at++;
    const target = parent;
    // Like Chrome, the text goes in as it is, where asked (taken before the CSSOM changes).
    const before = source?.text ?? null;
    const after = splice(sheet, params.location, params.ruleText)(before);
    let index: number;
    try {
      index = ownCall<number>(target, 'insertRule', params.ruleText, at < 0 ? target.cssRules.length : at);
    } catch (e) {
      // By name: the sheet may be another frame's, with a DOMException of its own. Chrome 156's
      // messages: a rule before an @import, and one that cannot be in a group rule (@import).
      if ((e as { name?: unknown } | null)?.name === 'HierarchyRequestError')
        throw new CdpError(
          target === sheet
            ? `SyntaxError The rule '${params.ruleText}' could not be added in style sheet.`
            : 'SyntaxError Rule text is not valid.'
        );
      throw e;
    }
    const rule = target.cssRules[index];
    if (!isCssom(rule, 'CSSStyleRule')) {
      ownCall(target, 'deleteRule', index);
      throw new CdpError('Failed to parse rule text');
    }
    // The generation of the text left (-1: not made yet): undo and redo put back theirs only if
    // no one (a session, the page) changed it since; the text is unknown otherwise, and stays so
    // for later ones (-2).
    let left = -1;
    const record = (text: string | null) => {
      const known = left === -1 || sheets.texts.generation(sheet) === left ? text : null;
      if (known === null) sheets.texts.invalidate(sheet);
      else sheets.texts.set(sheet, known);
      left = known === null ? -2 : sheets.texts.generation(sheet);
      editedBy(sheets, sheet, known ?? undefined);
    };
    record(after);
    // A redo inserts the text the client gave, as Chrome does: the rule's own text does not hold all the rule
    // declares (a shorthand with a var() or an env() and a longhand after it reads as longhands with no value).
    const text = params.ruleText;
    // Redo inserts a new rule object, which the next undo removes.
    let added: CSSRule = rule;
    history.record({
      undo: () => {
        const at = Array.from(target.cssRules).indexOf(added);
        if (at >= 0) ownCall(target, 'deleteRule', at);
        record(before);
        stylesChanged();
      },
      redo: () => {
        const i = ownCall<number>(target, 'insertRule', text, Math.min(index, target.cssRules.length));
        added = target.cssRules[i] ?? added;
        record(after);
        stylesChanged();
      },
    });
    stylesChanged();
    return { rule: rules.cssRule(sheet, rule) };
  }

  return {
    perform,
    assertEditable,
    applyEdit,
    splice,
    editSheet,
    atPrelude,
    setPrelude,
    setBatch,
    setText,
    addRule,
  };
}
