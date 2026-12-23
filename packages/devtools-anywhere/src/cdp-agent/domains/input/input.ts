import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { closestOwn } from '../../core/nodes/nodes';
import { platformOf } from '../../core/platform';
import { resizersTakeMouse } from '../overlay/tool-input/isolation-input';
import { screenshotTakesMouse } from '../overlay/tool-input/screenshot-tool';
import { toolsTakeKey } from '../overlay/tool-input/tool-keys';
import { onTouchSwitchedOn } from '../emulation/page-api/touch';
import { hoverAfterChange } from './hover-after-change';
import { askChild, type ChildLink, childTargets } from '../../core/frames/child-targets';
import { disconnect, newObserver, observe, takeRecords } from '../../core/natives';
import {
  flatParent,
  frameDocumentOf,
  hitPath,
  parentFrameDocument,
  pointInFrame,
  pointInOwnerContent,
} from '../../core/frames/geometry';
import {
  contentWindowOf,
  documentOf,
  isElement,
  isFrameOwner,
  isHtml,
  isHtmlElement,
  realmOf,
  styleOf,
} from '../../core/realm';

/** How long a cross-origin iframe's agent has to carry out forwarded input, in ms. */
const FORWARD_TIMEOUT = 5000;

type MouseEventRequest = Protocol.Input.DispatchMouseEventRequest | Protocol.Input.EmulateTouchFromMouseEventRequest;

/** What receives a mouse event: an element, or a document where no element is hit. */
type Target = Element | Document;

/** The boundary events of the pointer or of the mouse, whose hovers Chrome keeps apart. */
type Kind = 'pointer' | 'mouse';

/** A hovered target, or what takes its place once removed. */
type Hover = {
  /**
   * The target, or once it or an ancestor was removed from its document (moves and putting it back
   * included), what takes its place, measured in Chrome: the parent the outermost removed node had.
   */
  now: Target;
  /** `now` and its ancestors (see `ancestry`) as they were then: what later removals are checked against. */
  chain: Node[];
  removed: boolean;
  /**
   * The mouse's hover in an iframe's document that only a tap's mouse events reached: as measured in
   * Chrome, that document gets nothing when the mouse then moves out of it, as no move has been sent
   * into it; a later tap's mouse events elsewhere still take it out.
   */
  tapped?: boolean;
  /**
   * The top document's mouse hover once touch emulation was switched on: as measured in Chrome, the
   * mouse's next boundary events there start from nothing, without events, and a tap's mouse events
   * then take no iframe's document out (a move still takes out those a move went into).
   */
  forgotten?: boolean;
};

const BUTTON = { none: 0, left: 0, middle: 1, right: 2, back: 3, forward: 4 } as const;
/** `MouseEvent.buttons` bit of each button. */
const BUTTONS = { none: 0, left: 1, middle: 4, right: 2, back: 8, forward: 16 } as const;

/** CDP modifier bits: Alt=1, Ctrl=2, Meta/Command=4, Shift=8. */
const modifierKeys = (modifiers = 0) => ({
  altKey: (modifiers & 1) !== 0,
  ctrlKey: (modifiers & 2) !== 0,
  metaKey: (modifiers & 4) !== 0,
  shiftKey: (modifiers & 8) !== 0,
});

/**
 * A param of a wheel forwarded to a cross-origin iframe's agent, and the field of its answer, for
 * scroll chaining: set in the answer when nothing in the iframe's page could scroll, for the
 * parent's page to scroll on from the iframe, as Chrome chains a scroll across processes.
 */
const SCROLL_CHAIN = 'devtoolsAnywhereScrollChain';

/**
 * Scrolls the nearest scrollable ancestor that can still move in the direction of the delta;
 * false when none could.
 */
function scrollBy(target: Target, dx: number, dy: number): boolean {
  // From the target's document out through the iframes holding it, each viewport last.
  for (let doc: Document | null = documentOf(target), from = isElement(target) ? target : null; doc;) {
    for (let el = from; el; el = el.parentElement) {
      if (el === doc.documentElement || el === doc.body) break;
      const style = styleOf(el);
      const canX = /auto|scroll/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
      const canY = /auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
      const left = el.scrollLeft;
      const top = el.scrollTop;
      if (canX || canY) el.scrollBy(canX ? dx : 0, canY ? dy : 0);
      if (el.scrollLeft !== left || el.scrollTop !== top) return true;
    }
    const win = realmOf(doc);
    const parent = parentFrameDocument(doc);
    const [x, y] = [win.scrollX, win.scrollY];
    win.scrollBy(dx, dy);
    if (win.scrollX !== x || win.scrollY !== y) return true;
    if (!parent) return false;
    // Like Chrome, a frame that cannot scroll further passes the scroll on to its parent.
    from = win.frameElement;
    doc = parent;
  }
  return false;
}

/** A coordinate kept in a viewport of `size`. */
const clamp = (v: number, size: number) => Math.min(Math.max(v, 0), size - 1);

const isEditable = (el: Element | null) =>
  isHtml(el, 'textarea') ||
  (isHtml(el, 'input') && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(el.type)) ||
  (isHtmlElement(el) && el.isContentEditable);

/**
 * Input events from the frontend (the screencast view), replayed as DOM events. They are
 * synthetic (`isTrusted` is false): pages that check it ignore them, and browser defaults
 * that only trusted events trigger are carried out here where possible: focus on press,
 * click and double click on release, scrolling on wheel, text editing on key presses
 * (through `execCommand`, so it is undoable and fires `input`). Mouse events become touch
 * events while touch emulation is on (the screencast's "Use touch" toggle).
 *
 * Like Chrome, input over a same-origin iframe goes to the element under it in the iframe's
 * document, at the point in that document's viewport, as events of that document's window; and
 * keys and text go to the element focused in the focused frame.
 *
 * Input over a linked cross-origin iframe (core/frames/child-targets.ts) goes to the iframe's agent, as
 * Chrome routes it to the iframe's process: the same command, at the point in the iframe's
 * viewport, and keys and text while the iframe has the focus. The command goes over the link as
 * this agent's own, which the client does not see, and is answered once the iframe's agent has
 * carried it out.
 */
export function registerInput({ session, frames, probe, shadowRoots }: Context) {
  const top = frames.top;
  let emitTouch = false;
  /**
   * What the mouse is over in each document from the top one in (see `elementsAt`); none after a
   * move out of the viewport. Chrome keeps it apart for the pointer's boundary events and the
   * mouse's, which a tap's compatibility mouse events move alone.
   */
  let hovered: Record<Kind, Hover[]> = { pointer: [], mouse: [] };
  /** One observer for every root in `watched`, so that its records come in the order of the mutations. */
  let watcher: MutationObserver | null = null;
  /** The hovered documents and the shadow roots the hovered targets are in, which `watcher` observes. */
  let watched = new Set<Node>();
  /**
   * The mouse's last point (that of its last command: a wheel's or a tap's do not count, as in
   * Chrome), the buttons it held and whether a press there captures it, where the hover is taken
   * again once the page changed under it (see `rehover`).
   */
  let last: { x: number; y: number; buttons: number; captured: boolean } | null = null;
  const changes = hoverAfterChange(() => rehover(), top.window);
  // Animations made or played by script, which no event announces (`element.animate()`).
  probe.onAnimation(() => changes.changed());

  /**
   * Replays removals on the hovers, in the order they happened: a hover whose chain held a removed
   * node is taken by the parent that node had then (its host, out of a shadow root), as in Chrome.
   */
  function removals(records: MutationRecord[]) {
    const all = [...hovered.pointer, ...hovered.mouse];
    // A large batch of removals is mostly of nodes no hover holds.
    const held = new Set(all.flatMap(h => h.chain));
    for (const record of records)
      for (const node of record.removedNodes) {
        if (!held.has(node)) continue;
        const parent = (record.target.nodeType === 11 ? (record.target as ShadowRoot).host : record.target) as Target;
        for (const h of all) {
          const i = h.chain.indexOf(node);
          if (i < 0) continue;
          const rest = h.chain.slice(i + 1);
          h.now = parent;
          h.removed = true;
          h.chain = rest[0] === parent ? rest : ancestry(parent);
          for (const n of h.chain) held.add(n);
        }
      }
  }

  /**
   * Takes the removals into account, and has the hover taken again after the next layout when the
   * page changed (DevTools' own elements apart).
   */
  function mutated(records: MutationRecord[]) {
    if (records.some(record => record.type === 'childList')) removals(records);
    if (!changes.pending() && records.some(record => !closestOwn(record.target))) changes.changed();
  }

  /** Takes the mutations not seen yet into account. */
  const flush = () => {
    if (watcher) mutated(takeRecords(watcher));
  };

  /** Keeps `shadowRoots`' list up to date while something is hovered. */
  let releaseShadowRoots: (() => void) | null = null;
  let stopStale: (() => void) | null = null;

  /**
   * Observes the documents of `targets` and the shadow roots they are in (closed ones too, reached as
   * their children's parent) for removals, and these with every shadow root of those documents that
   * `shadowRoots` knows for changes that may move what is under the mouse (attributes the agent
   * writes, such as forced pseudo-classes, included: they may change the layout too); and only them.
   */
  function watch(targets: Target[]) {
    const roots = new Set<Node>();
    for (const target of targets) {
      roots.add(documentOf(target));
      for (let n: Node | null = target; n; n = n.parentNode ?? (n.nodeType === 11 ? (n as ShadowRoot).host : null))
        if (n.nodeType === 11) roots.add(n);
    }
    if (roots.size && !releaseShadowRoots) {
      releaseShadowRoots = shadowRoots.acquire();
      stopStale = shadowRoots.onStale(() => watch([...hovered.pointer, ...hovered.mouse].map(h => h.now)));
    } else if (!roots.size && releaseShadowRoots) {
      stopStale?.();
      releaseShadowRoots();
      releaseShadowRoots = stopStale = null;
    }
    if (roots.size) for (const root of shadowRoots.roots()) if (roots.has(root.ownerDocument)) roots.add(root);
    if (roots.size === watched.size && [...roots].every(root => watched.has(root))) return;
    // Disconnecting drops the records not taken yet.
    flush();
    watcher ??= newObserver(mutated);
    disconnect(watcher);
    for (const root of roots)
      observe(watcher, root, { childList: true, attributes: true, characterData: true, subtree: true });
    watched = roots;
    changes.watch(roots);
  }

  const hoverOf = (target: Target): Hover => ({ now: target, chain: ancestry(target), removed: false });

  let pressed: Target | null = null;
  /** The iframe holding the document of the press, which a drag is captured to; null at the top. */
  let pressedFrame: Element | null = null;
  /** Whether the press is the mouse's, which alone a release clicks for, or a touch's. */
  let pressedByMouse = false;
  const setPressed = (target: Target | null, mouse = false) => {
    pressed = target;
    pressedByMouse = mouse;
    pressedFrame = target && documentOf(target) !== top.document ? realmOf(target).frameElement : null;
  };
  /** Where the current touch started, to tell a tap from a drag. */
  let touchStart: { x: number; y: number; moved: boolean; cancelled: boolean } | null = null;
  /** The current touch started off the page: Chrome then only sends its tap a mouseover. */
  let touchOffPage = false;
  /**
   * The pointerId of the current or last touch: as in Chrome (measured on 159, and Blink's
   * PointerEventFactory), each new touch is a new pointer with the next id, from 2 (1 is the mouse's).
   */
  let touchId = 1;

  /** Switching touch emulation on starts the mouse's hover over, as in Chrome (measured on 159). */
  onTouchSwitchedOn(() => {
    const top = hovered.mouse[0];
    if (top) top.forgotten = true;
  });

  /**
   * The page's elements at a top viewport point, under DevTools' own, into iframes' documents and
   * shadow trees.
   */
  const elementsAt = (x: number, y: number): Element[] =>
    hitPath(top.document, x, y, el => !closestOwn(el), true).map(hit => hit.el);

  /**
   * Where a drag goes (`hit`: what is under the mouse), measured in Chrome, which captures the
   * mouse to the document holding the press: the element under the mouse in that document, not
   * descending into its iframes, or its root element where the mouse is off it (another document,
   * out of the viewport); the documents holding that one keep their iframe hovered.
   */
  function capturedPath(held: Document, hit: Target[]): Target[] {
    const docs: Document[] = [];
    for (let doc: Document | null = held; doc; doc = parentFrameDocument(doc)) docs.unshift(doc);
    const owners = docs.slice(1).flatMap(doc => realmOf(doc).frameElement ?? []);
    const under = hit[docs.length - 1];
    return [...owners, under && documentOf(under) === held ? under : (held.documentElement ?? held)];
  }

  const innermost = (path: Target[]): Target => path[path.length - 1] ?? top.document;

  /** Whether a document is still shown: the top one, or that of an iframe in a shown one. */
  function shown(doc: Document): boolean {
    if (doc === top.document) return true;
    const owner = doc.defaultView?.frameElement;
    return !!owner?.isConnected && frameDocumentOf(owner) === doc && shown(owner.ownerDocument);
  }

  /**
   * The document a drag is captured to, measured in Chrome: that of the frame the press was in,
   * whatever document it shows now (it navigated, the pressed element was removed); none once the
   * frame is gone. An iframe removed and put back keeps it, in its new document (measured).
   */
  function heldDocument(): Document | null {
    if (!pressed) return null;
    if (!pressedFrame) return top.document;
    const doc = frameDocumentOf(pressedFrame);
    return doc && shown(doc) ? doc : null;
  }

  /**
   * The link of the iframe `target` is, if its document is another agent's: a cross-origin
   * iframe's (a child target) or a sandboxed one's merged into this page's (core/frames/merged-frames.ts),
   * whose input Chrome routes into it alike.
   */
  const linkOf = (target: Target | null): ChildLink | undefined =>
    target && isElement(target) ? childTargets.linkOf(target)?.link : undefined;

  /**
   * The touch going on in a cross-origin iframe: the iframe's agent has it till it ends, or till
   * its link closes (the iframe gone or navigated), touch emulation is switched, or a new press
   * comes (the release was lost).
   */
  let touchIn: { link: ChildLink; owner: Element; off: () => void } | null = null;
  const endTouchIn = () => {
    touchIn?.off();
    touchIn = null;
  };

  /**
   * Sends a mouse (or touch) command on to a cross-origin iframe's agent, at the top viewport
   * point mapped into the iframe's viewport, and waits for it to be carried out.
   */
  async function forward(link: ChildLink, owner: Element, method: string, p: MouseEventRequest) {
    const at = pointInFrame(owner.ownerDocument, p.x, p.y);
    const inner = pointInOwnerContent(owner, at.x, at.y);
    const wheeled = p.type === 'mouseWheel';
    const result = await askChild(
      link,
      method,
      { ...p, x: inner.x, y: inner.y, ...(wheeled ? { [SCROLL_CHAIN]: true } : {}) },
      FORWARD_TIMEOUT
    );
    // Nothing in the iframe could scroll: like Chrome, the scroll goes on from the iframe out.
    if (wheeled && typeof result === 'object' && result !== null && Reflect.get(result, SCROLL_CHAIN) === true)
      return scrolled(owner, p);
    return undefined;
  }

  /**
   * Scrolls from `target` out for a wheel; when nothing could scroll and the wheel was forwarded
   * from a parent's agent, answers so, for that page to scroll on.
   */
  function scrolled(target: Target, p: MouseEventRequest) {
    if (scrollBy(target, p.deltaX ?? 0, p.deltaY ?? 0) || Reflect.get(p, SCROLL_CHAIN) !== true) return undefined;
    return { [SCROLL_CHAIN]: true };
  }

  /**
   * Mouse input over a cross-origin iframe, measured in Chrome: this page's documents get none of
   * it, not even an over or out (their hovered elements stay what they were), nor the iframe's
   * document an out once the mouse leaves it. Each page keeps its own press, as each process
   * does: a press here released over the iframe gets no click there (the iframe's page has no
   * press), and stays this page's, so a release over this page later clicks what holds both; a
   * press in the iframe released over this page clicks nothing here unless this page has a press
   * of its own. The focus moves into the iframe as its page focuses what was pressed.
   */
  function mouseInto(link: ChildLink, owner: Element, p: MouseEventRequest) {
    return forward(link, owner, 'Input.dispatchMouseEvent', p);
  }

  function mouseInit(p: MouseEventRequest, buttons: number, target: Target): MouseEventInit {
    const at = pointInFrame(documentOf(target), p.x, p.y);
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: realmOf(target),
      clientX: at.x,
      clientY: at.y,
      screenX: p.x + top.window.screenX,
      screenY: p.y + top.window.screenY,
      button: BUTTON[p.button ?? 'none'],
      buttons,
      detail: p.clickCount ?? 0,
      ...modifierKeys(p.modifiers),
    };
  }

  /** A mouse event of the target's own realm. */
  const mouseEvent = (target: Target, type: string, init: MouseEventInit) =>
    new (realmOf(target).MouseEvent)(type, init);
  const pointerEvent = (target: Target, type: string, init: PointerEventInit) =>
    new (realmOf(target).PointerEvent)(type, init);

  const mousePointer = (init: MouseEventInit): PointerEventInit => ({
    ...init,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
  });

  /**
   * Fires the pointer event and its compatibility mouse event; false if either was cancelled. As
   * measured in Chrome, a pointer event has no detail, and a move no button (-1).
   */
  function fire(target: Target, type: 'down' | 'up' | 'move', init: MouseEventInit) {
    const pointer = { ...mousePointer(init), detail: 0, ...(type === 'move' ? { button: -1 } : {}) };
    return (
      target.dispatchEvent(pointerEvent(target, `pointer${type}`, pointer)) &&
      target.dispatchEvent(mouseEvent(target, `mouse${type}`, init))
    );
  }

  /**
   * The node and its ancestors up to its document, through shadow roots to their hosts: what a
   * removal takes a hover with, in Chrome as in the DOM.
   */
  function ancestry(node: Target): Node[] {
    const chain: Node[] = [];
    for (let n: Node | null = node; n; n = n.parentNode ?? (n.nodeType === 11 ? (n as ShadowRoot).host : null))
      if (n.nodeType !== 11) chain.push(n);
    return chain;
  }

  /**
   * The node and its ancestors in the flat tree up to its document (a slotted node's slot, a shadow
   * root's host), along which Chrome sends enter and leave, clicks what holds a press and its
   * release and focuses on a press.
   */
  function flatAncestry(node: Target): Node[] {
    const chain: Node[] = [];
    for (
      let n: Node | null = node;
      n;
      n = isElement(n) ? (flatParent(n) ?? (n.parentNode?.nodeType === 9 ? n.parentNode : null)) : null
    )
      chain.push(n);
    return chain;
  }

  /**
   * One kind's boundary events (the pointer's or the mouse's) in one document as its hovered
   * target goes from `before` to `now` (either missing where the mouse is out of that document):
   * out, leaves (from `before` out to what holds both, the document included when `now` is
   * missing), over and enters (from there in to `now`). As measured in Chrome, a hovered target
   * removed (`removed`: `before` is what took its place, see `Hover`) gets no out, and the over
   * names what took its place as its related target, even when that is `now`.
   */
  function boundary(
    kind: Kind,
    before: Target | undefined,
    now: Target | undefined,
    p: MouseEventRequest,
    buttons: number,
    removed: boolean
  ) {
    const at = now ?? before;
    if (!at || (before === now && !removed)) return;
    // As measured in Chrome: no detail, and the pointer's have no button (-1) when a move made them.
    const init = { ...mouseInit(p, buttons, at), detail: 0 };
    const button = p.type === 'mouseMoved' ? -1 : (init.button ?? 0);
    const plain = { bubbles: false, cancelable: false, composed: false };
    const make = (target: Node, type: string, extra: MouseEventInit) =>
      kind === 'pointer'
        ? pointerEvent(target as Target, `pointer${type}`, mousePointer({ ...init, button, ...extra }))
        : mouseEvent(target as Target, `mouse${type}`, { ...init, ...extra });
    // As Chrome's BoundaryEventDispatcher: a target no longer in its document gets no out or over,
    // and the chains are taken after the out, only of targets still in it.
    if (before?.isConnected && !removed) before.dispatchEvent(make(before, 'out', { relatedTarget: now ?? null }));
    const from = before?.isConnected ? flatAncestry(before) : [];
    const to = now?.isConnected ? flatAncestry(now) : [];
    let i = from.length;
    let j = to.length;
    while (i > 0 && j > 0 && from[i - 1] === to[j - 1]) {
      i--;
      j--;
    }
    for (const n of from.slice(0, i)) n.dispatchEvent(make(n, 'leave', { ...plain, relatedTarget: now ?? null }));
    if (now?.isConnected) now.dispatchEvent(make(now, 'over', { relatedTarget: before ?? null }));
    for (const n of to.slice(0, j).reverse())
      n.dispatchEvent(make(n, 'enter', { ...plain, relatedTarget: before ?? null }));
  }

  /**
   * Moves the hover to what is under the point (nothing, out of the viewport), document by
   * document like Chrome: the documents the mouse left get their boundary events (the innermost
   * first), then from the top document in, each document whose hovered element changed; in each,
   * the pointer's events, then the mouse's. A document no longer shown gets none. A tap's
   * compatibility mouse events come without pointer events and move the mouse's hover alone
   * (`pointer` false).
   */
  function hover(next: Target[], p: MouseEventRequest, buttons: number, pointer = true) {
    const sameDocument = (a: Target | undefined, b: Target | undefined) =>
      !!a && !!b && documentOf(a) === documentOf(b);
    const kinds = pointer ? (['pointer', 'mouse'] as const) : (['mouse'] as const);
    /**
     * Left documents first, the innermost first (`order` below 0), then from the top one in; `keep`
     * when the hover at `depth` stays in its document.
     */
    const steps: { order: number; kind: Kind; depth: number; now: Target | undefined; keep: boolean }[] = [];
    flush();
    for (const kind of kinds) {
      const was = hovered[kind];
      for (let d = was.length - 1; d >= 0; d--) {
        const left = was[d]?.now;
        if (!left || sameDocument(left, next[d])) break;
        const out = pointer ? !was[d]?.tapped : !was[0]?.forgotten;
        if (shown(documentOf(left)) && out && !was[d]?.forgotten)
          steps.push({ order: -1 - d, kind, depth: d, now: undefined, keep: true });
      }
      next.forEach((now, d) => {
        const h = was[d];
        const keep = !!h && sameDocument(h.now, now);
        if (!keep || h.now !== now || h.removed || h.forgotten) steps.push({ order: d, kind, depth: d, now, keep });
      });
    }
    // Removals made by the listeners of these events count from the start.
    watch([...hovered.pointer, ...hovered.mouse].map(h => h.now).concat(next));
    // Stable: in each document the pointer's before the mouse's.
    steps.sort((a, b) => a.order - b.order);
    for (const { kind, depth, now, keep } of steps) {
      // What the listeners of the events so far removed, as Chrome learns it right away.
      flush();
      const kept = keep ? hovered[kind][depth] : undefined;
      const h = kept?.forgotten ? undefined : kept;
      // A document a move went into keeps that through a tap's mouse events in it.
      if (now) hovered[kind][depth] = { ...hoverOf(now), tapped: !pointer && depth > 0 && (kept?.tapped ?? true) };
      // A document a listener took away (its iframe removed or navigated) gets nothing more.
      const at = now ?? h?.now;
      if (at && shown(documentOf(at))) boundary(kind, h?.now, now, p, buttons, !!h?.removed);
    }
    for (const kind of kinds) {
      hovered[kind].length = next.length;
      // Unchanged where no step moved it, the hovers taken since kept.
      next.forEach((now, d) => (hovered[kind][d] ??= hoverOf(now)));
      // Mouse input, unlike a tap's, goes through each document under it.
      if (pointer) for (const h of hovered[kind]) h.tapped = false;
    }
    flush();
    watch([...hovered.pointer, ...hovered.mouse].map(h => h.now));
  }

  /**
   * Takes the hover again at the mouse's last point, once the page changed under it: as measured in
   * Chrome 159, boundary events alone, without modifiers, with the buttons held, a drag captured as a
   * move of it is; over a cross-origin iframe this page's documents keep their hover (see `mouseInto`).
   */
  function rehover() {
    if (!last) return;
    const p: MouseEventRequest = { type: 'mouseMoved', x: last.x, y: last.y };
    const hit = elementsAt(p.x, p.y);
    const held = last.captured ? heldDocument() : null;
    const path = held ? capturedPath(held, hit) : hit;
    const target = path[path.length - 1];
    if (target && isElement(target) && linkOf(target) && !childTargets.linkOf(target)?.merged) return;
    hover(path, p, last.buttons);
  }

  /** A wheel event, and the scroll unless cancelled; see {@link scrolled} for the answer. */
  function wheel(target: Target, p: MouseEventRequest) {
    const init = { ...mouseInit(p, 0, target), deltaX: p.deltaX ?? 0, deltaY: p.deltaY ?? 0, deltaMode: 0 };
    if (target.dispatchEvent(new (realmOf(target).WheelEvent)('wheel', init))) return scrolled(target, p);
    return undefined;
  }

  /** The held buttons, which only Input.dispatchMouseEvent reports. */
  const buttonsOf = (p: MouseEventRequest) => ('buttons' in p ? p.buttons : undefined);

  async function mouse(p: MouseEventRequest) {
    // Chrome's overlay has the mouse first: a press on an isolation resizer, the drag it starts.
    if (p.type !== 'mouseWheel' && resizersTakeMouse(p)) return undefined;
    // The area screenshot's: a press, the left button's drag, a release (screenshot-tool.ts).
    if (screenshotTakesMouse(p)) return undefined;
    const hit = elementsAt(p.x, p.y);
    const button = p.button ?? 'none';
    // A press or release out of the viewport goes to the root element, which the mouse is not over:
    // as in Chrome, the hover is still taken again for a change before it, and leaves the page.
    if (p.type === 'mouseMoved' || (p.type !== 'mouseWheel' && hit.length)) changes.taken();
    if (p.type !== 'mouseWheel')
      last = {
        x: p.x,
        y: p.y,
        buttons: buttonsOf(p) ?? (p.type === 'mouseReleased' ? 0 : BUTTONS[button]),
        captured: p.type === 'mousePressed' || (p.type === 'mouseMoved' && button !== 'none'),
      };
    // A drag is the move or release of a press in this page that carries its button; a release
    // in the top document is not captured, it goes to what is under the mouse.
    const held = button !== 'none' ? heldDocument() : null;
    const captured = held && (p.type === 'mouseMoved' || (p.type === 'mouseReleased' && held !== top.document));
    if (!captured && !hit.length) {
      // Out of the viewport, Chrome's page gets no wheel and a move leaves it; a press or a release
      // goes to the top document's root element.
      if (p.type === 'mouseWheel') return undefined;
      if (p.type === 'mouseMoved') {
        hover([], p, buttonsOf(p) ?? BUTTONS[button]);
        return undefined;
      }
    }
    const path = captured ? capturedPath(held, hit) : hit.length ? hit : [top.document.documentElement ?? top.document];
    const target = innermost(path);
    // Unlike a same-origin one, a cross-origin iframe still gets a drag over it (measured), its
    // page the move as any other.
    const link = linkOf(target);
    if (link && isElement(target)) {
      // A merged sandboxed iframe is of this page's process in Chrome: its element is hovered in
      // this page's document too, as a same-origin iframe's is.
      if (p.type !== 'mouseWheel' && childTargets.linkOf(target)?.merged)
        hover(path, p, buttonsOf(p) ?? (p.type === 'mouseReleased' ? 0 : BUTTONS[button]));
      // Since Chrome 158 a cross-origin frame's page can focus an element only while its frame
      // has the focus: a press gives the frame the focus first, as Chrome's does over an iframe,
      // <object> or <embed>, through its window, which fires no focus event at the element here
      // (Chrome fires none).
      if (p.type === 'mousePressed' && isFrameOwner(target)) contentWindowOf(target)?.focus();
      return await mouseInto(link, target, p);
    }
    switch (p.type) {
      case 'mouseMoved': {
        // Like Chrome, a move without buttons has those of its button.
        const buttons = buttonsOf(p) ?? BUTTONS[button];
        hover(path, p, buttons);
        fire(target, 'move', mouseInit(p, buttons, target));
        break;
      }
      case 'mousePressed': {
        // Like Chrome, a press elsewhere than the last move moves the hover there first.
        hover(path, p, buttonsOf(p) ?? BUTTONS[button]);
        setPressed(target, true);
        if (fire(target, 'down', mouseInit(p, buttonsOf(p) ?? BUTTONS[button], target))) focus(target);
        if (button === 'right')
          target.dispatchEvent(
            pointerEvent(target, 'contextmenu', { ...mousePointer(mouseInit(p, BUTTONS.right, target)), detail: 0 })
          );
        break;
      }
      case 'mouseReleased': {
        hover(path, p, buttonsOf(p) ?? 0);
        const init = mouseInit(p, buttonsOf(p) ?? 0, target);
        fire(target, 'up', init);
        const down = pressedByMouse ? pressed : null;
        setPressed(null);
        if (button === 'none' || !down) break;
        // The click goes to the nearest element that holds both the press and the release in the
        // flat tree (none when they are in different documents, or the pressed one was removed);
        // other buttons than the left one get an auxclick instead.
        const pressedIn = new Set(down.isConnected ? flatAncestry(down) : []);
        const clicked = flatAncestry(target).find(n => pressedIn.has(n));
        if (!clicked) break;
        // Like Chrome's, clicks are pointer events.
        if (button !== 'left') {
          clicked.dispatchEvent(pointerEvent(target, 'auxclick', mousePointer(init)));
          break;
        }
        clicked.dispatchEvent(pointerEvent(target, 'click', mousePointer(init)));
        if (p.clickCount === 2) clicked.dispatchEvent(mouseEvent(target, 'dblclick', init));
        break;
      }
      case 'mouseWheel':
        return wheel(target, p);
    }
    return undefined;
  }

  async function touch(p: MouseEventRequest) {
    // A touch that started in a cross-origin iframe is the iframe's agent's till it ends, as a
    // touch stays with what it touched; a wheel over one is too.
    if (touchIn && p.type === 'mousePressed') endTouchIn();
    if (touchIn) {
      const { link, owner } = touchIn;
      if (p.type === 'mouseReleased') endTouchIn();
      return await forward(link, owner, 'Input.emulateTouchFromMouseEvent', p);
    }
    const path = elementsAt(p.x, p.y);
    const found = path[path.length - 1] ?? null;
    if (p.type === 'mousePressed' || p.type === 'mouseWheel') {
      const link = linkOf(found);
      if (link && found) {
        if (p.type === 'mousePressed') touchIn = { link, owner: found, off: link.onClose(endTouchIn) };
        return await forward(link, found, 'Input.emulateTouchFromMouseEvent', p);
      }
    }
    // Hovering does not touch, and Chrome ignores a release without a touch to end.
    if ((p.type === 'mouseMoved' || p.type === 'mouseReleased') && !touchStart) return undefined;
    // Once touching, the touch stays with the touched element even off the page, so that
    // the release still ends it. Like Chrome, a touch starting off the page (or on nothing)
    // goes to the root element.
    const held = pressed && isElement(pressed) ? pressed : null;
    let target: Target = found ?? (p.type === 'mousePressed' ? null : held) ?? top.document.documentElement;
    if (p.type === 'mouseWheel') return wheel(target, p);
    const type = p.type === 'mousePressed' ? 'touchstart' : p.type === 'mouseReleased' ? 'touchend' : 'touchmove';
    if (type === 'touchstart') {
      touchStart = { x: p.x, y: p.y, moved: false, cancelled: false };
      touchOffPage = !found;
      setPressed(target);
      touchId++;
    } else if (touchStart && Math.hypot(p.x - touchStart.x, p.y - touchStart.y) > 10) {
      touchStart.moved = true;
    }
    const tapped = type === 'touchend' && touchStart && !touchStart.moved;
    const touched = (pressed && isElement(pressed) ? pressed : null) ?? target;
    // Like a real touch: the pointer event first, then the touch event.
    // As measured in Chrome: no detail, and a pressure of 1 while touching.
    const touchPointer = (init: MouseEventInit): PointerEventInit => ({
      ...init,
      pointerId: touchId,
      pointerType: 'touch',
      isPrimary: true,
    });
    const pointerInit: PointerEventInit = {
      ...touchPointer(mouseInit(p, type === 'touchend' ? 0 : BUTTONS.left, touched)),
      detail: 0,
      pressure: type === 'touchend' ? 0 : 1,
    };
    // A touch's pointer enters its element from the document down, and leaves it back out.
    const touchBoundary = (edge: 'enter' | 'leave') => {
      const chain = edge === 'enter' ? flatAncestry(touched).reverse() : flatAncestry(touched);
      for (const n of chain)
        n.dispatchEvent(
          pointerEvent(touched, `pointer${edge}`, {
            ...pointerInit,
            bubbles: false,
            cancelable: false,
            composed: false,
          })
        );
    };
    if (type === 'touchstart') {
      touched.dispatchEvent(pointerEvent(touched, 'pointerover', pointerInit));
      touchBoundary('enter');
    }
    const pointerType = type === 'touchstart' ? 'pointerdown' : type === 'touchend' ? 'pointerup' : 'pointermove';
    // Once scrolling has taken the touch over, the pointer is gone: only touch events follow.
    const cancelled = touchStart?.cancelled ?? false;
    let proceed = cancelled || touched.dispatchEvent(pointerEvent(touched, pointerType, pointerInit));
    // Like Chrome, the lifted pointer leaves before the touchend.
    if (type === 'touchend' && !cancelled) {
      touched.dispatchEvent(pointerEvent(touched, 'pointerout', pointerInit));
      touchBoundary('leave');
    }
    // Touch and TouchEvent cannot be constructed in every browser: missing in desktop Safari,
    // present but throwing "Illegal constructor" in iOS Safari and some WebViews. Only the
    // pointer events are sent there.
    const event = touchEvent(type, touched, p);
    if (event) proceed = touched.dispatchEvent(event) && proceed;
    if (type === 'touchmove' && proceed && touchStart?.moved) {
      // Like Chrome, the touchmove that starts the scroll is followed by the pointer's cancel.
      if (!touchStart.cancelled) {
        touchStart.cancelled = true;
        // As measured in Chrome: the cancelled pointer's events are at no point, with nothing held.
        Object.assign(pointerInit, { clientX: 0, clientY: 0, screenX: 0, screenY: 0, buttons: 0, pressure: 0 });
        touched.dispatchEvent(pointerEvent(touched, 'pointercancel', pointerInit));
        touched.dispatchEvent(pointerEvent(touched, 'pointerout', pointerInit));
        touchBoundary('leave');
      }
      // Dragging scrolls, unless the page cancelled the touch.
      scrollBy(target, touchStart.x - p.x, touchStart.y - p.y);
      touchStart.x = p.x;
      touchStart.y = p.y;
    }
    if (type === 'touchend') {
      const started = touchStart;
      touchStart = null;
      setPressed(null);
      // A tap is followed by the compatibility mouse events (without pointer events) and a
      // click, unless cancelled.
      if (tapped && proceed) {
        // A touch lifted out of the viewport taps in it, as Chrome's mostly does (measured: not
        // always taken for a tap; where exactly follows its gesture detection, the nearest point here).
        // The spot tapped: where the touch was lifted, as Chrome on macOS has it, or where it
        // started, as on Linux (measured on 159: a touch moved 5px, within the tap's slop).
        const from = started && platformOf(top.window) === 'linux' ? started : null;
        const spot = from ? { ...p, x: from.x, y: from.y } : p;
        const spotPath = from ? elementsAt(spot.x, spot.y) : path;
        const spotOn = from ? (spotPath[spotPath.length - 1] ?? null) : found;
        if (from) target = spotOn ?? top.document.documentElement;
        const view = top.window;
        const inView = !spotOn && !touchOffPage;
        const at = inView ? { ...spot, x: clamp(spot.x, view.innerWidth), y: clamp(spot.y, view.innerHeight) } : spot;
        const tapPath = inView ? elementsAt(at.x, at.y) : spotPath;
        if (inView) target = innermost(tapPath);
        const init = mouseInit({ ...at, button: 'left', clickCount: 1 }, 0, target);
        // Measured: a tap off the page leaves the page again once moved over its root element.
        hover(spotOn ? spotPath : touchOffPage ? [target] : tapPath, at, 0, false);
        target.dispatchEvent(mouseEvent(target, 'mousemove', { ...init, detail: 0 }));
        if (touchOffPage) {
          hover([], at, 0, false);
          return undefined;
        }
        if (target.dispatchEvent(mouseEvent(target, 'mousedown', { ...init, buttons: BUTTONS.left }))) {
          // A tap lifted over a cross-origin iframe presses its element here: as measured in Chrome,
          // that focuses it, with two focus events at it (one as the element, one as its frame).
          if (linkOf(target) && isFrameOwner(target) && isHtmlElement(target)) {
            target.focus();
            target.dispatchEvent(new (realmOf(target).FocusEvent)('focus', { view: realmOf(target) }));
          } else focus(target);
        }
        target.dispatchEvent(mouseEvent(target, 'mouseup', init));
        // A pointer event of the touch, as in Chrome.
        target.dispatchEvent(pointerEvent(target, 'click', touchPointer(init)));
      }
    }
    return undefined;
  }

  function touchEvent(type: 'touchstart' | 'touchmove' | 'touchend', touched: Element, p: MouseEventRequest) {
    const win = realmOf(touched);
    if (typeof win.Touch !== 'function' || typeof win.TouchEvent !== 'function') return null;
    const at = pointInFrame(touched.ownerDocument, p.x, p.y);
    try {
      const point = new win.Touch({
        identifier: 1,
        target: touched,
        clientX: at.x,
        clientY: at.y,
        pageX: at.x + win.scrollX,
        pageY: at.y + win.scrollY,
        screenX: p.x + top.window.screenX,
        screenY: p.y + top.window.screenY,
      });
      const touches = type === 'touchend' ? [] : [point];
      return new win.TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win,
        touches,
        targetTouches: touches,
        changedTouches: [point],
        ...modifierKeys(p.modifiers),
      });
    } catch {
      return null;
    }
  }

  function focus(target: Target) {
    // Up out of shadow trees to their hosts, as Chrome focuses a focusable host (measured).
    const focusable = flatAncestry(target).find(
      (n): n is HTMLElement =>
        isHtmlElement(n) &&
        n.matches(
          'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]'
        )
    );
    if (focusable) focusable.focus();
    else {
      const active = documentOf(target).activeElement;
      if (isHtmlElement(active)) active.blur();
    }
  }

  /**
   * The element keys and text go to: the focused element of the top document, or, when that is
   * an iframe, the one focused in its document, and so on; the body where nothing is focused.
   */
  function focused(): Element | null {
    for (let doc = top.document; ;) {
      const active = doc.activeElement ?? doc.body;
      const inner = active && frameDocumentOf(active);
      if (!inner) return active;
      doc = inner;
    }
  }

  /** The default action of an editing key, as the browser would carry it out on keydown. */
  function editingKey(target: Element, key: string) {
    if (!isEditable(target)) return;
    if (key === 'Backspace') target.ownerDocument.execCommand('delete');
    else if (key === 'Delete') target.ownerDocument.execCommand('forwardDelete');
  }

  function insertText(text: string) {
    const target = focused();
    if (!text || !target || !isEditable(target)) return;
    const doc = target.ownerDocument;
    // Enter's text: submits a field's form, breaks the line elsewhere.
    if (text === '\r') {
      if (isHtml(target, 'input')) target.form?.requestSubmit();
      else doc.execCommand('insertLineBreak');
      return;
    }
    doc.execCommand('insertText', false, text);
  }

  // The next client starts like a new Chrome session: nothing hovered, held or touched.
  session.onReset(() => {
    if (watcher) disconnect(watcher);
    watched = new Set();
    stopStale?.();
    releaseShadowRoots?.();
    releaseShadowRoots = stopStale = null;
    changes.watch([]);
    last = null;
    hovered = { pointer: [], mouse: [] };
    setPressed(null);
    touchStart = null;
    touchOffPage = false;
    emitTouch = false;
    endTouchIn();
  });

  session.register('Input', {
    dispatchMouseEvent: (p: Protocol.Input.DispatchMouseEventRequest) => (emitTouch ? touch(p) : mouse(p)),
    emulateTouchFromMouseEvent: (p: Protocol.Input.EmulateTouchFromMouseEventRequest) => touch(p),

    async dispatchKeyEvent(p: Protocol.Input.DispatchKeyEventRequest) {
      // Chrome's overlay has the keys first: the area screenshot's Escape during a drag.
      if (toolsTakeKey(p)) return;
      const target = focused();
      if (!target) return;
      // Like Chrome, keys go to the focused frame's process: to the iframe's agent when a
      // cross-origin iframe has the focus.
      const link = linkOf(target);
      if (link) {
        await askChild(link, 'Input.dispatchKeyEvent', p, FORWARD_TIMEOUT);
        return;
      }
      const win = realmOf(target);
      const init: KeyboardEventInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win,
        key: p.key ?? '',
        code: p.code ?? '',
        location: p.location ?? 0,
        repeat: p.autoRepeat ?? false,
        ...modifierKeys(p.modifiers),
      };
      switch (p.type) {
        case 'keyDown':
        case 'rawKeyDown':
          if (target.dispatchEvent(new win.KeyboardEvent('keydown', init))) {
            editingKey(target, p.key ?? '');
            // keyDown may carry the text of the key itself (rawKeyDown never does): it is
            // typed like a char event, keypress first.
            if (p.type === 'keyDown' && p.text) {
              const charCode = p.text.charCodeAt(0);
              const keypress = new win.KeyboardEvent('keypress', { ...init, charCode, keyCode: charCode });
              if (target.dispatchEvent(keypress)) insertText(p.text);
            }
          }
          break;
        case 'char':
          if (target.dispatchEvent(new win.KeyboardEvent('keypress', init))) insertText(p.text ?? '');
          break;
        case 'keyUp':
          target.dispatchEvent(new win.KeyboardEvent('keyup', init));
          break;
      }
    },

    async insertText(p: Protocol.Input.InsertTextRequest) {
      const link = linkOf(focused());
      if (link) await askChild(link, 'Input.insertText', p, FORWARD_TIMEOUT);
      else insertText(p.text);
    },
    setIgnoreInputEvents: () => {},
  });

  session.register('Emulation', {
    setEmitTouchEventsForMouse(p: Protocol.Emulation.SetEmitTouchEventsForMouseRequest) {
      emitTouch = p.enabled;
      endTouchIn();
    },
  });
}
