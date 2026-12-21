import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { closestOwn } from '../../core/nodes/nodes';
import type { Frame } from '../../core/frames/frames';
import { ownerContentToTop, parentFrameDocument } from '../../core/frames/geometry';
import { childTargets } from '../../core/frames/child-targets';
import { FAN_OUT_TIMEOUT, mergedFrames, ownerOfId } from '../../core/frames/merged-frames';
import { documentOf, isElement, isFrameOwner, isNode, isText, realmOf } from '../../core/realm';
import { resolveNode } from '../dom/dom';
import { CdpError } from '../../core/session';
import { listenNative, nextFrame, unlistenNative } from '../../core/natives';
import { walkFrameOwners } from '../../core/frames/frames';
import { overlayData, registerOverlayTools } from './tools';
import {
  mapHighlight,
  MERGED_HIGHLIGHTS,
  type MergedReply,
  type MergedRequest,
  registerMergedHighlights,
} from './merged';
import { OverlayDrawing, type DrawCall, type InspectorOverlayLoader } from './drawing';
import { bool, deserialize, mandatory, type Shape } from './params';
import { layoutShiftRegions, layoutShiftsObservable } from './hud/layout-shifts';
import { fpsMeter } from './hud/fps-meter';
import { scrollBottleneckRects } from './hud/scroll-bottlenecks';
import { frameAccessibility, frameConfig, type FrameAccessibility, type FrameHighlight } from './highlights/frame';
import type { AccessibilityLoader } from '../accessibility/accessibility';
import { RANK } from '../../core/top-layer';
import { containerQueryHighlight } from './highlights/container-query';
import { gridHighlight } from './highlights/grid';
import { laysOutItems } from './highlights/common';
import { flexHighlight, flexItemHighlight } from './highlights/flex';
import { nodeHighlightCall, quadEntry, quadHighlightCall, visibleNode, type Parts } from './highlights/node';

/**
 * The overlay's z-index: the highest there is. Where popovers are missing, <devtools-anywhere>
 * cannot put its panel and toggler in the top layer, and gives them that z-index instead: the
 * overlay goes one below them then, so as not to cover them.
 */
const Z_INDEX = typeof HTMLElement.prototype.showPopover === 'function' ? 2147483647 : 2147483646;

/** A highlight's config; highlightFrame's, which Chrome's overlay code draws alone, has `frame`. */
type Config = Protocol.Overlay.HighlightConfig & {
  frame?: FrameHighlight;
};

/** What a node's highlight draws: the node, its config, and the selector whose matches go with it. */
interface NodeTarget {
  node: Element | Text;
  config: Config;
  selector: string | undefined;
  /** Whether its label is drawn: not while inspect mode's hover holds Ctrl or Cmd (omit_tooltip_). */
  info: boolean;
}

/**
 * The highlight's tool: draws with Chrome's overlay code in the highlight's drawing layer what
 * `compose` makes of a node (Blink's InspectorHighlight), or a quad, or a merged iframe's node;
 * a node's again when the page scrolls or the viewport changes, like Chrome.
 */
class Highlighter {
  private readonly drawing: OverlayDrawing;
  /** The calls of a node's highlight; `redraw` asks for them again once more of their data is in. */
  private readonly compose: (target: NodeTarget, redraw: () => void) => DrawCall[];

  constructor(drawing: OverlayDrawing, compose: (target: NodeTarget, redraw: () => void) => DrawCall[]) {
    this.drawing = drawing;
    this.compose = compose;
  }
  /** The highlighted node. */
  private current: NodeTarget | null = null;
  /** Whether something is drawn. */
  private shownNow = false;
  private tracking: AbortController | null = null;
  private cancelFrame: (() => void) | null = null;
  private drawn = 0;

  /**
   * Bumped by every highlight and hide, in the order the commands arrive: a highlight awaited
   * elsewhere (a merged frame's) draws only if nothing came after it, as in Chrome.
   */
  get generation(): number {
    return this.drawn;
  }

  /**
   * Takes the next generation for a highlight still to be drawn (a merged frame's, awaited): its
   * turn is its command's, so that a later command, of the same kind or not, stands.
   */
  claim(): number {
    const before = this.shown();
    this.claimed = { generation: ++this.drawn, before, passedOver: false };
    return this.drawn;
  }

  /**
   * The last {@link claim}, while nothing came after it: the generation of what was shown when it
   * was taken, and whether a hide passed it over.
   */
  private claimed: { generation: number; before: number; passedOver: boolean } | null = null;

  /**
   * A failed {@link claim}, while nothing came after it: what is shown is still of the generation
   * `before`. Generations only go up, so that none is handed out twice.
   */
  private failed: { generation: number; before: number } | null = null;

  /**
   * The generation each failed {@link claim} left shown, by its own: a command that came after the
   * failed one hides the same highlight as one that came before it, whatever was claimed since.
   */
  private stands = new Map<number, number>();

  /** The generation of the highlight shown: the current one, or the one a failed claim left. */
  private shown(): number {
    return this.failed?.generation === this.drawn ? this.failed.before : this.drawn;
  }

  /**
   * Hides the highlight of generation `since`, as a command sent after it does in Chrome: also when
   * only a {@link claim} came after it, still awaited (its outcome then takes the place of nothing).
   */
  hideSince(since: number) {
    const shownSince = this.stands.get(since) ?? since;
    if (this.drawn === since || this.shown() === shownSince) return this.hide();
    const claimed = this.claimed;
    if (claimed?.generation !== this.drawn || claimed.before !== shownSince) return;
    claimed.passedOver = true;
    this.erase();
  }

  /**
   * A {@link claim} that drew nothing (its command failed): like Chrome's failed command, it leaves
   * what was drawn before it, unless a hide came meanwhile ({@link hideSince}).
   */
  unclaim(generation: number) {
    const claimed = this.claimed;
    if (claimed?.generation !== generation || this.drawn !== generation) return;
    this.claimed = null;
    if (claimed.passedOver) return this.hide();
    this.failed = { generation, before: claimed.before };
    // Few at a time: those of highlights long gone go.
    if (this.stands.size > 16) this.stands.clear();
    this.stands.set(generation, claimed.before);
  }

  hide() {
    this.drawn++;
    this.erase();
  }

  /** Takes what is drawn away. */
  private erase() {
    this.untrack();
    this.shownNow = false;
    this.drawing.draw([]);
  }

  /** Whether `el` is highlighted right now. */
  showing(el: Element): boolean {
    return this.current?.node === el && this.shownNow;
  }

  /** Highlights a node, and the matches of `selector` (highlightNode's), with their labels. */
  element(node: Element | Text, config: Config = {}, bump = true, selector?: string, info = true) {
    if (bump) this.drawn++;
    if (this.current?.node !== node || !this.tracking) this.track(node);
    this.current = { node, config, selector, info };
    this.draw(this.current);
  }

  /** Redraws at most once per frame. */
  private redraw = () => {
    if (this.cancelFrame) return;
    this.cancelFrame = nextFrame(() => {
      this.cancelFrame = null;
      if (this.current?.node.isConnected) this.draw(this.current);
    });
  };

  private track(node: Element | Text) {
    if (this.tracking) this.tracking.abort();
    this.tracking = new AbortController();
    const options = {
      capture: true,
      passive: true,
      signal: this.tracking.signal,
    };
    // Scrolling in the iframes holding the node moves it too, and does not reach the top window.
    for (
      let doc = documentOf(node), parent = parentFrameDocument(doc);
      parent;
      doc = parent, parent = parentFrameDocument(doc)
    )
      listenNative(realmOf(doc), 'scroll', this.redraw, options);
    // By the browser's own addEventListener: the page's wrappers (zone.js) do not see ours.
    listenNative(globalThis, 'scroll', this.redraw, options);
    listenNative(globalThis, 'resize', this.redraw, options);
    // Pinch zoom and the on-screen keyboard move the visual viewport only.
    if (visualViewport) {
      listenNative(visualViewport, 'scroll', this.redraw, options);
      listenNative(visualViewport, 'resize', this.redraw, options);
    }
  }

  private untrack() {
    this.tracking?.abort();
    this.tracking = null;
    this.current = null;
    this.cancelFrame?.();
    this.cancelFrame = null;
  }

  private draw(target: NodeTarget) {
    this.shownNow = true;
    // Kept while a node is highlighted, though drawn empty: not loaded anew each hover.
    this.drawing.draw(this.compose(target, this.redraw), true);
  }

  /**
   * Draws a merged sandboxed iframe's node, out of reach: its calls as its agent made them, mapped
   * into the top viewport. Drawn in the generation {@link claim}ed for its command.
   */
  remote(calls: DrawCall[]) {
    this.untrack();
    this.shownNow = true;
    this.drawing.draw(calls, true);
  }

  /** Draws highlightRect's or highlightQuad's quad. */
  quad(call: DrawCall) {
    this.drawn++;
    this.untrack();
    this.shownNow = true;
    this.drawing.draw([call]);
  }
}

const isQuad = (q: unknown): q is number[] => Array.isArray(q) && q.every(n => typeof n === 'number');

function isBoxModel(value: unknown): value is Protocol.DOM.BoxModel {
  if (typeof value !== 'object' || value === null) return false;
  return ['margin', 'border', 'padding', 'content'].every(key => isQuad(Reflect.get(value, key)));
}

/**
 * A merged sandboxed iframe's agent inspects its own document, which this page's input does not
 * reach, and hides what it highlighted; its nodes' highlights are drawn here (`highlightMerged`).
 */
mergedFrames.registerRoutes('Overlay', {
  fanOut: [
    'Overlay.enable',
    'Overlay.disable',
    'Overlay.setInspectMode',
    'Overlay.hideHighlight',
    'Overlay.setShowWindowControlsOverlay',
  ],
});

/** A window controls overlay config, as Chrome deserializes it. */
const WINDOW_CONTROLS: Shape = {
  showCSS: ['boolean'],
  selectedPlatform: ['string'],
  themeColor: ['string'],
};

/**
 * The grid, flex and container parts of an element's highlight, as Blink adds them to it
 * (AppendNodeHighlight): a grid container's grid when the config asks for it (the deprecated
 * cssGridColor first, as dashed lines of that color, else gridHighlightConfig), a flex container's
 * and a flex item's parts, the container outline. None for an element content-visibility skips.
 */
function highlightParts(ctx: Context, el: Element, config: Config): Parts {
  const legacy = config.cssGridColor;
  const grid =
    // An alpha left out is 1, as in Chrome: opaque black is a color.
    legacy && (legacy.r || legacy.g || legacy.b || (legacy.a ?? 1))
      ? { rowLineColor: legacy, columnLineColor: legacy, rowLineDash: true, columnLineDash: true }
      : config.gridHighlightConfig;
  const parts: Parts = {};
  // A fieldset gets the persistent grid overlay, not the hovered one (measured).
  const gridInfo = grid && laysOutItems(el, 'hovered grid') ? gridHighlight(el, grid, ctx.declaredValue) : null;
  if (gridInfo) parts['gridInfo'] = [gridInfo];
  const container = config.flexContainerHighlightConfig;
  const flexInfo = container ? flexHighlight(el, container) : null;
  if (flexInfo) parts['flexInfo'] = [flexInfo];
  const item = config.flexItemHighlightConfig;
  const flexItemInfo = item ? flexItemHighlight(el, item) : null;
  if (flexItemInfo) parts['flexItemInfo'] = [flexItemInfo];
  // The container outline, which the Styles pane asks for on hovering a container link.
  const query = config.containerQueryContainerHighlightConfig;
  const outline = query ? containerQueryHighlight(el, query, ctx.containerQueries) : null;
  if (outline) parts['containerQueryInfo'] = [outline];
  return parts;
}

/**
 * The calls of a node's highlight (NodeHighlightTool::Draw): the node's, with its label when `info`,
 * then one for each match of the selector, without. `accessibility` gives the label's name and role.
 */
function nodeHighlightCalls(
  ctx: Context,
  target: { node: Element | Text; config: Config; selector: string | undefined },
  info: boolean,
  accessibility: (el: Element) => FrameAccessibility | null
): DrawCall[] {
  const { config, selector } = target;
  const { node, visibility } = visibleNode(target.node);
  // A frame's highlight: the content box's fill and outline, and the label (highlightFrame).
  const effective = config.frame ? frameConfig(config.frame) : config;
  const parts = (el: Element | Text, locked: boolean) =>
    isElement(el) && !locked && !config.frame ? highlightParts(ctx, el, config) : {};
  const calls: DrawCall[] = [
    nodeHighlightCall({
      node,
      visibility,
      config: effective,
      info,
      accessibility: config.frame
        ? config.frame.accessibility
        : isElement(node) && info && config.showInfo === true
          ? accessibility(node)
          : null,
      // The node drawn is locked in both cases: Blink adds no parts for it (AppendNodeHighlight).
      parts: parts(node, visibility !== 'none'),
    }),
  ];
  if (!selector) return calls;
  const root = node.getRootNode();
  const base = root.nodeType === 11 || root.nodeType === 9 ? (root as ParentNode) : documentOf(node);
  let matches: Element[];
  try {
    matches = Array.from(base.querySelectorAll(selector));
  } catch {
    // Not a selector: nothing more, as in Chrome.
    return calls;
  }
  for (const el of matches) {
    const shown = visibleNode(el);
    // Skipped when content-visibility locks an ancestor.
    if (shown.visibility === 'isLockedAncestor') continue;
    calls.push(
      nodeHighlightCall({
        node: el,
        visibility: shown.visibility,
        config,
        info: false,
        accessibility: null,
        parts: parts(el, shown.visibility === 'isLocked'),
      })
    );
  }
  return calls;
}

export function registerOverlay(
  ctx: Context,
  loadInspectorOverlay: InspectorOverlayLoader | undefined,
  loadAccessibility: AccessibilityLoader | undefined
) {
  const { session, nodes } = ctx;
  // Like Chrome's highlight, a grid container's grid when the config asks for it: the deprecated
  // cssGridColor first, as dashed lines of that color, else gridHighlightConfig.
  const gridDrawing = new OverlayDrawing(
    loadInspectorOverlay,
    Z_INDEX,
    'overlay-highlight-drawing',
    RANK.highlightDrawing,
    'highlight'
  );
  // The window controls overlay's title bar: like Chrome's, an inspect tool, which the others and
  // the persistent overlays' commands take the place of (InspectorOverlayAgent::PickTheRightTool).
  const windowControls = new OverlayDrawing(
    loadInspectorOverlay,
    Z_INDEX,
    'overlay-window-controls',
    RANK.highlightDrawing,
    'windowControlsOverlay'
  );
  // Drawn again on resizes, as Chrome's overlay is, for the package's canvas to take the new size.
  let windowControlsCalls: DrawCall[] = [];
  // The viewport size, for a second after each resize: like Chrome's (ShowViewSizeTool), an
  // inspect tool of its own, on a page of its own, which draws nothing else.
  const viewSize = new OverlayDrawing(
    loadInspectorOverlay,
    Z_INDEX,
    'overlay-viewport-size',
    RANK.viewportSize,
    'viewportSize'
  );
  /** Bumped by every inspect tool a command installs, as the highlighter's generation. */
  let toolGeneration = 0;
  /**
   * Like Chrome's InspectorOverlayAgent: one inspect tool at a time, which needs Overlay.enable
   * (SetInspectTool), and one overlay page, set to the last tool's and to the highlight's for the
   * hinge and the cutout; what that page cannot draw is not seen (measured in Chrome 159): the
   * persistent overlays need a tool that draws them (theirs, highlightNode's, inspect mode's), the
   * hinge and the cutout the highlight's page, and the title bar its page, where it stays, once
   * hidden, while the hinge or the cutout keeps the overlay up. Only inspect mode's tool takes the
   * page's input (`startInspect`); a highlight's goes once the mouse moves (`hideOnMouseMove`).
   */
  let tool: 'none' | 'persistent' | 'highlight' | 'quad' | 'search' | 'windowControls' | 'viewSize' = 'none';
  let overlayPage: 'highlight' | 'persistent' | 'windowControls' | 'viewportSize' = 'highlight';
  let enabled = false;
  const redrawWindowControls = () => windowControls.draw(windowControlsCalls);
  /** Shows what the tool and the overlay page draw. */
  const applyTool = () => {
    // The pages measured: only the highlight's draws the hinge and the cutout.
    const device = overlayPage === 'highlight';
    overlayTools.show(['persistent', 'highlight', 'search'].includes(tool), device);
    const titleBar =
      overlayPage === 'windowControls' && (tool === 'windowControls' || overlayTools.hasDevice())
        ? windowControlsCalls
        : [];
    if (titleBar.length) listenNative(globalThis, 'resize', redrawWindowControls);
    else unlistenNative(globalThis, 'resize', redrawWindowControls);
    windowControls.draw(titleBar);
    viewSize.draw(tool === 'viewSize' ? [['drawViewSize', '']] : []);
    listenHideOnMouseMove(tool === 'highlight');
  };
  /** Installs a tool (SetInspectTool), none until Overlay.enable. */
  const setTool = (next: typeof tool) => {
    toolGeneration++;
    tool = enabled ? next : 'none';
    // A tool that takes inspect mode's input on the page takes it in the merged sandboxed iframes
    // too, whose agents hear of neither the command nor the resize: left without a tool there till
    // the page's next pick. Not a highlight's, which the next mouse move over the page or in the
    // iframe ends there as here.
    if ((tool === 'quad' || tool === 'viewSize') && stopInspect && !mergedUntooled) {
      const client = mergedFrames.forSession(session);
      for (const [ns] of mergedFrames.frames()) {
        mergedUntooled = true;
        // The title bar hidden only leaves the iframe's agent without a tool.
        client.ask(ns, 'Overlay.setShowWindowControlsOverlay', {}, FAN_OUT_TIMEOUT).catch(() => {});
      }
    }
    if (tool !== 'none')
      overlayPage =
        tool === 'persistent' || tool === 'windowControls' ? tool : tool === 'viewSize' ? 'viewportSize' : 'highlight';
    applyTool();
  };
  /**
   * Chrome's PickTheRightTool: inspect mode's, else the persistent overlays' if any, else none.
   * Merged sandboxed iframes' agents left without a tool (the title bar, `setTool`) pick theirs too.
   */
  const pickTool = () => {
    // The area screenshot's tool, not there yet (roadmap), would come before the persistent overlays'.
    setTool(stopInspect ? 'search' : areaScreenshot ? 'none' : overlayTools.hasLists() ? 'persistent' : 'none');
    if (!mergedUntooled) return;
    mergedUntooled = false;
    const client = mergedFrames.forSession(session);
    // setPausedInDebuggerMessage only picks, there as here.
    for (const [ns] of mergedFrames.frames())
      client.ask(ns, 'Overlay.setPausedInDebuggerMessage', {}, FAN_OUT_TIMEOUT).catch(() => {});
  };
  /** Whether the merged sandboxed iframes' agents were left without a tool. */
  let mergedUntooled = false;
  /** Whether inspect mode is captureAreaScreenshot. */
  let areaScreenshot = false;
  session.onReset(() => {
    tool = 'none';
    overlayPage = 'highlight';
    windowControlsCalls = [];
    mergedUntooled = false;
    areaScreenshot = false;
    clearTimeout(viewSizeTimer);
    applyTool();
  });
  // Kept while an element is highlighted, drawn empty for one with no grid or flex parts.
  const accessibility = frameAccessibility(ctx, loadAccessibility);
  // The label's accessible name and role, drawn again once accessibility.js is in; worked out once
  // per highlight, not again on each scroll.
  const named = new WeakMap<object, Map<Element, FrameAccessibility | null>>();
  const highlighter = new Highlighter(gridDrawing, (target, redraw) => {
    let known = named.get(target);
    if (!known) named.set(target, (known = new Map()));
    const cache = known;
    return nodeHighlightCalls(ctx, target, target.info, el => {
      if (cache.has(el)) return cache.get(el) ?? null;
      const found = accessibility.now(el, redraw);
      // Not loaded yet: asked again once it is.
      if (found !== undefined) cache.set(el, found);
      return found ?? null;
    });
  });
  registerMergedHighlights(ctx, {
    overlay: (kind, el, config) => (kind === 'isolated' ? null : overlayData(ctx, kind, el, config)),
    // A merged iframe's node: its accessible name and role once accessibility.js is in.
    hover: async (node, config, selector) => {
      const target = { node, config, selector, info: true };
      const shown = visibleNode(node).node;
      const a11y = isElement(shown) && config.showInfo === true ? await accessibility(shown) : null;
      return nodeHighlightCalls(ctx, target, true, () => a11y);
    },
  });
  let stopInspect: (() => void) | null = null;
  /**
   * The viewport size's tool on each resize, as Chrome's, once enabled; inspect mode's or the
   * persistent overlays' picked again a second after the last one, whatever came meanwhile.
   */
  let viewSizeTimer: ReturnType<typeof setTimeout> | undefined;
  // Each takes a highlight's place, as any tool picked or installed does.
  // Before Overlay.enable the label is not shown, but the pick a second after is still made.
  const onResize = () => {
    if (enabled) {
      highlighter.hide();
      setTool('viewSize');
    }
    clearTimeout(viewSizeTimer);
    viewSizeTimer = setTimeout(() => {
      highlighter.hide();
      pickTool();
    }, 1000);
  };
  const showViewSizeOnResize = (show: boolean) => {
    if (show) listenNative(globalThis, 'resize', onResize);
    else unlistenNative(globalThis, 'resize', onResize);
  };
  session.onReset(() => showViewSizeOnResize(false));
  const showLayoutShifts = layoutShiftRegions(Z_INDEX);
  session.onReset(() => showLayoutShifts(false));
  const showFpsMeter = fpsMeter(Z_INDEX);
  session.onReset(() => showFpsMeter(false));
  const showScrollBottlenecks = scrollBottleneckRects(ctx, Z_INDEX);
  session.onReset(() => showScrollBottlenecks(false));
  // Isolation's holes clear the highlight under them, which Chrome draws on the same canvas first.
  const overlayTools = registerOverlayTools(ctx, Z_INDEX, loadInspectorOverlay, holes => {
    gridDrawing.clip(holes);
  });

  /**
   * The element holding a frame, as Chrome finds it; none for the top frame, whose highlight is
   * nothing. A cross-origin or opaque frame's is looked for among the frame owners.
   */
  function frameOwner(frameId: string): Element | null {
    const frame = ctx.frames.byId(frameId);
    if (frame) return frame.owner ?? null;
    let found: Element | null = null;
    for (const { document: doc } of ctx.frames)
      walkFrameOwners(doc, ctx.frames.shadowRootOf, node => {
        if (found || !isFrameOwner(node)) return;
        if (ctx.frames.opaqueOf(node)?.id === frameId || childTargets.frameIdOf(node) === frameId) found = node;
      });
    if (!found) throw new CdpError('Invalid frame id');
    return found;
  }

  /** Element under a pointer event, of any frame, ignoring devtools-anywhere's own UI. */
  function targetOf(event: Event): Element | null {
    const el = isNode(event.target) && isElement(event.target) ? event.target : null;
    return el && !closestOwn(el) ? el : null;
  }

  /**
   * A mouse move taken by the highlight's tool, which inspect mode's, picked by it, does not see:
   * its pointermove, and the mousemove that follows it.
   */
  const movedAway = new WeakSet<Event>();
  let mouseMoveAway = false;
  /**
   * Like Chrome's NodeHighlightTool (HideOnMouseMove): a mouse move over the page, which goes on to
   * the page, ends the highlight and picks the right tool, inspect mode's included.
   */
  const hideOnMove = (event: Event) => {
    // A mouse's (or a pen's, which CDP sends as mouse events), as in Chrome (kMouseMove): not a touch's.
    if (tool !== 'highlight' || (event as PointerEvent).pointerType === 'touch' || !targetOf(event)) return;
    movedAway.add(event);
    mouseMoveAway = true;
    highlighter.hide();
    pickTool();
  };
  let stopHideOnMove: (() => void) | null = null;
  function listenHideOnMouseMove(on: boolean) {
    if (!on) {
      stopHideOnMove?.();
      stopHideOnMove = null;
      return;
    }
    if (stopHideOnMove) return;
    const listening = new AbortController();
    const listen = ({ window: win }: Frame) =>
      listenNative(win, 'pointermove', hideOnMove, { capture: true, signal: listening.signal });
    const unwatch = ctx.frames.onChange(({ type, frame }) => {
      if (type !== 'detached') listen(frame);
    });
    for (const frame of ctx.frames) listen(frame);
    stopHideOnMove = () => {
      unwatch();
      listening.abort();
    };
  }

  /**
   * Inspect mode: its listeners stay till it ends, but take the input only while its tool is the
   * one installed (SearchingForNodeTool), not while another took its place or before Overlay.enable.
   */
  function startInspect(config: Protocol.Overlay.HighlightConfig) {
    stopInspect?.();
    mouseMoveAway = false;
    const inspecting = (event: Event) => {
      if (event.type === 'pointermove' && !movedAway.has(event)) mouseMoveAway = false;
      else if (event.type === 'mousemove' && mouseMoveAway) {
        mouseMoveAway = false;
        return null;
      }
      return tool === 'search' && !movedAway.has(event) ? targetOf(event) : null;
    };
    let hovered: Element | null = null;
    let next: Element | null = null;
    /** Whether the label goes with the next hover's highlight, and went with the last one's. */
    let nextInfo = true;
    let hoveredInfo = true;
    let cancelFrame: (() => void) | null = null;
    const cancel = () => {
      cancelFrame?.();
      cancelFrame = null;
    };
    // Pointer events can come faster than frames: handle the latest one once per frame.
    const onFrame = () => {
      cancelFrame = null;
      const el = next;
      const info = nextInfo;
      if (tool !== 'search' || !el || (el === hovered && info === hoveredInfo && highlighter.showing(el))) return;
      hoveredInfo = info;
      // Over a merged sandboxed iframe's content (its border at most reaches this page): its agent,
      // in inspect mode too (fanned out), highlights and requests its own node there.
      if (childTargets.linkOf(el)?.merged) {
        highlighter.hide();
        hovered = el;
        return;
      }
      highlighter.element(el, config, true, undefined, info);
      if (el === hovered) return;
      hovered = el;
      // Like Chrome, so that the Elements panel reveals the hovered node.
      const nodeId = nodes.pushToClient?.(el);
      if (nodeId !== undefined) session.emit('Overlay.nodeHighlightRequested', { nodeId });
    };
    const swallow = (event: Event) => {
      if (!inspecting(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    // Like Chrome, a move over a node is the inspecting session's: neither the page nor another
    // session in inspect mode (started later) sees it. A cross-origin iframe's content sends this
    // window nothing, so Chrome's exception for out-of-process frames has nothing to apply to.
    const onMove = (event: Event) => {
      const el = inspecting(event);
      if (!el) return;
      swallow(event);
      // Like Chrome's: Ctrl or Cmd with Alt keeps the node highlighted, Ctrl or Cmd alone leaves
      // the label out (SearchingForNodeTool::HandleMouseMove).
      const mouse = event as MouseEvent;
      const { ctrlKey, metaKey } = mouse;
      if ((mouse.altKey || mouse.getModifierState('AltGraph')) && (ctrlKey || metaKey)) return;
      nextInfo = !(ctrlKey || metaKey);
      next = el;
      cancelFrame ??= nextFrame(onFrame);
    };
    const onClick = (event: Event) => {
      const el = inspecting(event);
      if (!el) return;
      swallow(event);
      cancel();
      highlighter.hide();
      session.emit('Overlay.inspectNodeRequested', {
        backendNodeId: nodes.backendIdOf(el),
      });
    };
    const listening = new AbortController();
    const options = { capture: true, signal: listening.signal };
    // Like Chrome, the nodes of same-origin iframes are inspected too: their input goes to their
    // own windows, each listened to (again once it loads another document).
    const listen = ({ window: win }: Frame) => {
      listenNative(win, 'pointermove', onMove, options);
      // Chrome consumes the whole input event, so the page sees nothing derived from it either:
      // no enter/leave/over/out, nor dblclick, contextmenu or auxclick from the eaten presses.
      for (const type of 'mousemove mouseover mouseout mouseenter mouseleave pointerover pointerout pointerenter pointerleave pointerdown mousedown pointerup mouseup dblclick contextmenu auxclick'.split(
        ' '
      ))
        listenNative(win, type, swallow, options);
      listenNative(win, 'click', onClick, options);
      // The page gets no touch input either, like in Chrome's inspect mode.
      const touchOptions = { ...options, passive: false };
      listenNative(win, 'touchstart', swallow, touchOptions);
      listenNative(win, 'touchmove', swallow, touchOptions);
      listenNative(win, 'touchend', swallow, touchOptions);
    };
    // A merged sandboxed iframe's agent hears nothing once the pointer leaves the iframe for the
    // page, whose agent highlights from then on: this one's highlight goes.
    if (childTargets.parentMerged)
      listenNative(
        ctx.frames.top.window,
        'mouseout',
        event => {
          if ((event as MouseEvent).relatedTarget !== null) return;
          cancel();
          next = hovered = null;
          highlighter.hide();
        },
        options
      );
    const unwatch = ctx.frames.onChange(({ type, frame }) => {
      if (type !== 'detached') listen(frame);
    });
    for (const frame of ctx.frames) listen(frame);
    stopInspect = () => {
      unwatch();
      listening.abort();
      cancel();
      highlighter.hide();
      stopInspect = null;
    };
  }

  /**
   * Highlights a node of a merged sandboxed iframe: like Chrome, on the page, over the iframe and
   * beyond its edges, by the box model the iframe's agent reports, placed by the iframe's content box.
   */
  async function highlightMerged(ns: number, params: Protocol.Overlay.HighlightNodeRequest) {
    const link = [...mergedFrames.frames()].find(([n]) => n === ns)?.[1];
    // Gone: the page's own handler answers as for any unknown id.
    if (!link) throw new CdpError('No node with given id found');
    const ids = {
      nodeId: params.nodeId,
      backendNodeId: params.backendNodeId,
      objectId: params.objectId,
    };
    const client = mergedFrames.forSession(session);
    // Its turn taken now, as the command arrives: a later one, sent before this one's answers, stands.
    const generation = highlighter.claim();
    const request: MergedRequest = {
      hover: { ...ids, config: params.highlightConfig, ...(params.selector && { selector: params.selector }) },
    };
    let model: Protocol.DOM.BoxModel | null, parts: unknown;
    try {
      let box: unknown;
      // An agent not answering in time fails the command, so that it does not wait for good.
      [box, parts] = await Promise.all([
        // Its box model, which an agent without the highlight's calls draws from; its failure (no
        // such node) fails the command, but not that of a node with no box, which Chrome highlights.
        client.ask(ns, 'DOM.getBoxModel', ids, FAN_OUT_TIMEOUT).catch((error: unknown) => error),
        // Its highlight's calls, in the iframe's viewport; none from an agent without them.
        client.ask(ns, MERGED_HIGHLIGHTS, request, FAN_OUT_TIMEOUT).catch(() => undefined),
      ]);
      const reported: unknown = typeof box === 'object' && box !== null ? Reflect.get(box, 'model') : undefined;
      model = isBoxModel(reported) ? reported : null;
      if (!model && !(parts as MergedReply | undefined)?.hover?.length) {
        if (box instanceof Error) throw box;
        throw new CdpError('Could not compute box model.');
      }
    } catch (error) {
      // Failed, it draws nothing and gives its turn back to what was there before it.
      highlighter.unclaim(generation);
      throw error;
    }
    // Hidden or highlighted again while asking: that later command stands, as in Chrome.
    if (highlighter.generation !== generation) return;
    const m = ownerContentToTop(link.owner);
    const hover = (parts as MergedReply | undefined)?.hover;
    // An agent without them: the boxes alone, from the box model it reports.
    const calls: DrawCall[] =
      hover?.length || !model
        ? (hover ?? [])
        : [
            [
              'drawHighlight',
              {
                paths: (['content', 'padding', 'border', 'margin'] as const).map(name => ({
                  ...quadEntry(model[name], params.highlightConfig[`${name}Color`]),
                  name,
                })),
                showRulers: false,
                showExtensionLines: false,
                showAccessibilityInfo: true,
                colorFormat: 'hex',
              },
            ],
          ];
    highlighter.remote(calls.map(([name, data]): DrawCall => [name, mapHighlight(data, m)]));
  }

  // The persistent overlays' commands, which in Chrome pick the inspect tool anew once done
  // (PickTheRightTool), an empty list or not: the title bar and highlightNode's highlight go (in
  // inspect mode, till the mouse moves again). Once a merged iframe's agent has checked its ids,
  // for a command naming its nodes, and only if they are.
  // A highlight or a title bar shown after the command, while it waited, stays: in Chrome it came after.
  const picked = (highlight: number, generation: number) => {
    highlighter.hideSince(highlight);
    if (toolGeneration === generation) pickTool();
  };
  const thenEnd =
    <P>(run: (params: P) => unknown) =>
    (params: P) => {
      const highlight = highlighter.generation;
      const generation = toolGeneration;
      const result = run(params);
      if (!(result instanceof Promise)) return void picked(highlight, generation);
      return result.then(() => picked(highlight, generation));
    };
  const commands = overlayTools.commands;
  const persistentCommands = {
    // Showing either, Chrome's overlay switches to the highlight's, the title bar gone.
    setShowHinge(params: Protocol.Overlay.SetShowHingeRequest) {
      commands.setShowHinge(params);
      if (params.hingeConfig) overlayPage = 'highlight';
      applyTool();
    },
    setShowDisplayCutout(params: Protocol.Overlay.SetShowDisplayCutoutRequest) {
      commands.setShowDisplayCutout(params);
      if (params.displayCutoutConfig) overlayPage = 'highlight';
      applyTool();
    },
    setShowGridOverlays: thenEnd(commands.setShowGridOverlays),
    setShowFlexOverlays: thenEnd(commands.setShowFlexOverlays),
    setShowContainerQueryOverlays: thenEnd(commands.setShowContainerQueryOverlays),
    setShowScrollSnapOverlays: thenEnd(commands.setShowScrollSnapOverlays),
    setShowIsolatedElements: thenEnd(commands.setShowIsolatedElements),
  };

  /**
   * Like Chrome's InspectorOverlayAgent::SetInspectTool, which the highlight commands go through:
   * an invalid request until Overlay.enable.
   */
  const showTool = () => {
    if (!enabled) throw new CdpError('Overlay must be enabled before a tool can be shown', -32600);
  };

  session.register('Overlay', {
    enable() {
      enabled = true;
    },
    disable() {
      enabled = false;
      stopInspect?.();
      areaScreenshot = false;
      highlighter.hide();
      showViewSizeOnResize(false);
      clearTimeout(viewSizeTimer);
      // Chrome puts the layer tree's debug state back as it was before the agent.
      showLayoutShifts(false);
      showFpsMeter(false);
      showScrollBottlenecks(false);
      overlayTools.clear();
      windowControlsCalls = [];
      setTool('none');
    },

    ...overlayTools.commands,
    ...persistentCommands,

    /** Highlights the frame's owner element, its content box only, in the colors given. */
    highlightFrame(params: Protocol.Overlay.HighlightFrameRequest) {
      const owner = frameOwner(params.frameId);
      // The top frame's picks the inspect tool anew, which takes the highlight away.
      // The tool is replaced now, as in Chrome, though drawn once the label's data is in: what
      // comes after this command and before then (a checked set* command's end) counts as after it.
      highlighter.hide();
      // The top frame's succeeds before Overlay.enable too, as in Chrome, which only picks.
      if (!owner) return void pickTool();
      showTool();
      setTool('highlight');
      const generation = highlighter.generation;
      return accessibility(owner).then(info => {
        // Hidden or highlighted again meanwhile: that later command stands, as in Chrome.
        if (highlighter.generation !== generation) return;
        highlighter.element(
          owner,
          {
            frame: {
              contentColor: params.contentColor,
              contentOutlineColor: params.contentOutlineColor,
              accessibility: info,
            },
          },
          false
        );
      });
    },

    /** Flashes where layout shifted, as Chrome's compositor does; before Overlay.enable too. */
    setShowLayoutShiftRegions(params: Protocol.Overlay.SetShowLayoutShiftRegionsRequest) {
      const show = bool(params, 'result');
      if (show && !layoutShiftsObservable())
        throw new CdpError('Not supported in the page: the browser does not report layout shifts');
      showLayoutShifts(show);
    },

    /** The frame rate and its graph, from the page's animation frames; before Overlay.enable too. */
    setShowFPSCounter: (params: Protocol.Overlay.SetShowFPSCounterRequest) => showFpsMeter(bool(params, 'show')),

    /** Where blocking touch and wheel listeners and touch-action are, of the page's; before Overlay.enable too. */
    setShowScrollBottleneckRects: (params: Protocol.Overlay.SetShowScrollBottleneckRectsRequest) =>
      showScrollBottlenecks(bool(params, 'show')),

    /** Only says whether resizes show it: one shown is picked away a second after, as in Chrome. */
    setShowViewportSizeOnResize: (params: Protocol.Overlay.SetShowViewportSizeOnResizeRequest) =>
      showViewSizeOnResize(params.show),

    highlightNode(params: Protocol.Overlay.HighlightNodeRequest) {
      mandatory(params, 'highlightConfig');
      const ns = ownerOfId(params.nodeId) ?? ownerOfId(params.backendNodeId) ?? ownerOfId(params.objectId);
      if (ns !== undefined) {
        showTool();
        setTool('highlight');
        return highlightMerged(ns, params);
      }
      const node = resolveNode(ctx, params);
      showTool();
      setTool('highlight');
      // An element or a text node, as Chrome's (its line boxes); any other draws nothing, having no box.
      if (isElement(node) || isText(node)) highlighter.element(node, params.highlightConfig, true, params.selector);
      else highlighter.hide();
      return undefined;
    },

    highlightRect(params: Protocol.Overlay.HighlightRectRequest) {
      showTool();
      setTool('quad');
      const { x, y, width, height } = params;
      const quad = [x, y, x + width, y, x + width, y + height, x, y + height];
      highlighter.quad(quadHighlightCall(quad, params.color, params.outlineColor));
    },

    highlightQuad(params: Protocol.Overlay.HighlightQuadRequest) {
      mandatory(params, 'quad');
      if (params.quad.length !== 8) throw new CdpError('Invalid Quad format');
      showTool();
      setTool('quad');
      highlighter.quad(quadHighlightCall(params.quad, params.color, params.outlineColor));
    },

    /** Ends a highlight's tool, as Chrome's, which picks the inspect tool anew; not the others. */
    hideHighlight() {
      highlighter.hide();
      if (tool === 'highlight' || tool === 'quad') pickTool();
    },

    // The page never pauses in a debugger, so there is no message to show; as in Chrome, it picks
    // the inspect tool anew, which ends the window controls overlay.
    setPausedInDebuggerMessage: () => pickTool(),

    /**
     * A fake title bar with the platform's window buttons, drawn by Chrome's overlay code; the
     * frontend itself rewrites the page's env(titlebar-area-*) fallbacks. Like any of Chrome's
     * inspect tools, showing it takes the highlight's or inspect mode's place, hiding it leaves no
     * tool; inspect mode itself goes on, its tool picked again by the next command that picks.
     */
    setShowWindowControlsOverlay(params: Protocol.Overlay.SetShowWindowControlsOverlayRequest) {
      const config = params.windowControlsOverlayConfig;
      // Given, null included, it is checked as Chrome deserializes it.
      if (config !== undefined) deserialize(config, WINDOW_CONTROLS, 'windowControlsOverlayConfig');
      highlighter.hide();
      // A merged sandboxed iframe's agent gets it too, which leaves it without a tool (no inspect
      // mode's, no highlight) till the page's next pick tells it to pick; the title bar is the
      // page's, drawn there once.
      if (childTargets.parentMerged) return void setTool('none');
      mergedUntooled = true;
      // Hidden, it stays on its page while the hinge or the cutout keeps the overlay up.
      if (!config || !enabled) setTool('none');
      if (!config) return;
      showTool();
      windowControlsCalls = [['drawWindowControlsOverlay', config]];
      setTool('windowControls');
    },

    setInspectMode(params: Protocol.Overlay.SetInspectModeRequest) {
      const modes: string[] = ['none', 'searchForNode', 'searchForUAShadowDOM', 'captureAreaScreenshot'];
      if (!modes.includes(params.mode)) throw new CdpError(`Unknown mode "${params.mode}" was provided.`);
      // Chrome asks for the config in every mode, none too (InspectorOverlayAgent::setInspectMode).
      const config = params.highlightConfig;
      if (!config) throw new CdpError('Internal error: highlight configuration parameter is missing');
      // The area screenshot's tool is not there yet (roadmap): that mode inspects nothing.
      areaScreenshot = params.mode === 'captureAreaScreenshot';
      if (params.mode === 'none' || areaScreenshot) stopInspect?.();
      else startInspect(config);
      pickTool();
    },
  });
}
