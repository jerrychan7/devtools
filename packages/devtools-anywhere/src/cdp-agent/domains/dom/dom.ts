import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { nativeCall, nativeGet } from '../../core/natives';
import {
  HIDDEN_ATTRIBUTES,
  HIDDEN_SELECTOR,
  PseudoElement,
  closestOwn,
  isCrossOrigin,
  isOwn,
  truncateNodeValue,
  visibleAttributes,
} from '../../core/nodes/nodes';
import {
  editAttributes,
  editNodeValue,
  editPosition,
  editReplace,
  historyOf,
  patchOuterHTML,
} from '../../core/nodes/history';
import { sinkMutations } from '../../core/nodes/own-mutations';
import { hasWritten, shownAttribute, shownCopy } from '../../core/nodes/written-attributes';
import { containerFor, queryingDescendants } from '../../core/style/container-query';
import {
  type FrameOwner,
  isDocument,
  isDocumentFragment,
  documentOf,
  isDocumentType,
  isElement,
  isFrameOwner,
  isHtmlElement,
  isMathMlElement,
  isNode,
  isSvg,
  isSvgElement,
  isText,
  realmOf,
  styleOf,
  sourceAttribute,
} from '../../core/realm';
import { CdpError } from '../../core/session';
import { type Frame, type FrameChange, touchesFrames, walkFrameOwners } from '../../core/frames/frames';
import { childTargets, SCROLL_PARENT } from '../../core/frames/child-targets';
import { attachShadowHook } from './attach-shadow';
import { mergedDom, type SearchPart } from './merged';
import {
  type Box,
  type Quad,
  hasTransformedAncestor,
  frameScale,
  frameToTop,
  hitTest,
  isInlineBox,
  lineContentBoxes,
  localToViewport,
  mapPoints,
  mapQuad,
  scrollIntoViewIfNeeded,
  svgLayout,
  svgRootLayout,
  unmapRects,
  untransformedBoxes,
  zoomOf,
} from '../../core/frames/geometry';

type NodeRef = { nodeId?: number; backendNodeId?: number; objectId?: string };

/** Finds the node a command refers to by node id, backend node id or object id. */
export function resolveNode({ nodes, objects }: Context, ref: NodeRef): Node {
  let node: unknown;
  if (ref.nodeId) node = nodes.get(ref.nodeId);
  else if (ref.backendNodeId) node = nodes.getByBackendId(ref.backendNodeId);
  else if (ref.objectId) node = objects.get(ref.objectId);
  if (node instanceof PseudoElement) throw new CdpError('Not supported for pseudo-elements');
  if (!isNode(node)) throw new CdpError('Could not find node with given id');
  return node;
}

/** The element a command refers to. */
export function resolveElement(ctx: Context, ref: NodeRef): Element {
  const node = resolveNode(ctx, ref);
  if (!isElement(node)) throw new CdpError('Node is not an Element');
  return node;
}

/** The node a command refers to, which must be able to have children (querySelector, …). */
function resolveContainer(ctx: Context, ref: NodeRef): ParentNode {
  const node = resolveNode(ctx, ref);
  if (!(isElement(node) || isDocument(node) || isDocumentFragment(node))) {
    throw new CdpError('Not a container node');
  }
  return node;
}

const quad = (r: { left: number; top: number; right: number; bottom: number }) => [
  r.left,
  r.top,
  r.right,
  r.top,
  r.right,
  r.bottom,
  r.left,
  r.bottom,
];

/**
 * Viewport mapping of an element's untransformed border box, when it or an ancestor is transformed;
 * null for plain layouts, where the bounding rectangle is exact. The box and its size are in the
 * viewport's pixels the element's layout uses (its CSSOM lengths times its zoom).
 */
function transformedLayout(el: Element, rect: DOMRect): { m: DOMMatrix; width: number; height: number } | null {
  if (isSvg(el, 'svg') && hasTransformedAncestor(el)) return svgRootLayout(el);
  if (!isHtmlElement(el) || !hasTransformedAncestor(el)) return null;
  let m = localToViewport(el);
  if (!m || (m.is2D && m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1)) return null;
  const style = styleOf(el);
  const { width, height } = layoutSize(el, style);
  // Trust the mapping only if it lands where the browser put the element.
  const bounds = (mapping: DOMMatrix) => {
    const xs: number[] = [];
    const ys: number[] = [];
    mapQuad(mapping, { left: 0, top: 0, right: width, bottom: height }).forEach((v, i) => (i % 2 ? ys : xs).push(v));
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  };
  let b = bounds(m);
  // The line boxes of an inline element can fall short of its bounds, when transformed.
  const inline = style.display === 'inline';
  // Offsets are whole unzoomed pixels: under zoom, a 2D mapping is put back where the bounds say,
  // which are those of the transformed border box.
  const slack = 1 + zoomOf(el);
  if (!inline && m.is2D && Math.abs(rect.left - b.left) <= slack && Math.abs(rect.top - b.top) <= slack) {
    m = new DOMMatrix().translate(rect.left - b.left, rect.top - b.top).multiply(m);
    b = bounds(m);
  }
  const near = (a: number, c: number, inside: number) => (inline ? (c - a) * inside >= -1 : Math.abs(a - c) <= 1);
  const ok =
    near(b.left, rect.left, 1) &&
    near(b.right, rect.right, -1) &&
    near(b.top, rect.top, 1) &&
    near(b.bottom, rect.bottom, -1);
  return ok ? { m, width, height } : null;
}

/**
 * The untransformed size of an HTML element's border box, in the pixels its layout uses: from its
 * computed size, which is not rounded like offsetWidth (that, times its zoom, is the fallback).
 */
function layoutSize(el: HTMLElement, style: CSSStyleDeclaration): { width: number; height: number } {
  const z = zoomOf(el);
  const width = el.offsetWidth * z;
  const height = el.offsetHeight * z;
  const px = (name: string) => parseFloat(style.getPropertyValue(name));
  const edges = (a: string, b: string) =>
    style.boxSizing === 'border-box'
      ? 0
      : px(`padding-${a}`) + px(`padding-${b}`) + px(`border-${a}-width`) + px(`border-${b}-width`);
  const w = (px('width') + edges('left', 'right')) * z;
  const h = (px('height') + edges('top', 'bottom')) * z;
  // Off by more than the rounding (inline boxes, scrollbars, …): the computed size is not the box's.
  return {
    width: Math.abs(w - width) <= z ? w : width,
    height: Math.abs(h - height) <= z ? h : height,
  };
}

/**
 * Content, padding, border and margin boxes of an element, in the top viewport: transformed quads
 * like Chrome's, with the untransformed layout size (in its unzoomed pixels) as width and height.
 * Like Chrome, those of a node in an iframe are placed where the iframe shows it, then divided by
 * the scale the zoom of the iframes holding it gives its document.
 */
export function boxModel(el: Element): Protocol.DOM.BoxModel {
  const model = boxModelInFrame(el);
  const m = reportedFrameToTop(el.ownerDocument);
  if (!m) return model;
  const { content, padding, border, margin } = model;
  return {
    ...model,
    content: mapPoints(m, content),
    padding: mapPoints(m, padding),
    border: mapPoints(m, border),
    margin: mapPoints(m, margin),
  };
}

/**
 * Maps an element's border-box coordinates (origin at its top left, before transforms) to the top
 * viewport, as {@link boxModel} places its boxes, with the untransformed size of its border box:
 * for what is drawn over parts of an element (the overlay's grid tracks, say).
 */
export function borderBoxToTop(el: Element): { m: DOMMatrix; width: number; height: number } {
  const rect = el.getBoundingClientRect();
  // In its unzoomed lengths, like its computed ones: scaled by its CSS zoom.
  const k = zoomOf(el);
  const transformed = transformedLayout(el, rect);
  const layout = transformed
    ? { m: transformed.m.scale(k, k), width: transformed.width / k, height: transformed.height / k }
    : { m: new DOMMatrix().translate(rect.left, rect.top).scale(k, k), width: rect.width / k, height: rect.height / k };
  const frame = frameToTop(el.ownerDocument);
  return frame ? { ...layout, m: frame.multiply(layout.m) } : layout;
}

/** {@link boxModel} in the viewport of the element's own document. */
function boxModelInFrame(el: Element): Protocol.DOM.BoxModel {
  const svg = svgLayout(el);
  if (svg) {
    const { quad: q, width, height } = svg;
    return { content: q, padding: q, border: q, margin: q, width, height };
  }
  const rect = el.getBoundingClientRect();
  const style = styleOf(el);
  // Computed lengths are unzoomed: the layout uses them times the element's zoom.
  const z = zoomOf(el);
  const px = (name: string) => (parseFloat(style.getPropertyValue(name)) || 0) * z;
  const side = (prefix: string, suffix = '') => ({
    top: px(`${prefix}-top${suffix}`),
    right: px(`${prefix}-right${suffix}`),
    bottom: px(`${prefix}-bottom${suffix}`),
    left: px(`${prefix}-left${suffix}`),
  });
  const margin = side('margin');
  const border = side('border', '-width');
  const padding = side('padding');
  const layout = transformedLayout(el, rect);
  const borderBox = layout
    ? { left: 0, top: 0, right: layout.width, bottom: layout.height }
    : { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  const paddingBox = {
    left: borderBox.left + border.left,
    top: borderBox.top + border.top,
    right: borderBox.right - border.right,
    bottom: borderBox.bottom - border.bottom,
  };
  const contentBox = {
    left: paddingBox.left + padding.left,
    top: paddingBox.top + padding.top,
    right: paddingBox.right - padding.right,
    bottom: paddingBox.bottom - padding.bottom,
  };
  const marginBox = {
    left: borderBox.left - margin.left,
    top: borderBox.top - margin.top,
    right: borderBox.right + margin.right,
    bottom: borderBox.bottom + margin.bottom,
  };
  const toQuad = layout ? (b: Box) => mapQuad(layout.m, b) : quad;
  return {
    content: toQuad(contentBox),
    padding: toQuad(paddingBox),
    border: toQuad(borderBox),
    margin: toQuad(marginBox),
    // In unzoomed pixels, as Chrome adjusts them for the element's zoom.
    width: Math.round((layout ? layout.width : rect.width) / z),
    height: Math.round((layout ? layout.height : rect.height) / z),
  };
}

/**
 * Quads of a node for DOM.getContentQuads, in the top viewport (through the iframes holding it):
 * an element's border box or line boxes, transformed when it is, or a text node's line boxes.
 */
function contentQuads(node: Element | Text): Quad[] {
  let quads: Quad[];
  if (isText(node)) {
    const range = documentOf(node).createRange();
    range.selectNodeContents(node);
    quads = Array.from(range.getClientRects()).map(quad);
  } else quads = elementQuads(node);
  const m = reportedFrameToTop(documentOf(node));
  return m ? quads.map(q => mapPoints(m, q)) : quads;
}

/**
 * Maps a frame's viewport to the top one as Chrome reports the quads of its nodes: where the
 * iframes show it, divided by the scale their zoom gives it. Null for the top document.
 */
function reportedFrameToTop(doc: Document): DOMMatrix | null {
  const m = frameToTop(doc);
  const k = frameScale(doc);
  return m && k !== 1 ? new DOMMatrix().scale(1 / k, 1 / k).multiply(m) : m;
}

/** Quads of an element in its document's viewport: its border box, or its line boxes; transformed when it is. */
function elementQuads(el: Element): Quad[] {
  const svg = svgLayout(el);
  if (svg) return [svg.quad];
  const rects = Array.from(el.getClientRects());
  const inline = isInlineBox(el);
  let boxes: Box[] = rects.map(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
  let m: DOMMatrix | null = null;
  if (rects.length === 1 && rects[0] && !inline) {
    const layout = transformedLayout(el, rects[0]);
    if (layout) {
      m = layout.m;
      boxes = [{ left: 0, top: 0, right: layout.width, bottom: layout.height }];
    }
  } else if (rects.length) {
    const layout = transformedLayout(el, el.getBoundingClientRect());
    // When the bounds do not tell the line boxes apart, they are measured untransformed.
    const local = layout && (unmapRects(layout.m, rects) ?? (inline ? untransformedBoxes(el) : null));
    if (layout && local) {
      m = layout.m;
      boxes = local;
    }
  }
  if (inline) boxes = lineContentBoxes(el, boxes);
  return boxes.map(b => (m ? mapQuad(m, b) : quad(b)));
}

/**
 * Nodes matched by DOM.performSearch, in the order Chrome collects them: selector matches first,
 * then tag names, attributes and text (case-insensitively) in tree order, a shadow tree right
 * after its host (`shadowRootOf` also finds closed ones), then XPath matches. Like Chrome, each
 * step goes through the documents of all frames, the top one first.
 */
function searchNodes(
  documents: Document[],
  query: string,
  isVisible: (n: Node) => boolean,
  shadowRootOf: (host: Element) => ShadowRoot | null
): Node[] {
  const found = new Set<Node>();
  for (const doc of documents) {
    try {
      nativeCall<NodeListOf<Element>>(doc, 'querySelectorAll', query).forEach(el => isVisible(el) && found.add(el));
    } catch {
      // Not a selector.
    }
  }
  const needle = query.toLowerCase().replace(/^<|>$/g, '');
  const walk = (root: Document | ShadowRoot) => {
    const walker = (isDocument(root) ? root : root.ownerDocument).createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT,
      {
        acceptNode: n => (isVisible(n) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
      }
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (isElement(node)) {
        if (node.localName.includes(needle)) found.add(node);
        else if (
          Array.from(nativeGet<NamedNodeMap>(node, 'attributes')).some(
            a =>
              !HIDDEN_ATTRIBUTES.includes(a.name) &&
              `${a.name}="${shownAttribute(node, a.name, a.value) ?? a.value}"`.toLowerCase().includes(needle)
          )
        )
          found.add(node);
        const shadowRoot = shadowRootOf(node);
        if (shadowRoot) walk(shadowRoot);
      } else if (node.nodeValue?.toLowerCase().includes(needle)) {
        found.add(node);
      }
    }
  };
  documents.forEach(walk);
  for (const doc of documents) {
    try {
      const result = doc.evaluate(query, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < result.snapshotLength; i++) {
        const node = result.snapshotItem(i);
        if (node && isVisible(node)) found.add(node);
      }
    } catch {
      // Not an XPath expression.
    }
  }
  return Array.from(found);
}

/** Markup of `node` as DOM.getOuterHTML returns it: without devtools-anywhere's own attributes. */
function outerHTML(node: Node): string {
  if (isElement(node)) {
    if (
      !nativeCall<boolean>(node, 'matches', HIDDEN_SELECTOR) &&
      !nativeCall<Element | null>(node, 'querySelector', HIDDEN_SELECTOR) &&
      !hasWritten(node)
    )
      return node.outerHTML;
    // Leave out devtools-anywhere's own attributes, and show the attributes the page gave.
    const copy = shownCopy(node);
    if (!isElement(copy)) return node.outerHTML;
    for (const el of [copy, ...Array.from(nativeCall<NodeListOf<Element>>(copy, 'querySelectorAll', HIDDEN_SELECTOR))])
      for (const name of HIDDEN_ATTRIBUTES) nativeCall(el, 'removeAttribute', name);
    return copy.outerHTML;
  }
  // The whole document, doctype included, like Chrome.
  if (isDocument(node) || isDocumentFragment(node)) return Array.from(node.childNodes, outerHTML).join('');
  if (isDocumentType(node)) {
    const ids = node.publicId
      ? ` PUBLIC "${node.publicId}"${node.systemId ? ` "${node.systemId}"` : ''}`
      : node.systemId
        ? ` SYSTEM "${node.systemId}"`
        : '';
    return `<!DOCTYPE ${node.name}${ids}>`;
  }
  return new XMLSerializer().serializeToString(node);
}

/**
 * Whether an iframe still shows its initial empty document while it loads the one of its `src`
 * or `srcdoc`, which replaces it at its load.
 */
function loadsAnotherDocument(owner: FrameOwner, doc: Document): boolean {
  if (doc.URL !== 'about:blank') return false;
  if (nativeCall<boolean>(owner, 'hasAttribute', 'srcdoc')) return true;
  const src = nativeCall<string | null>(owner, 'getAttribute', sourceAttribute(owner))?.trim();
  return !!src && new URL(src, owner.baseURI).href !== 'about:blank';
}

export function registerDom(ctx: Context) {
  const { session, nodes, objects } = ctx;
  let observer: MutationObserver | null = null;
  /** Keeps the agent's own writes out of the observer's records (core/nodes/own-mutations.ts). */
  let unsinkMutations: (() => void) | null = null;
  /** Each search's results: the page's nodes, then each merged frame's part (domains/dom/merged.ts). */
  const searches = new Map<string, { found: Node[]; parts: SearchPart[] }>();
  const merged = mergedDom(ctx);
  let searchSeq = 0;

  function emitChildren(parent: Node, depth = 1, pierce = false) {
    const children = nodes.children(parent).map(child => nodes.serialize(child, depth - 1, pierce));
    nodes.childrenSent.add(parent);
    session.emit('DOM.setChildNodes', {
      parentId: nodes.idOf(parent),
      nodes: children,
    } satisfies Protocol.DOM.SetChildNodesEvent);
  }

  /** Like Chrome's PushChildNodesToFrontend: walks into children the client already has. */
  function pushChildren(node: Node, depth: number, pierce = false) {
    if (!isElement(node) && !isDocument(node) && !isDocumentFragment(node)) return;
    if (!nodes.childrenSent.has(node)) {
      emitChildren(node, depth === Infinity ? -1 : depth, pierce);
      return;
    }
    if (depth <= 1) return;
    for (const child of nodes.children(node)) pushChildren(child, depth - 1, pierce);
  }

  /** The previous visible sibling the client already has: `unsent` tells those it does not. */
  function previousVisibleSibling(node: Node, unsent: (node: Node) => boolean): Node | null {
    for (let n = node.previousSibling; n; n = n.previousSibling) if (nodes.isVisible(n) && !unsent(n)) return n;
    return null;
  }

  /** Reports pseudo-elements that appeared or disappeared on hosts within `roots`. */
  function refreshPseudoElements(roots?: Node[]) {
    for (const [host, sent] of nodes.pseudoSent) {
      if (!host.isConnected) {
        nodes.pseudoSent.delete(host);
        continue;
      }
      if (roots && !roots.some(root => root === host || root.contains(host))) continue;
      const hostId = nodes.knownId(host);
      if (hostId === undefined) continue;
      const current = new Set(nodes.activePseudoTypes(host));
      for (const type of current) {
        if (sent.has(type)) continue;
        session.emit('DOM.pseudoElementAdded', {
          parentId: hostId,
          pseudoElement: nodes.serializePseudo(nodes.pseudoOf(host, type)),
        } satisfies Protocol.DOM.PseudoElementAddedEvent);
      }
      for (const type of sent) {
        if (current.has(type)) continue;
        session.emit('DOM.pseudoElementRemoved', {
          parentId: hostId,
          pseudoElementId: nodes.idOf(nodes.pseudoOf(host, type)),
        } satisfies Protocol.DOM.PseudoElementRemovedEvent);
      }
      nodes.pseudoSent.set(host, current);
    }
  }
  ctx.refreshPseudoElements = refreshPseudoElements;

  /**
   * The element holding a frame: a same-origin iframe's, or a cross-origin one's, whose frame id
   * is its child target's (the frontend grafts the child target's document under it).
   */
  function frameOwner(frameId: string): Element {
    const frame = ctx.frames.byId(frameId);
    if (frame?.owner) return frame.owner;
    if (frame) throw new CdpError('Frame with the given id does not belong to the target.');
    let found: FrameOwner | undefined;
    for (const { document: doc } of ctx.frames) {
      walkFrameOwners(doc, ctx.frames.shadowRootOf, node => {
        if (!found && isFrameOwner(node) && isCrossOrigin(node) && childTargets.frameIdOf(node) === frameId)
          found = node;
      });
    }
    if (!found) throw new CdpError('Frame with the given id was not found.');
    return found;
  }

  /**
   * Sends an iframe the client knows again if its frame changed since it was sent: Chrome removes
   * and inserts it, with its new document (or none, once it is gone or out of reach). An initial
   * empty document about to be replaced by the iframe's `src` is not sent: the one loaded is.
   */
  function resendFrameOwner(owner: FrameOwner, reloaded = false) {
    const doc = ctx.frames.ofOwner(owner)?.document;
    if (!reloaded && (doc === nodes.contentDocumentOf(owner) || (doc && loadsAnotherDocument(owner, doc)))) return;
    const parent = owner.parentNode;
    const ownerId = nodes.knownId(owner);
    const parentId = parent ? nodes.knownId(parent) : undefined;
    if (!parent || ownerId === undefined || parentId === undefined || !nodes.childrenSent.has(parent)) return;
    session.emit('DOM.childNodeRemoved', { parentNodeId: parentId, nodeId: ownerId });
    nodes.forget(owner);
    const previous = previousVisibleSibling(owner, n => nodes.knownId(n) === undefined);
    session.emit('DOM.childNodeInserted', {
      parentNodeId: parentId,
      previousNodeId: previous ? nodes.idOf(previous) : 0,
      node: nodes.serialize(owner, 0),
    } satisfies Protocol.DOM.ChildNodeInsertedEvent);
  }

  /**
   * Iframes whose frame changed, sent again together in a microtask: after the mutations being
   * reported, and once for a frame replaced by another (an iframe loads synchronously when it
   * is inserted or moved, before its mutation is reported).
   */
  let changedFrames: Set<FrameOwner> | null = null;
  function onFrameChange({ type, frame }: FrameChange) {
    if (!observer || !frame.owner) return;
    // Each document a frame loads has its own realm.
    if (type !== 'detached') patchAttachShadow(frame);
    if (!changedFrames) {
      const changed = (changedFrames = new Set());
      queueMicrotask(() => {
        // Dropped by DOM.disable meanwhile: Chrome sends no DOM event after it.
        if (changedFrames !== changed) return;
        changedFrames = null;
        // Pending mutations first, so that the client has the iframe's current place.
        flushMutations();
        changed.forEach(owner => resendFrameOwner(owner));
      });
    }
    changedFrames.add(frame.owner);
  }
  let stopFrames: (() => void) | null = null;

  /** Reports DOM changes for the parts of the tree the client has received. */
  function onMutations(records: MutationRecord[]) {
    // Iframes added or removed are registered now, so that they are sent with their frame.
    if (touchesFrames(records, nodes.shadowRootOf)) ctx.frames.sync();
    reportMutations(records);
    // Attribute and tree changes can make selectors such as `.x::before` start or stop matching.
    // devtools-anywhere's own elements (the highlight layer, …) change nothing on the page.
    const roots = records.filter(r => !isOwnChange(r)).map(r => r.target);
    if (roots.length) refreshPseudoElements(roots);
  }

  /** Whether a record only concerns devtools-anywhere's own elements. */
  function isOwnChange(record: MutationRecord): boolean {
    if (closestOwn(record.target)) return true;
    if (record.type !== 'childList') return false;
    const changed = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
    return changed.length > 0 && changed.every(n => isElement(n) && isOwn(n));
  }

  function reportMutations(records: MutationRecord[]) {
    // The records describe the DOM step by step, but siblings are read from its final state:
    // nodes inserted by a later record must not serve as the position of an earlier one.
    const pending = new Set<Node>();
    for (const record of records) record.addedNodes.forEach(node => pending.add(node));
    // Like Chrome, each attribute change is reported with the value it set: the old value of the
    // next change to the attribute, or its current value.
    const valueAfter = new Map<MutationRecord, string | null>();
    const later = new Map<Node, Map<string, string | null>>();
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i];
      const name = record?.attributeName;
      if (!record || record.type !== 'attributes' || !name || !isElement(record.target)) continue;
      const values = later.get(record.target) ?? new Map<string, string | null>();
      later.set(record.target, values);
      valueAfter.set(
        record,
        values.has(name) ? (values.get(name) ?? null) : nativeCall<string | null>(record.target, 'getAttribute', name)
      );
      values.set(name, record.oldValue);
    }
    for (const record of records) {
      const target = record.target;
      const targetId = nodes.knownId(target);
      if (record.type === 'childList') {
        if (targetId === undefined) {
          record.addedNodes.forEach(node => pending.delete(node));
          continue;
        }
        if (!nodes.childrenSent.has(target)) {
          record.addedNodes.forEach(node => pending.delete(node));
          session.emit('DOM.childNodeCountUpdated', {
            nodeId: targetId,
            childNodeCount: nodes.children(target).length,
          });
          continue;
        }
        record.removedNodes.forEach(node => {
          const nodeId = nodes.knownId(node);
          if (nodeId === undefined) return;
          session.emit('DOM.childNodeRemoved', { parentNodeId: targetId, nodeId });
          nodes.forget(node);
        });
        record.addedNodes.forEach((node, k) => {
          pending.delete(node);
          if (!nodes.isVisible(node) || node.parentNode !== target) return;
          // The sibling it was inserted after, as Chrome reports it right away, if the client has it.
          let previous = k ? (record.addedNodes[k - 1] ?? null) : record.previousSibling;
          if (previous && (!nodes.isVisible(previous) || nodes.knownId(previous) === undefined))
            previous = previousVisibleSibling(node, n => pending.has(n));
          // Like Chrome, an inserted iframe comes without its frame, which does not exist yet when
          // Chrome reports it; the iframe is sent again with its document once that is loaded.
          const owner = isFrameOwner(node) ? node : null;
          session.emit('DOM.childNodeInserted', {
            parentNodeId: targetId,
            previousNodeId: previous ? nodes.idOf(previous) : 0,
            node: nodes.serialize(node, 0, false, !!owner),
          } satisfies Protocol.DOM.ChildNodeInsertedEvent);
          if (owner) resendFrameOwner(owner);
        });
      } else if (record.type === 'attributes' && targetId !== undefined && isElement(target)) {
        const name = record.attributeName;
        if (name === null || HIDDEN_ATTRIBUTES.includes(name)) continue;
        const written = valueAfter.has(record)
          ? (valueAfter.get(record) ?? null)
          : nativeCall<string | null>(target, 'getAttribute', name);
        const value = shownAttribute(target, name, written);
        if (value === null) session.emit('DOM.attributeRemoved', { nodeId: targetId, name });
        else session.emit('DOM.attributeModified', { nodeId: targetId, name, value });
      } else if (record.type === 'characterData' && targetId !== undefined) {
        session.emit('DOM.characterDataModified', {
          nodeId: targetId,
          characterData: truncateNodeValue(target.nodeValue ?? ''),
        });
      }
    }
  }

  /** Reports pending mutations now, so the client knows the nodes a command returns. */
  function flushMutations() {
    if (observer) onMutations(observer.takeRecords());
  }

  const OBSERVE: MutationObserverInit = {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    characterData: true,
  };

  function observe() {
    observer?.disconnect();
    observer = new MutationObserver(onMutations);
    unsinkMutations?.();
    unsinkMutations = sinkMutations(observer, onMutations);
    observer.observe(ctx.frames.top.document, OBSERVE);
    stopFrames ??= ctx.frames.onChange(onFrameChange);
    // A merged frame's document is its agent's: sent again when the frame links again (reloaded).
    merged.follow(owner => {
      flushMutations();
      resendFrameOwner(owner, true);
    });
  }
  // Like shadow roots, the document of each iframe sent is observed (by the same observer, which
  // keeps the order of changes across documents).
  nodes.onContentDocument = doc => observer?.observe(doc, OBSERVE);
  // Observing the document does not reach into shadow trees: observe each one sent.
  nodes.onShadowRoot = root => observer?.observe(root, OBSERVE);
  nodes.pushToClient = node => (observer ? nodes.push(node, parent => emitChildren(parent)) : undefined);

  // Shadow roots attached to hosts the client already knows are pushed to it, in the top page and
  // in each frame's document. The prototypes are only patched while the client follows the tree
  // (getDocument until disable).
  const attachShadow = attachShadowHook((host, root) => {
    const hostId = observer ? nodes.knownId(host) : undefined;
    if (hostId === undefined) return;
    const serialized = nodes.serialize(root, 0);
    serialized.shadowRootType = root.mode === 'open' ? 'open' : 'closed';
    nodes.onShadowRoot?.(root);
    session.emit('DOM.shadowRootPushed', { hostId, root: serialized } satisfies Protocol.DOM.ShadowRootPushedEvent);
  });
  const patchAttachShadow = (frame: Frame) => attachShadow.patch(realmOf(frame.document));

  const element = (ref: NodeRef) => resolveElement(ctx, ref);
  const history = historyOf(ctx);

  session.register('DOM', {
    enable: () => {},
    disable() {
      observer?.disconnect();
      observer = null;
      unsinkMutations?.();
      unsinkMutations = null;
      stopFrames?.();
      stopFrames = null;
      changedFrames = null;
      attachShadow.unpatch();
      merged.unfollow();
      searches.clear();
      history.reset();
    },

    async getDocument(params: Protocol.DOM.GetDocumentRequest): Promise<Protocol.DOM.GetDocumentResponse> {
      nodes.reset();
      searches.clear();
      // Chrome's DiscardFrontendBindings: edits on the old node ids can no longer be undone.
      history.reset();
      observe();
      ctx.frames.sync();
      for (const frame of ctx.frames) patchAttachShadow(frame);
      const top = ctx.frames.top.document;
      // With the documents of merged frames, each of whose agents starts a new tree too.
      const serialize = () => nodes.serialize(top, params.depth ?? 2, params.pierce);
      return { root: await merged.graft(serialize, !!params.pierce, true) };
    },

    async requestChildNodes(params: Protocol.DOM.RequestChildNodesRequest) {
      const depth = params.depth ?? 1;
      const node = resolveNode(ctx, params);
      // Like Chrome, children the client has are not sent again unless deeper ones are asked for:
      // the frontend asks again while its first request is pending, and would replace the nodes it
      // has (an iframe's grafted document with them) by new ones.
      // Deeper ones are sent like Chrome: one setChildNodes per parent whose children the client lacks.
      pushChildren(node, depth === -1 ? Infinity : depth, params.pierce);
      await merged.pushInside(node, depth, !!params.pierce);
    },

    async describeNode(params: Protocol.DOM.DescribeNodeRequest): Promise<Protocol.DOM.DescribeNodeResponse> {
      const node = resolveNode(ctx, params);
      const serialize = () => nodes.serialize(node, params.depth ?? 0, params.pierce);
      const described = await merged.graft(serialize, !!params.pierce, false);
      // describeNode does not push the node: report a 0 node id unless the client knows it.
      // Like Chrome, the frame a node is in; for an iframe, the frame it holds.
      const frameId = (isFrameOwner(node) && described.frameId) || ctx.frames.ofNode(node).id;
      return { node: { ...described, nodeId: nodes.knownId(node) ?? 0, frameId } };
    },

    resolveNode(params: Protocol.DOM.ResolveNodeRequest): Protocol.DOM.ResolveNodeResponse {
      const node = resolveNode(ctx, params);
      const id = params.executionContextId;
      // In an isolated world (Page.createIsolatedWorld), an object of its own. Like Chrome, any
      // frame's context takes any node; an unknown one is refused with Chrome's words.
      const world = ctx.worlds.byId(id);
      if (id !== undefined && !world && !ctx.frames.byContext(id))
        throw new CdpError('Node with given id does not belong to the document');
      return { object: objects.wrap(node, { group: params.objectGroup, world: world?.id }) };
    },

    /** The container an @container rule's query is answered by, which the Styles pane links the rule to. */
    getContainerForNode(params: Protocol.DOM.GetContainerForNodeRequest): Protocol.DOM.GetContainerForNodeResponse {
      const container = containerFor(element(params), {
        name: params.containerName,
        physicalAxes: params.physicalAxes,
        logicalAxes: params.logicalAxes,
        queriesScrollState: params.queriesScrollState,
        queriesAnchored: params.queriesAnchored,
      });
      return container ? { nodeId: nodes.push(container, parent => emitChildren(parent)) } : {};
    },

    /** The descendants whose matching rules query the container (Elements panel: container badge). */
    getQueryingDescendantsForContainer(
      params: Protocol.DOM.GetQueryingDescendantsForContainerRequest
    ): Protocol.DOM.GetQueryingDescendantsForContainerResponse {
      const descendants = queryingDescendants(element(params), ctx.containerQueries);
      return { nodeIds: descendants.map(el => nodes.push(el, parent => emitChildren(parent))) };
    },

    requestNode(params: Protocol.DOM.RequestNodeRequest): Protocol.DOM.RequestNodeResponse {
      return { nodeId: nodes.push(resolveNode(ctx, params), parent => emitChildren(parent)) };
    },

    getFrameOwner(params: Protocol.DOM.GetFrameOwnerRequest): Protocol.DOM.GetFrameOwnerResponse {
      const owner = frameOwner(params.frameId);
      const backendNodeId = nodes.backendIdOf(owner);
      // Like Chrome, a node id only once the client has the document.
      if (nodes.knownId(ctx.frames.top.document) === undefined) return { backendNodeId };
      return { backendNodeId, nodeId: nodes.push(owner, parent => emitChildren(parent)) };
    },

    async pushNodesByBackendIdsToFrontend(params: Protocol.DOM.PushNodesByBackendIdsToFrontendRequest) {
      const nodeIds = params.backendNodeIds.map(id => {
        const node = merged.nsOf({ backendNodeId: id }) === undefined ? nodes.getByBackendId(id) : undefined;
        return node ? nodes.push(node, parent => emitChildren(parent)) : 0;
      });
      // Those of merged frames, by their agents; each position on its own, as Chrome resolves them.
      const byFrame = new Map<number, { index: number; id: number }[]>();
      params.backendNodeIds.forEach((id, index) => {
        const ns = merged.nsOf({ backendNodeId: id });
        if (ns !== undefined) byFrame.set(ns, [...(byFrame.get(ns) ?? []), { index, id }]);
      });
      for (const [ns, entries] of byFrame) {
        const result = await merged.ask(ns, 'DOM.pushNodesByBackendIdsToFrontend', {
          backendNodeIds: entries.map(e => e.id),
        });
        const pushed: unknown = typeof result === 'object' && result !== null ? Reflect.get(result, 'nodeIds') : [];
        entries.forEach(({ index }, k) => {
          const nodeId: unknown = Array.isArray(pushed) ? pushed[k] : 0;
          nodeIds[index] = typeof nodeId === 'number' ? nodeId : 0;
        });
      }
      return { nodeIds };
    },

    getAttributes: (params: Protocol.DOM.GetAttributesRequest): Protocol.DOM.GetAttributesResponse => ({
      attributes: visibleAttributes(element(params)),
    }),

    setAttributeValue(params: Protocol.DOM.SetAttributeValueRequest) {
      const el = element(params);
      history.record(editAttributes(el, () => nativeCall(el, 'setAttribute', params.name, params.value)));
    },

    setAttributesAsText(params: Protocol.DOM.SetAttributesAsTextRequest) {
      const el = element(params);
      const parsed = el.ownerDocument.createElement('template');
      // Parse in the element's namespace, where e.g. SVG's `viewBox` keeps its case.
      const context = isSvgElement(el) ? 'svg' : isMathMlElement(el) ? 'math' : null;
      parsed.innerHTML = context
        ? `<${context}><${context} ${params.text}></${context}></${context}>`
        : `<div ${params.text}></div>`;
      const outer = parsed.content.firstElementChild;
      const source = context ? outer?.firstElementChild : outer;
      const attrs = source ? Array.from(nativeGet<NamedNodeMap>(source, 'attributes')) : [];
      // Like Chrome, an attribute that is set again keeps its place and is only reported as modified.
      history.record(
        editAttributes(el, () => {
          if (params.name && !attrs.some(attr => attr.name === params.name))
            nativeCall(el, 'removeAttribute', params.name);
          for (const attr of attrs) nativeCall(el, 'setAttributeNS', attr.namespaceURI, attr.name, attr.value);
        })
      );
    },

    removeAttribute(params: Protocol.DOM.RemoveAttributeRequest) {
      const el = element(params);
      history.record(editAttributes(el, () => nativeCall(el, 'removeAttribute', params.name)));
    },

    setNodeValue(params: Protocol.DOM.SetNodeValueRequest) {
      const node = resolveNode(ctx, params);
      history.record(
        editNodeValue(node, () => {
          node.nodeValue = params.value;
        })
      );
    },

    getOuterHTML(params: Protocol.DOM.GetOuterHTMLRequest): Protocol.DOM.GetOuterHTMLResponse {
      return { outerHTML: outerHTML(resolveNode(ctx, params)) };
    },

    setOuterHTML(params: Protocol.DOM.SetOuterHTMLRequest) {
      const el = element(params);
      history.record(patchOuterHTML(el, params.outerHTML));
    },

    setNodeName(params: Protocol.DOM.SetNodeNameRequest): Protocol.DOM.SetNodeNameResponse {
      const el = element(params);
      const renamed = el.ownerDocument.createElement(params.name);
      for (const attr of Array.from(nativeGet<NamedNodeMap>(el, 'attributes')))
        if (!HIDDEN_ATTRIBUTES.includes(attr.name))
          nativeCall(
            renamed,
            'setAttributeNS',
            attr.namespaceURI,
            attr.name,
            shownAttribute(el, attr.name, attr.value) ?? attr.value
          );
      history.record(
        editReplace(
          el,
          () => {
            while (el.firstChild) renamed.appendChild(el.firstChild);
            el.replaceWith(renamed);
          },
          true
        )
      );
      flushMutations();
      return { nodeId: nodes.idOf(renamed) };
    },

    removeNode(params: Protocol.DOM.RemoveNodeRequest) {
      const node = resolveNode(ctx, params);
      history.record(editPosition(node, () => node.parentNode?.removeChild(node)));
    },

    moveTo(params: Protocol.DOM.MoveToRequest): Protocol.DOM.MoveToResponse | Promise<unknown> {
      // Within a merged frame, its agent moves it; not across the iframe (-32000).
      const ns = merged.oneFrame([params.nodeId, params.targetNodeId, params.insertBeforeNodeId]);
      if (ns !== undefined)
        return merged.ask(ns, 'DOM.moveTo', params).then(result => {
          merged.recordEdit(ns);
          return result;
        });
      const node = resolveNode(ctx, params);
      const target = resolveNode(ctx, { nodeId: params.targetNodeId });
      const before = params.insertBeforeNodeId ? resolveNode(ctx, { nodeId: params.insertBeforeNodeId }) : null;
      history.record(editPosition(node, () => target.insertBefore(node, before)));
      flushMutations();
      return { nodeId: nodes.idOf(node) };
    },

    copyTo(params: Protocol.DOM.CopyToRequest): Protocol.DOM.CopyToResponse | Promise<unknown> {
      const ns = merged.oneFrame([params.nodeId, params.targetNodeId, params.insertBeforeNodeId]);
      if (ns !== undefined)
        return merged.ask(ns, 'DOM.copyTo', params).then(result => {
          merged.recordEdit(ns);
          return result;
        });
      const copy = shownCopy(resolveNode(ctx, params));
      // The copy is not forced into any pseudo-class state.
      if (isElement(copy))
        for (const el of [
          copy,
          ...Array.from(nativeCall<NodeListOf<Element>>(copy, 'querySelectorAll', HIDDEN_SELECTOR)),
        ])
          for (const name of HIDDEN_ATTRIBUTES) nativeCall(el, 'removeAttribute', name);
      const target = resolveNode(ctx, { nodeId: params.targetNodeId });
      const before = params.insertBeforeNodeId ? resolveNode(ctx, { nodeId: params.insertBeforeNodeId }) : null;
      history.record(editPosition(copy, () => target.insertBefore(copy, before)));
      flushMutations();
      return { nodeId: nodes.idOf(copy) };
    },

    querySelector(params: Protocol.DOM.QuerySelectorRequest): Protocol.DOM.QuerySelectorResponse {
      const found = nativeCall<Element | null>(resolveContainer(ctx, params), 'querySelector', params.selector);
      return { nodeId: found ? nodes.push(found, parent => emitChildren(parent)) : 0 };
    },

    querySelectorAll(params: Protocol.DOM.QuerySelectorAllRequest): Protocol.DOM.QuerySelectorAllResponse {
      const found = Array.from(
        nativeCall<NodeListOf<Element>>(resolveContainer(ctx, params), 'querySelectorAll', params.selector)
      );
      return { nodeIds: found.map(node => nodes.push(node, parent => emitChildren(parent))) };
    },

    async performSearch(params: Protocol.DOM.PerformSearchRequest): Promise<Protocol.DOM.PerformSearchResponse> {
      const searchId = String(++searchSeq);
      ctx.frames.sync();
      const found = searchNodes(
        Array.from(ctx.frames, frame => frame.document),
        params.query,
        n => nodes.isVisible(n),
        host => nodes.shadowRootOf(host)
      );
      // Like Chrome, the documents of merged frames too, each searched by its agent, after the page's.
      const parts = await merged.search(params);
      searches.set(searchId, { found, parts });
      return { searchId, resultCount: parts.reduce((n, part) => n + part.count, found.length) };
    },

    async getSearchResults(
      params: Protocol.DOM.GetSearchResultsRequest
    ): Promise<Protocol.DOM.GetSearchResultsResponse> {
      const search = searches.get(params.searchId);
      if (!search) throw new CdpError('No search session with given id found');
      const total = search.parts.reduce((n, part) => n + part.count, search.found.length);
      if (params.fromIndex < 0 || params.toIndex > total || params.fromIndex >= params.toIndex)
        throw new CdpError('Invalid search result range');
      const nodeIds = search.found
        .slice(params.fromIndex, params.toIndex)
        .map(node => nodes.push(node, parent => emitChildren(parent)));
      let start = search.found.length;
      for (const part of search.parts) {
        const from = Math.max(params.fromIndex - start, 0);
        const to = Math.min(params.toIndex - start, part.count);
        start += part.count;
        if (from >= to) continue;
        const result = await merged
          .ask(part.ns, 'DOM.getSearchResults', { searchId: part.searchId, fromIndex: from, toIndex: to })
          .catch(() => undefined);
        const ids: unknown = typeof result === 'object' && result !== null ? Reflect.get(result, 'nodeIds') : undefined;
        for (let i = from; i < to; i++) {
          const id: unknown = Array.isArray(ids) ? ids[i - from] : 0;
          nodeIds.push(typeof id === 'number' ? id : 0);
        }
      }
      return { nodeIds };
    },

    discardSearchResults(params: Protocol.DOM.DiscardSearchResultsRequest) {
      for (const part of searches.get(params.searchId)?.parts ?? [])
        merged.ask(part.ns, 'DOM.discardSearchResults', { searchId: part.searchId }).catch(() => {});
      searches.delete(params.searchId);
    },

    getBoxModel(params: Protocol.DOM.GetBoxModelRequest): Protocol.DOM.GetBoxModelResponse | Promise<unknown> {
      const ns = merged.nsOf(params);
      if (ns !== undefined) return merged.quadsIn(ns, 'DOM.getBoxModel', params);
      return { model: boxModel(element(params)) };
    },

    getContentQuads(
      params: Protocol.DOM.GetContentQuadsRequest
    ): Protocol.DOM.GetContentQuadsResponse | Promise<unknown> {
      const ns = merged.nsOf(params);
      if (ns !== undefined) return merged.quadsIn(ns, 'DOM.getContentQuads', params);
      const node = resolveNode(ctx, params);
      // Chrome also reports the line boxes of a text node.
      return { quads: contentQuads(isText(node) ? node : element(params)) };
    },

    async getNodeForLocation(params: Protocol.DOM.GetNodeForLocationRequest): Promise<unknown> {
      // The page's element under devtools-anywhere's own UI, which the page tree does not have.
      // Like Chrome, the point is in the top document, not its viewport, and a point on an iframe
      // finds the node there in the iframe's document.
      const top = ctx.frames.top.window;
      const x = params.x - top.scrollX;
      const y = params.y - top.scrollY;
      const hit = hitTest(ctx.frames.top.document, x, y, e => !closestOwn(e));
      const el = hit?.el;
      if (!el) throw new CdpError('No node found at given location');
      // On a merged frame's iframe, the node there, found by the frame's agent.
      const inFrame = await merged.nodeAt(el, hit.x, hit.y, params);
      if (inFrame) return inFrame;
      const nodeId = nodes.knownId(el);
      return {
        backendNodeId: nodes.backendIdOf(el),
        frameId: ctx.frames.ofNode(el).id,
        ...(nodeId !== undefined && { nodeId }),
      };
    },

    collectClassNamesFromSubtree(params: Protocol.DOM.CollectClassNamesFromSubtreeRequest) {
      const root = element(params);
      const names = new Set<string>();
      const classed = Array.from(nativeCall<NodeListOf<Element>>(root, 'querySelectorAll', '[class]'));
      for (const el of [root, ...classed]) el.classList.forEach(c => names.add(c));
      return { classNames: Array.from(names) };
    },

    setInspectedNode(params: Protocol.DOM.SetInspectedNodeRequest) {
      const node = resolveNode(ctx, params);
      nodes.inspected = [node, ...nodes.inspected.filter(n => n !== node)].slice(0, 5);
    },

    focus(params: Protocol.DOM.FocusRequest) {
      (resolveNode(ctx, params) as HTMLElement).focus?.();
    },

    scrollIntoViewIfNeeded(params: Protocol.DOM.ScrollIntoViewIfNeededRequest) {
      const { rect, doc } = scrollIntoViewIfNeeded(element(params), params.rect);
      // In a cross-origin iframe, its parent's agent scrolls on outward.
      if (doc === ctx.frames.top.document)
        childTargets.parent?.send(JSON.stringify({ method: SCROLL_PARENT, params: { rect } }));
    },

    /** Elements whose computed style matches any of the given ones (e.g. the Layout pane's grids). */
    getNodesForSubtreeByStyle(
      params: Protocol.DOM.GetNodesForSubtreeByStyleRequest
    ): Protocol.DOM.GetNodesForSubtreeByStyleResponse {
      const found: Element[] = [];
      const visit = (root: ParentNode) => {
        for (const el of nativeCall<NodeListOf<Element>>(root, 'querySelectorAll', '*')) {
          if (!nodes.isVisible(el) || closestOwn(el)) continue;
          const style = styleOf(el);
          if (params.computedStyles.some(({ name, value }) => style.getPropertyValue(name) === value)) found.push(el);
          const shadowRoot = params.pierce && nodes.shadowRootOf(el);
          if (shadowRoot) visit(shadowRoot);
        }
      };
      visit(resolveContainer(ctx, params));
      return { nodeIds: found.map(el => nodes.push(el, parent => emitChildren(parent))) };
    },

    /**
     * Finds a node by the path the frontend keeps to select it again after a reload: pairs of
     * the index among the parent's children (`u`/`a` for a shadow root, `d` for an iframe's
     * document) and the node name.
     */
    pushNodeByPathToFrontend(
      params: Protocol.DOM.PushNodeByPathToFrontendRequest
    ): Protocol.DOM.PushNodeByPathToFrontendResponse | Promise<unknown> {
      const parts = params.path.split(',');
      ctx.frames.sync();
      let node: Node = ctx.frames.top.document;
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const [key = '', name = ''] = [parts[i], parts[i + 1]];
        // Into a merged frame's document: the rest of the path is its agent's.
        const inFrame = key === 'd' && isFrameOwner(node) ? merged.pushPath(node, parts.slice(i + 2)) : undefined;
        if (inFrame) return inFrame;
        const next: Node | null | undefined =
          key === 'u' || key === 'a'
            ? isElement(node)
              ? nodes.shadowRootOf(node)
              : null
            : key === 'd'
              ? isFrameOwner(node)
                ? ctx.frames.ofOwner(node)?.document
                : null
              : nodes.children(node)[Number(key)];
        if (!next || next.nodeName !== name) throw new CdpError('No node with given path found');
        node = next;
      }
      return { nodeId: nodes.push(node, parent => emitChildren(parent)) };
    },

    getTopLayerElements: () => ({ nodeIds: [] }),
    markUndoableState: () => history.markUndoableState(),
    async undo() {
      history.undo();
      await merged.replayed();
    },
    async redo() {
      history.redo();
      await merged.replayed();
    },
    hideHighlight: () => session.call('Overlay.hideHighlight'),
    highlightNode: (params: Protocol.Overlay.HighlightNodeRequest) => session.call('Overlay.highlightNode', params),
  });
}
