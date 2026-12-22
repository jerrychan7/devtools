import type { Protocol } from 'devtools-protocol';
import { documentOf, isCssom, isElement, isHtml, isHtmlElement, isNode, isSvgElement, realmOf } from '../../core/realm';
import { type Context } from '../../core/context';
import { OWN_ATTRIBUTE, PSEUDO_TYPES, isOwn, markOwn, PseudoElement, type PseudoType } from '../../core/nodes/nodes';
import { parentOf } from '../../core/style/container-query';
import { CdpError } from '../../core/session';
import { nativeCall } from '../../core/natives';
import { mergedFrames } from '../../core/frames/merged-frames';
import { resolveElement } from '../dom/dom';
import { historyOf, type Action } from '../../core/nodes/history';
import { shownAttribute } from '../../core/nodes/written-attributes';
import { shownMedia } from '../emulation/rewrite/shown-style';
import { isEmulationProperty } from '../emulation/safe-area/safe-area';
import { adoptedOf, isHiddenSheet, quietly, watchAdopted, watchTrees } from '../../core/nodes/adopted';
import { environmentVariables } from './env-variables';
import { sheetEditor } from './sheet-edits';
import { keyframesOf } from './matching/keyframes';
import { exposeMatching } from './matching/declared';
import { ForcedPseudoClasses } from './matching/forced-pseudo';
import { backgroundsBehind } from './color';
import { Cascade } from './matching/cascade';
import { ComputedStyleUpdates } from './computed/computed-updates';
import { UserAgentStyles, userAgentSheetUrl } from './user-agent/user-agent';
import { RuleView } from './matching/rule-view';
import { RANGE_MISMATCH, STYLE_MISMATCH, SheetRegistry } from './sheets/sheet-registry';
import { stopWarming, warmUp } from './sheets/text/warm';
import {
  ownCall,
  ownSet,
  ownSheet,
  settle,
  useCssNatives,
  watchCssom,
  watchRealms,
  watching,
} from './sheets/watch/cssom-watch';
import { type CSSStyle, type ComputedStyleResponse, INVALID_STYLE } from './style';

/** What the CSS domain watches in the document and shadow roots for style sheet changes. */
const OBSERVED: MutationObserverInit = {
  childList: true,
  subtree: true,
  characterData: true,
  attributeFilter: ['href', 'rel', 'disabled', 'media', 'type'],
};

/**
 * Commands for a merged sandboxed iframe's nodes or style sheets go to its agent
 * (core/frames/merged-frames.ts); its style sheets come in its own CSS.styleSheetAdded, of its frame id.
 * The rest fan out: what they answer without an id (media queries) the iframe's agent answers
 * empty, as the page's does, so the page's answer is the merged one. Computed style updates of
 * properties are the page's only: a take waits for a change, which the iframe's would hold up.
 */
const NODE_ID = ['nodeId'];
const SHEET_ID = ['styleSheetId'];
mergedFrames.registerRoutes('CSS', {
  routeBy: {
    'CSS.getMatchedStylesForNode': NODE_ID,
    'CSS.getInlineStylesForNode': NODE_ID,
    'CSS.getComputedStyleForNode': NODE_ID,
    'CSS.getBackgroundColors': NODE_ID,
    'CSS.getPlatformFontsForNode': NODE_ID,
    'CSS.forcePseudoState': NODE_ID,
    'CSS.setEffectivePropertyValueForNode': NODE_ID,
    'CSS.trackComputedStyleUpdatesForNode': NODE_ID,
    'CSS.getStyleSheetText': SHEET_ID,
    'CSS.setStyleSheetText': SHEET_ID,
    'CSS.collectClassNames': SHEET_ID,
    'CSS.setRuleSelector': SHEET_ID,
    'CSS.setMediaText': SHEET_ID,
    'CSS.setSupportsText': SHEET_ID,
    'CSS.setContainerQueryText': SHEET_ID,
    'CSS.setContainerQueryConditionText': SHEET_ID,
    'CSS.setScopeText': SHEET_ID,
    'CSS.setKeyframeKey': SHEET_ID,
    'CSS.addRule': SHEET_ID,
    'CSS.setStyleTexts': ['edits.0.styleSheetId'],
    'CSS.createStyleSheet': ['frameId'],
  },
  fanOut: ['CSS.enable', 'CSS.disable', 'CSS.getMediaQueries'],
});

export function registerCss(ctx: Context) {
  const { session, nodes } = ctx;
  const history = historyOf(ctx);

  /** The documents of the frames, the top one first. */
  const documents = () => Array.from(ctx.frames, f => f.document);

  /**
   * Shadow roots in the frames' documents (closed ones too, when the probe recorded them), in tree
   * order, from the shared tracker, which keeps the list while the CSS domain is enabled.
   */
  let stopShadowRoots: (() => void) | null = null;
  function shadowRoots(): ShadowRoot[] {
    const roots = ctx.shadowRoots.roots();
    // The document observer does not see into shadow trees.
    if (observer)
      for (const root of roots)
        if (!observed.has(root)) {
          observed.add(root);
          observer.observe(root, OBSERVED);
        }
    return roots;
  }

  useCssNatives(ctx.probe.css);
  const sheets = new SheetRegistry(ctx.probe.fetch, shadowRoots, ctx.frames);
  const forced = new ForcedPseudoClasses(
    () => sheets.trees(),
    sheet => sheets.rulesOf(sheet)
  );
  // Our own sheets (the companions of the forced states, the injected ones) are not the page's.
  sheets.isOwnSheet = sheet => forced.owns(sheet) || isHiddenSheet(sheet);
  const rules = new RuleView(sheets, nodes);
  // DevTools' own request, not one of the page's.
  const uaUrl = userAgentSheetUrl;
  if (uaUrl) ctx.probe.ownUrls.add(uaUrl);
  const userAgent = uaUrl
    ? new UserAgentStyles(async () => {
        const response = await ctx.probe.fetch(uaUrl);
        // Not deployed (it may be left out, being the only LGPL file): no user agent rules, and no
        // request again. A failed request is tried again with the next one.
        if (response.status === 404) return '';
        if (!response.ok) throw new Error(`${uaUrl}: ${response.status}`);
        return response.text();
      })
    : null;
  const cascade = new Cascade(sheets, forced, nodes, rules, userAgent);
  // Captures the classes of view transitions from now on (other frames' when first matched).
  for (const doc of documents()) cascade.viewTransitions.hook(doc);
  exposeMatching(ctx, cascade, sheets);
  const updates = new ComputedStyleUpdates(
    nodes,
    () => [...documents(), ...shadowRoots()],
    nodeId => session.emit('CSS.computedStyleUpdated', { nodeId })
  );

  // The DOM does not tell which <style> the parser made: those in the document before the
  // parser is done are taken as its own, those added later as a script's. A script that adds
  // one while the page loads is taken for the parser.
  // The same goes for the document of each iframe, from when the agent first sees it.
  const parsed = new WeakSet<HTMLStyleElement>();
  const parsedIn = new WeakSet<Document>();
  const collectParsed = (doc: Document) => {
    if (parsedIn.has(doc)) return;
    parsedIn.add(doc);
    const collect = () => doc.querySelectorAll('style').forEach(s => parsed.add(s));
    collect();
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', collect, { once: true });
  };
  documents().forEach(collectParsed);
  sheets.fromParser = style => parsed.has(style);

  /** After the page's styles changed: keep forced states and pseudo-elements in sync. */
  function stylesChanged() {
    // The companion sheets it adopts are ours, not a change of the page's.
    if (forced.isActive) quietly(() => forced.rebuild());
    ctx.refreshPseudoElements?.();
    // Rule edits make no DOM mutation for the tracked computed styles to be compared after.
    updates.check();
  }
  let enabled = false;
  let known = new Set<CSSStyleSheet>();
  /** Sheets changed while adopted but not reported yet. */
  const changedUnseen = new Set<CSSStyleSheet>();
  const adopted = (sheet: CSSStyleSheet) => [...documents(), ...shadowRoots()].some(t => adoptedOf(t).includes(sheet));
  let observer: MutationObserver | null = null;
  let stopAdopted: (() => void) | null = null;
  let stopCssom: (() => void) | null = null;
  let stopRevised: (() => void) | null = null;
  /** Checks and pairs the texts of this session's sheets while the page is idle (warm.ts). */
  const warmer = {
    warm: (sheet: CSSStyleSheet) => void (known.has(sheet) && sheets.sourceOf(sheet)),
    cold: (sheet: CSSStyleSheet) => (known.has(sheet) ? sheets.texts.coldLength(sheet) : 0),
  };

  function header(sheet: CSSStyleSheet) {
    const h = sheets.header(sheet);
    if (sheet.ownerNode && !sheets.isInspector(sheet)) h.ownerNode = nodes.backendIdOf(sheet.ownerNode);
    return h;
  }

  /** Shadow roots the observer watches, as it does not see into them from the document. */
  let observed = new WeakSet<ShadowRoot>();

  /** Reports added and removed sheets since the last call. */
  function syncSheets() {
    return quietly(reportSheets);
  }

  function reportSheets() {
    // What the page wrote through the styles it took counts in the headers (isMutable): settled
    // once for the batch (header() settles too, a no-op within the same microtask).
    settle();
    const scoped = sheets.scoped();
    const current = new Set(scoped.map(s => s.sheet));
    const added: CSSStyleSheet[] = [];
    for (const sheet of current)
      if (!known.has(sheet)) {
        session.emit('CSS.styleSheetAdded', { header: header(sheet) });
        added.push(sheet);
      }
    for (const sheet of known)
      if (!current.has(sheet)) {
        session.emit('CSS.styleSheetRemoved', {
          styleSheetId: sheets.idOf(sheet),
        });
        sheets.forget(sheet);
      }
    known = current;
    for (const sheet of changedUnseen)
      if (current.has(sheet))
        session.emit('CSS.styleSheetChanged', {
          styleSheetId: sheets.idOf(sheet),
        });
    changedUnseen.clear();
    // Their texts were taken for their headers unchecked: checked and paired while idle.
    if (added.length) warmUp(warmer, added);
    // Every session's observer reports the same change: the shared companions are rebuilt once.
    if (forced.isActive) forced.schedule();
    else forced.reattach();
    return loadCopies();
  }

  /** `load` and `error` reach the document for every image and script too: only style elements matter. */
  const onLoad = (event: Event) => {
    const target = event.target;
    if (isNode(target) && (isHtml(target, 'link') || isHtml(target, 'style'))) void syncSheets();
  };

  const unlisten = (doc: Document) => {
    doc.removeEventListener('load', onLoad, true);
    doc.removeEventListener('error', onLoad, true);
  };

  /** The frames' documents the observer and the load listeners watch. */
  let watched = new Set<Document>();
  let stopFrames: (() => void) | null = null;

  /** Watches the documents of frames not watched yet for style sheet changes. */
  function watchDocuments() {
    const current = new Set(documents());
    // Those of removed iframes and those navigated away from are let go.
    for (const doc of watched) {
      if (current.has(doc)) continue;
      unlisten(doc);
      watched.delete(doc);
    }
    for (const doc of current) {
      if (watched.has(doc)) continue;
      watched.add(doc);
      collectParsed(doc);
      observer?.observe(doc, OBSERVED);
      // A <link> stylesheet (or a <style> with @import) becomes available once loaded. One whose
      // file is missing has an empty sheet, which Chrome reports too: `error` comes instead.
      doc.addEventListener('load', onLoad, true);
      doc.addEventListener('error', onLoad, true);
    }
    // Adopted style sheets change without a DOM mutation, in the iframes' realms too.
    watchTrees(documents());
    watchRealms(documents());
  }

  /**
   * Like Chrome, an iframe's style sheets are added when it is attached or loads another
   * document, and removed with the document it leaves.
   */
  function framesChanged() {
    watchDocuments();
    void syncSheets();
  }

  /**
   * Loads copies of cross-origin sheets; the client re-reads a sheet once its copy is in, if CSS
   * is still enabled (the fetch, its own or another session's, may end after CSS.disable).
   */
  const copyLoaded = (sheet: CSSStyleSheet) => {
    if (enabled && known.has(sheet))
      session.emit('CSS.styleSheetChanged', {
        styleSheetId: sheets.idOf(sheet),
      });
  };
  const loadCopies = () => sheets.loadCopies(copyLoaded);

  const element = (nodeId: number) => resolveElement(ctx, { nodeId });

  /** An element or a pseudo-element, as its host and pseudo type. */
  const target = (nodeId: number): { el: Element; pseudo: PseudoType | null } => {
    const node = nodes.get(nodeId);
    if (node instanceof PseudoElement) return { el: node.host, pseudo: node.pseudoType };
    return { el: element(nodeId), pseudo: null };
  };

  const editor = sheetEditor(ctx, sheets, rules, history, stylesChanged);
  const { perform, assertEditable, applyEdit, splice, editSheet, atPrelude, setPrelude } = editor;

  async function matchedStyles(
    el: Element,
    pseudo: PseudoType | null
  ): Promise<Protocol.CSS.GetMatchedStylesForNodeResponse> {
    // Without the DOM domain listening, an iframe loaded since may not be known yet.
    if (!ctx.frames.ofDocument(documentOf(el))) ctx.frames.sync();
    // Adopted sheets change unseen: catch up before answering.
    if (enabled) await syncSheets();
    else await loadCopies();
    await userAgent?.ready();
    return cascade.forRequest(() => {
      // For a pseudo-element, its host is the first element it inherits from.
      if (pseudo) {
        return {
          matchedCSSRules: cascade.matchedRules(el, pseudo),
          pseudoElements: [],
          inherited: cascade.inheritedEntries(el),
          cssKeyframesRules: keyframesOf(nodes, sheets, rules, el, pseudo),
        };
      }
      const pseudoElements = PSEUDO_TYPES.map(type => ({
        pseudoType: type,
        matches: cascade.matchedRules(el, type),
      })).filter(p => p.matches.length);
      const result: Protocol.CSS.GetMatchedStylesForNodeResponse = {
        matchedCSSRules: cascade.matchedRules(el),
        pseudoElements,
        inherited: cascade.inheritedEntries(el.assignedSlot ?? parentOf(el)),
        cssKeyframesRules: keyframesOf(nodes, sheets, rules, el, null),
      };
      const style = cascade.inlineStyle(el);
      if (style) result.inlineStyle = style;
      return result;
    });
  }

  session.register('CSS', {
    enable() {
      if (enabled) return;
      enabled = true;
      // Changes the page made while no session watched went unseen: the texts the sessions share
      // are checked against their sheets again.
      if (!watching()) sheets.texts.unseen();
      known = new Set();
      // Before this domain's observer and frame listener, so the tracker drops a stale list first.
      if (!stopShadowRoots) {
        const release = ctx.shadowRoots.acquire();
        // A shadow tree found with no DOM change this domain sees (a declarative root the parser
        // attached earlier, found when parsing ends) brings sheets; syncSheets only reports the
        // difference from the sheets known, so syncing again after its own observer adds none.
        const unsubscribe = ctx.shadowRoots.onStale(() => void syncSheets());
        stopShadowRoots = () => {
          unsubscribe();
          release();
        };
      }
      const ownsSheet = (n: Node | null) => (isHtml(n, 'style') || isHtml(n, 'link')) && !isOwn(n);
      observer = new MutationObserver(records => {
        // Adding or removing a <style> or <link>, changing the text of a <style> or the href
        // of a <link> all replace style sheets.
        const touchesSheets = records.some(
          r =>
            ownsSheet(r.target) ||
            ownsSheet(r.target.parentNode) ||
            [...Array.from(r.addedNodes), ...Array.from(r.removedNodes)].some(
              // A shadow host brings or takes away the sheets of its shadow tree.
              n => ownsSheet(n) || (isElement(n) && !isOwn(n) && !!nodes.shadowRootOf(n))
            )
        );
        // A <style> added, or its text changed, now: its sheet is made while watched, its text taken
        // without the check (sheet-text.ts). Not for a changed attribute (the sheet stays), nor
        // for those in the shadow tree of a host added (no record tells of them): checked.
        for (const r of records) {
          const style = r.type === 'characterData' ? r.target.parentNode : r.target;
          if (r.type !== 'attributes' && isHtml(style, 'style') && !isOwn(style)) sheets.texts.watchedStyle(style);
          for (const n of Array.from(r.addedNodes)) if (isHtml(n, 'style') && !isOwn(n)) sheets.texts.watchedStyle(n);
        }
        quietly(() => forced.removed(records.flatMap(r => Array.from(r.removedNodes))));
        if (touchesSheets) syncSheets();
      });
      observed = new WeakSet();
      watched = new Set();
      // Adopted style sheets change without a DOM mutation.
      stopAdopted = watchAdopted(
        () => void syncSheets(),
        () => [...documents(), ...shadowRoots()]
      );
      // Like Chrome, a change the page makes through the CSSOM keeps the sheet's id: its text is
      // the one given replace() or replaceSync(), or else serialized from the CSSOM.
      stopCssom = watchCssom(
        (sheet, _text, by, change) => {
          // The sheet's own media list changed: Chrome sends nothing for that, and the text is the same.
          if (change?.kind === 'media') return;
          // The text is recorded already, once for every session (sheet-text.ts). Another
          // session's edit: unlike Chrome (where the other sessions keep the text they had and
          // hear nothing), this one is sent styleSheetChanged to fetch it again.
          if (by === sheets) return;
          if (known.has(sheet))
            session.emit('CSS.styleSheetChanged', {
              styleSheetId: sheets.idOf(sheet),
            });
          // Adopted in the same task, not reported yet: like Chrome, added then changed. Looking
          // through every tree's adopted sheets costs about 1.3 µs a write: a sheet with an owner
          // node (a <style> added in the same task) is none, one already found is not looked for.
          else if (!by && !sheet.ownerNode && !changedUnseen.has(sheet) && adopted(sheet)) changedUnseen.add(sheet);
          // Sheets the other session added or removed (setStyleSheetText's @import).
          if (by) syncSheets();
        },
        () => documents().map(realmOf)
      );
      // A text a header was given found not to be the sheet's at its first use (unchanged since
      // the page changed the sheet unseen): the client fetches it again, now serialized.
      stopRevised = sheets.texts.onRevised(sheet => {
        if (known.has(sheet))
          session.emit('CSS.styleSheetChanged', {
            styleSheetId: sheets.idOf(sheet),
          });
      });
      stopFrames = ctx.frames.onChange(framesChanged);
      watchDocuments();
      syncSheets();
    },

    disable() {
      enabled = false;
      quietly(() => forced.clear());
      observer?.disconnect();
      observer = null;
      stopShadowRoots?.();
      stopShadowRoots = null;
      watched.forEach(unlisten);
      watched = new Set();
      stopFrames?.();
      stopFrames = null;
      stopAdopted?.();
      stopAdopted = null;
      stopCssom?.();
      stopCssom = null;
      stopRevised?.();
      stopRevised = null;
      stopWarming(warmer);
      updates.stop();
      // Enabled again, the sheets are all reported anew.
      known = new Set();
      changedUnseen.clear();
    },

    async getMatchedStylesForNode(
      params: Protocol.CSS.GetMatchedStylesForNodeRequest
    ): Promise<Protocol.CSS.GetMatchedStylesForNodeResponse> {
      const { el, pseudo } = target(params.nodeId);
      return sheets.batch(() => matchedStyles(el, pseudo));
    },

    getInlineStylesForNode(
      params: Protocol.CSS.GetInlineStylesForNodeRequest
    ): Protocol.CSS.GetInlineStylesForNodeResponse {
      const { el, pseudo } = target(params.nodeId);
      const style = pseudo ? undefined : cascade.inlineStyle(el);
      return style ? { inlineStyle: style } : {};
    },

    getComputedStyleForNode(params: Protocol.CSS.GetComputedStyleForNodeRequest): ComputedStyleResponse {
      const { el, pseudo } = target(params.nodeId);
      // The element's own window: in an iframe, its viewport and media queries.
      const style = realmOf(el).getComputedStyle(el, pseudo ? `::${pseudo}` : null);
      // The custom properties the emulation sets are not the page's: Chrome lists none of them.
      return {
        computedStyle: Array.from(style)
          .filter(name => !isEmulationProperty(name))
          .map(name => ({ name, value: style.getPropertyValue(name) })),
        extraFields: {
          isAppearanceBase: false,
          isTableSetVisuallyTable: false,
        },
      };
    },

    getBackgroundColors(params: Protocol.CSS.GetBackgroundColorsRequest): Protocol.CSS.GetBackgroundColorsResponse {
      const { el, pseudo } = target(params.nodeId);
      const style = realmOf(el).getComputedStyle(el, pseudo ? `::${pseudo}` : null);
      // Chrome reports no background for a pseudo-element.
      const backgroundColors = pseudo ? null : backgroundsBehind(el, style);
      return {
        ...(backgroundColors && { backgroundColors }),
        computedFontSize: style.fontSize,
        computedFontWeight: style.fontWeight,
      };
    },

    async getStyleSheetText(
      params: Protocol.CSS.GetStyleSheetTextRequest
    ): Promise<Protocol.CSS.GetStyleSheetTextResponse> {
      const sheet = sheets.get(params.styleSheetId);
      // The text of a file is fetched again: wait for it.
      await loadCopies();
      // Chrome has the text of a cross-origin sheet even without CORS; a page script cannot read it.
      if (sheets.isUnreadable(sheet))
        throw new CdpError('The text of a style sheet from another origin is only available with CORS');
      return { text: sheets.text(sheet) };
    },

    setStyleSheetText(params: Protocol.CSS.SetStyleSheetTextRequest): Protocol.CSS.SetStyleSheetTextResponse {
      const sheet = sheets.get(params.styleSheetId);
      editor.setText(sheet, params.text);
      // @import rules gone or new bring or take sheets; with CSS disabled, none is reported.
      if (enabled) void syncSheets();
      else void loadCopies();
      stylesChanged();
      return {};
    },

    setStyleTexts(params: Protocol.CSS.SetStyleTextsRequest): Protocol.CSS.SetStyleTextsResponse {
      // Like Chrome, all or none: an edit failing takes back those before it, unrecorded.
      const done: { revert: () => void; action: Action }[] = [];
      const rangeAt = sheets.rangesAtStart(params.edits);
      editor.setBatch(done);
      let styles: CSSStyle[];
      try {
        styles = params.edits.map((edit, i) => {
          try {
            return applyEdit({ ...edit, range: rangeAt(i) });
          } catch (e) {
            for (const { revert } of done.reverse()) revert();
            // Like Chrome, a range that is no style's, or a text that is none, names the edit.
            const named = e instanceof CdpError && [STYLE_MISMATCH, INVALID_STYLE].includes(e.message);
            throw named ? new CdpError(`Failed applying edit #${i}: ${(e as Error).message}`) : e;
          }
        });
      } finally {
        editor.setBatch(null);
      }
      for (const { action } of done) history.record(action);
      stylesChanged();
      return { styles };
    },

    setRuleSelector(params: Protocol.CSS.SetRuleSelectorRequest): Protocol.CSS.SetRuleSelectorResponse {
      const sheet = sheets.get(params.styleSheetId);
      assertEditable(sheet);
      const rule = sheets.findRule(sheet, params.range, 'selector');
      if (!isCssom(rule, 'CSSStyleRule')) throw new CdpError('No rule at given range');
      const old = rule.selectorText;
      editSheet(
        sheet,
        splice(sheet, params.range, params.selector),
        () => ownSet(rule, 'selectorText', params.selector),
        () => ownSet(rule, 'selectorText', old),
        params.range
      );
      stylesChanged();
      return { selectorList: rules.selectorList(sheet, rule) };
    },

    setMediaText(params: Protocol.CSS.SetMediaTextRequest): Protocol.CSS.SetMediaTextResponse {
      const sheet = sheets.get(params.styleSheetId);
      assertEditable(sheet);
      const rule = atPrelude(sheet, params.range, r => isCssom(r, 'CSSMediaRule'));
      if (!isCssom(rule, 'CSSMediaRule')) throw new CdpError(RANGE_MISMATCH);
      const media = rule.media;
      const old = shownMedia(media);
      editSheet(
        sheet,
        splice(sheet, params.range, params.text),
        () => ownSet(media, 'mediaText', params.text),
        () => ownSet(media, 'mediaText', old),
        params.range
      );
      stylesChanged();
      return { media: rules.media(sheet, rule) };
    },

    setSupportsText(params: Protocol.CSS.SetSupportsTextRequest): Protocol.CSS.SetSupportsTextResponse {
      const sheet = sheets.get(params.styleSheetId);
      const rule = setPrelude(sheet, params.range, params.text, r => isCssom(r, 'CSSSupportsRule'));
      if (!isCssom(rule, 'CSSSupportsRule')) throw new CdpError(RANGE_MISMATCH);
      // As measured in Chrome 156: a condition given otherwise than it is serialized is answered as
      // given and without its range from then on, and so are the @media around it.
      if (params.text !== rule.conditionText) {
        rules.supportsSet.set(rule, params.text);
        for (let p = rule.parentRule; p; p = p.parentRule) rules.rangeless.add(p);
      }
      return { supports: rules.supports(sheet, rule) };
    },

    setContainerQueryText(
      params: Protocol.CSS.SetContainerQueryTextRequest
    ): Protocol.CSS.SetContainerQueryTextResponse {
      const sheet = sheets.get(params.styleSheetId);
      const rule = setPrelude(sheet, params.range, params.text, r => isCssom(r, 'CSSContainerRule'));
      if (!isCssom(rule, 'CSSContainerRule')) throw new CdpError(RANGE_MISMATCH);
      return { containerQuery: rules.container(sheet, rule) };
    },

    // The condition of an @container, the name included: like setContainerQueryText (Chrome 157).
    setContainerQueryConditionText(
      params: Protocol.CSS.SetContainerQueryConditionTextRequest
    ): Protocol.CSS.SetContainerQueryConditionTextResponse {
      const sheet = sheets.get(params.styleSheetId);
      const rule = setPrelude(sheet, params.range, params.text, r => isCssom(r, 'CSSContainerRule'));
      if (!isCssom(rule, 'CSSContainerRule')) throw new CdpError(RANGE_MISMATCH);
      return { containerQuery: rules.container(sheet, rule) };
    },

    setScopeText(params: Protocol.CSS.SetScopeTextRequest): Protocol.CSS.SetScopeTextResponse {
      const sheet = sheets.get(params.styleSheetId);
      const rule = setPrelude(sheet, params.range, params.text, r => isCssom(r, 'CSSScopeRule'));
      if (!isCssom(rule, 'CSSScopeRule')) throw new CdpError(RANGE_MISMATCH);
      return { scope: rules.scope(sheet, rule) };
    },

    setKeyframeKey(params: Protocol.CSS.SetKeyframeKeyRequest): Protocol.CSS.SetKeyframeKeyResponse {
      const sheet = sheets.get(params.styleSheetId);
      assertEditable(sheet);
      const rule = atPrelude(sheet, params.range, r => isCssom(r, 'CSSKeyframeRule'));
      if (!isCssom(rule, 'CSSKeyframeRule')) throw new CdpError(RANGE_MISMATCH);
      const old = rule.keyText;
      // Chrome's error for a key the parser does not take.
      const alone = ownSheet();
      ownCall(alone, 'replaceSync', `@keyframes x { ${params.keyText} {} }`);
      const parsed = alone.cssRules[0];
      if (!isCssom(parsed, 'CSSKeyframesRule') || parsed.cssRules.length !== 1)
        throw new CdpError('SyntaxError Keyframe key text is not valid.');
      editSheet(
        sheet,
        splice(sheet, params.range, params.keyText),
        () => ownSet(rule, 'keyText', params.keyText),
        () => ownSet(rule, 'keyText', old),
        params.range
      );
      stylesChanged();
      return { keyText: rules.keyText(sheet, rule) };
    },

    createStyleSheet(params: Protocol.CSS.CreateStyleSheetRequest): Protocol.CSS.CreateStyleSheetResponse {
      // Like Chrome, in the document of the frame asked for, each frame with its own sheet; with
      // `force`, a new one every time.
      const frame = ctx.frames.byId(params.frameId);
      if (!frame) throw new CdpError('Frame not found');
      const doc = frame.document;
      const force = params.force ?? false;
      let sheet = force ? null : sheets.inspectorOf(doc);
      if (!sheet) {
        const style = doc.createElement('style');
        nativeCall(style, 'setAttribute', OWN_ATTRIBUTE, 'inspector-stylesheet');
        markOwn(style);
        (doc.head ?? doc.documentElement).appendChild(style);
        // A connected <style> always has a sheet.
        if (!style.sheet) throw new CdpError('Could not create the inspector style sheet');
        sheet = style.sheet;
        sheets.addInspector(sheet, doc, force);
        sheets.texts.set(sheet, '');
        known.add(sheet);
        session.emit('CSS.styleSheetAdded', { header: header(sheet) });
      }
      return { styleSheetId: sheets.idOf(sheet) };
    },

    addRule: editor.addRule,

    collectClassNames(params: Protocol.CSS.CollectClassNamesRequest): Protocol.CSS.CollectClassNamesResponse {
      const names = new Set<string>();
      for (const { rule } of sheets.entries(sheets.get(params.styleSheetId))) {
        if (!isCssom(rule, 'CSSStyleRule')) continue;
        for (const [, name] of rule.selectorText.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) if (name) names.add(name);
      }
      return { classNames: Array.from(names) };
    },

    getPlatformFontsForNode: (): Protocol.CSS.GetPlatformFontsForNodeResponse => ({ fonts: [] }),
    getMediaQueries: (): Protocol.CSS.GetMediaQueriesResponse => ({
      medias: [],
    }),
    forcePseudoState(params: Protocol.CSS.ForcePseudoStateRequest) {
      quietly(() => forced.set(element(params.nodeId), params.forcedPseudoClasses));
      ctx.refreshPseudoElements?.();
    },
    trackComputedStyleUpdatesForNode(params: Protocol.CSS.TrackComputedStyleUpdatesForNodeRequest) {
      updates.trackNode(params.nodeId);
    },
    trackComputedStyleUpdates(params: Protocol.CSS.TrackComputedStyleUpdatesRequest) {
      updates.trackProperties(params.propertiesToTrack);
    },
    takeComputedStyleUpdates: (): Promise<Protocol.CSS.TakeComputedStyleUpdatesResponse> => updates.take(),
    getEnvironmentVariables: (): Protocol.CSS.GetEnvironmentVariablesResponse => ({
      environmentVariables: environmentVariables(ctx.frames.top.document),
    }),
    setEffectivePropertyValueForNode(params: Protocol.CSS.SetEffectivePropertyValueForNodeRequest) {
      const el = element(params.nodeId);
      if (!(isHtmlElement(el) || isSvgElement(el))) throw new CdpError('Element has no inline style');
      const old = shownAttribute(el, 'style', nativeCall<string | null>(el, 'getAttribute', 'style'));
      perform(
        () => el.style.setProperty(params.propertyName, params.value),
        () => (old === null ? nativeCall(el, 'removeAttribute', 'style') : nativeCall(el, 'setAttribute', 'style', old))
      );
    },
  });
}
