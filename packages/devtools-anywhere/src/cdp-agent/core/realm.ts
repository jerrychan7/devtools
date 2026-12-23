/**
 * Node checks that hold across realms. A node of a same-origin iframe is not an instance of the
 * top page's `Element`, `Document`, …, and its document is not the global `document`: the agent
 * checks node types and uses the node's own window instead (docs/roadmap.md, "iframes";
 * scripts/check-realms.ts keeps new code from doing otherwise).
 */

export function isDocument(node: Node): node is Document {
  return node.nodeType === Node.DOCUMENT_NODE;
}

export function isElement(node: Node | null | undefined): node is Element {
  return node?.nodeType === Node.ELEMENT_NODE;
}

export function isHtmlElement(node: Node | null | undefined): node is HTMLElement {
  return isElement(node) && node.namespaceURI === HTML_NS;
}

export function isText(node: Node | null | undefined): node is Text {
  return node?.nodeType === Node.TEXT_NODE;
}

export function isShadowRoot(node: Node | null | undefined): node is ShadowRoot {
  return node?.nodeType === Node.DOCUMENT_FRAGMENT_NODE && 'host' in node;
}

/** The document a node is in, or the node itself if it is one. */
export function documentOf(node: Node): Document {
  return isDocument(node) ? node : (node.ownerDocument ?? document);
}

/** The window of a node's document: its realm's globals (`getComputedStyle`, `Element`, …). */
export function realmOf(node: Node): Window & typeof globalThis {
  return documentOf(node).defaultView ?? window;
}

/** An element's computed style, from its own realm (the top page's `getComputedStyle` is not). */
export function styleOf(el: Element, pseudo?: string): CSSStyleDeclaration {
  return realmOf(el).getComputedStyle(el, pseudo);
}

const HTML_NS = 'http://www.w3.org/1999/xhtml';

/** Whether `node` is the HTML element `<name>`, e.g. `isHtml(node, 'template')`. */
export function isHtml<K extends keyof HTMLElementTagNameMap>(
  node: Node | null | undefined,
  name: K
): node is HTMLElementTagNameMap[K] {
  return isElement(node) && node.namespaceURI === HTML_NS && node.localName === name;
}

// Guarded: the modules importing this one load where there is no DOM too (the unit tests of the CSS sources).
const nodeTypeGetter =
  typeof Node === 'undefined' ? undefined : Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType')?.get;

/**
 * Whether `value` is a DOM node of any realm. The top page's `Node.prototype.nodeType` getter
 * accepts nodes of every window (Web IDL checks the interface, not the realm).
 */
export function isNode(value: unknown): value is Node {
  if (typeof value !== 'object' || value === null || !nodeTypeGetter) return false;
  try {
    nodeTypeGetter.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * An element that can hold a frame: `<iframe>`, `<frame>`, and, like Chrome, which gives the
 * document of an `<object>` or `<embed>` a frame too, those (not one showing an image or plugin).
 */
export type FrameOwner = HTMLIFrameElement | HTMLFrameElement | HTMLObjectElement | HTMLEmbedElement;

const FRAME_OWNERS = new Set(['iframe', 'frame', 'object', 'embed']);

export function isFrameOwner(node: Node | null | undefined): node is FrameOwner {
  return isHtmlElement(node) && FRAME_OWNERS.has(node.localName);
}

/** The attribute naming the document a frame owner loads: `data` for `<object>`, else `src`. */
export const sourceAttribute = (owner: FrameOwner) => (isHtml(owner, 'object') ? 'data' : 'src');

/**
 * The windows of cross-origin `<embed>`s, recognized by {@link recognizeEmbed}: such an embed has
 * no `contentWindow`, and its window has no `frameElement` that can be read.
 */
const embedWindows = new WeakMap<HTMLEmbedElement, Window>();

/** Whether `win` is one of `parent`'s child windows (`parent[i]`), which leave out shadow trees'. */
function isChildWindow(parent: Window, win: Window): boolean {
  for (let i = 0; i < parent.length; i++) if (parent[i] === win) return true;
  return false;
}

/**
 * The window of the frame an owner holds, if any. `<embed>` has no `contentWindow`: its window is
 * the one among its document's child windows whose `frameElement` it is, or, cross-origin, the one
 * recognized for it, while it is still a child window of the embed's document.
 */
export function contentWindowOf(owner: FrameOwner): Window | null {
  if (!isHtml(owner, 'embed')) return owner.contentWindow;
  const parent = owner.ownerDocument.defaultView;
  for (let i = 0; parent && i < parent.length; i++) {
    try {
      if (parent[i]?.frameElement !== owner) continue;
      // It keeps this frame, if its document can no longer load (mayLoad).
      seenLoadable.set(owner, owner.parentNode);
      return parent[i] ?? null;
    } catch {
      // A cross-origin window: not this one's, which is out of reach anyway.
    }
  }
  const known = embedWindows.get(owner);
  if (!known || !parent || !owner.isConnected) return null;
  // Closed when the embed was removed or moved, which gives it a new frame.
  if (known.closed || known.parent !== parent || !isChildWindow(parent, known)) return null;
  return known;
}

/**
 * The child windows of a document's window that no frame owner of its tree is known to hold:
 * cross-origin `<embed>`s' not recognized yet. Shadow trees' frames are not child windows.
 */
export function unclaimedWindows(doc: Document): Window[] {
  const parent = doc.defaultView;
  if (!parent) return [];
  const claimed = new Set<Window>();
  for (const node of Array.from(doc.querySelectorAll('iframe, frame, object, embed'))) {
    const win = isFrameOwner(node) ? contentWindowOf(node) : null;
    if (win) claimed.add(win);
  }
  const unclaimed: Window[] = [];
  for (let i = 0; i < parent.length; i++) {
    const win = parent[i];
    if (win && !claimed.has(win)) unclaimed.push(win);
  }
  return unclaimed;
}

/**
 * Whether an `<embed>` loads a document as it is now: with `src` or `type`, and not of an image
 * type other than SVG. Measured in Chrome 159: one of `image/svg+xml` gets a frame, of an SVG file
 * or any page; one of another image type gets none.
 */
const loadable = (embed: HTMLEmbedElement) =>
  (embed.hasAttribute('src') || embed.hasAttribute('type')) && !/^\s*image\/(?!svg\+xml\b)/i.test(embed.type);

/**
 * The embeds seen loadable or holding a frame, with the node they were in then. Measured in Chrome
 * 159: an embed keeps the frame it has when its type is set to an image's, or its src removed or set
 * to an image's; removed or moved, it gets a new one only if loadable. Seen only when a document's
 * embeds are looked at (a hello, the DOM sent): one changed before that is missed
 * (docs/limitations.md). One whose cross-origin document is still to come holds a blank one of the
 * page's origin, by which its window is known (contentWindowOf) till that comes.
 */
const seenLoadable = new WeakMap<HTMLEmbedElement, Node | null>();

/** Whether an `<embed>` may hold a frame: loadable, or seen so in the node it is still in. */
function mayLoad(embed: HTMLEmbedElement): boolean {
  if (loadable(embed)) {
    seenLoadable.set(embed, embed.parentNode);
    return true;
  }
  return seenLoadable.has(embed) && seenLoadable.get(embed) === embed.parentNode;
}

/**
 * A document's `<embed>`s whose window is not known and that may load a document: `candidates`,
 * which may hold a cross-origin frame, and `hidden`, not rendered (`display: none`, or the
 * fallback of an `<object>` showing its own content). As measured in Chrome, an embed not rendered,
 * with neither `src` nor `type`, or of an image type (not SVG), gets no frame; one hidden after its frame was
 * made may keep it, so a hidden one stops an embed from being recognized. One showing an image or
 * a plugin by its content cannot be told apart, and is a candidate. Worked out once per task: the
 * DOM asks for each embed it serializes.
 */
interface Embeds {
  candidates: HTMLEmbedElement[];
  hidden: number;
  unclaimed: Window[];
}
const embedsCache = new WeakMap<Document, Embeds>();

function embedsOf(doc: Document): Embeds {
  const cached = embedsCache.get(doc);
  if (cached) return cached;
  const embeds: Embeds = { candidates: [], hidden: 0, unclaimed: unclaimedWindows(doc) };
  for (const embed of Array.from(doc.getElementsByTagName('embed'))) {
    if (!isHtml(embed, 'embed') || !mayLoad(embed) || contentWindowOf(embed) !== null) continue;
    if (embed.getClientRects().length > 0) embeds.candidates.push(embed);
    else embeds.hidden++;
  }
  embedsCache.set(doc, embeds);
  queueMicrotask(() => embedsCache.delete(doc));
  return embeds;
}

/**
 * The cross-origin `<embed>` whose window `win` is, as the only one it can be: `win` is the one
 * child window of `doc`'s that no frame owner is known to hold, and the embed the one of `doc`'s
 * tree that may hold a frame whose window is not known, with none hidden that may hold one. With
 * more of either, none: telling them apart would take the page's layout or order, which can match
 * the wrong one without a sign (docs/limitations.md). Remembered for {@link contentWindowOf}.
 */
export function recognizeEmbed(doc: Document, win: Window): HTMLEmbedElement | null {
  const parent = doc.defaultView;
  if (!parent || win.parent !== parent) return null;
  embedsCache.delete(doc);
  const { candidates, hidden, unclaimed } = embedsOf(doc);
  if (unclaimed.length !== 1 || unclaimed[0] !== win || hidden > 0) return null;
  const embed = candidates.length === 1 ? candidates[0] : undefined;
  if (!embed) return null;
  embedWindows.set(embed, win);
  embedsCache.delete(doc);
  return embed;
}

/**
 * Whether an `<embed>` whose window is not known holds a cross-origin frame, as far as can be
 * told: each embed of its document that may hold one has a window to go with it.
 */
export function embedHoldsFrame(embed: HTMLEmbedElement): boolean {
  if (!embed.isConnected || !mayLoad(embed)) return false;
  const { candidates, hidden, unclaimed } = embedsOf(embed.ownerDocument);
  return hidden === 0 && candidates.includes(embed) && unclaimed.length === candidates.length;
}

/** The document in a frame owner, null for a cross-origin one (out of reach) or none. */
export function contentDocumentOf(owner: FrameOwner): Document | null {
  try {
    return isHtml(owner, 'embed') ? (contentWindowOf(owner)?.document ?? null) : owner.contentDocument;
  } catch {
    return null;
  }
}

export function isDocumentType(node: Node | null | undefined): node is DocumentType {
  return node?.nodeType === Node.DOCUMENT_TYPE_NODE;
}

export function isDocumentFragment(node: Node | null | undefined): node is DocumentFragment {
  return node?.nodeType === Node.DOCUMENT_FRAGMENT_NODE;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

export function isSvgElement(node: Node | null | undefined): node is SVGElement {
  return isElement(node) && node.namespaceURI === SVG_NS;
}

/** Whether `node` is the SVG element `<name>`, e.g. `isSvg(node, 'svg')`. */
export function isSvg<K extends keyof SVGElementTagNameMap>(
  node: Node | null | undefined,
  name: K
): node is SVGElementTagNameMap[K] {
  return isSvgElement(node) && node.localName === name;
}

export function isMathMlElement(node: Node | null | undefined): node is MathMLElement {
  return isElement(node) && node.namespaceURI === MATHML_NS;
}

/** CSSOM interfaces {@link isCssom} tells apart. */
type CssomName =
  | 'CSSStyleSheet'
  | 'CSSGroupingRule'
  | 'CSSStyleRule'
  | 'CSSNestedDeclarations'
  | 'CSSImportRule'
  | 'CSSNamespaceRule'
  | 'CSSMediaRule'
  | 'CSSSupportsRule'
  | 'CSSContainerRule'
  | 'CSSScopeRule'
  | 'CSSStartingStyleRule'
  | 'CSSLayerBlockRule'
  | 'CSSLayerStatementRule'
  | 'CSSKeyframesRule'
  | 'CSSKeyframeRule'
  | 'CSSStyleDeclaration';

/**
 * Whether `value` implements the CSSOM interface `name` (or one inheriting from it) in any realm:
 * the rules of an iframe's style sheets are not instances of the top page's `CSSStyleRule`, …
 * Each interface prototype carries its name as `Symbol.toStringTag`, so the prototype chain
 * names the interfaces an object implements.
 */
export function isCssom<K extends CssomName>(value: unknown, name: K): value is InstanceType<(typeof globalThis)[K]> {
  if (typeof value !== 'object' || value === null) return false;
  for (let proto: unknown = Object.getPrototypeOf(value); typeof proto === 'object' && proto !== null;) {
    if (Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)?.value === name) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}
