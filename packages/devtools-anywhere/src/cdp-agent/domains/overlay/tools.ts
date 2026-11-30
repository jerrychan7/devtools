import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import type { ChildLink } from '../../core/frames/child-targets';
import { mapPoints, ownerContentToTop } from '../../core/frames/geometry';
import { mergedFrames, ownerOfId } from '../../core/frames/merged-frames';
import { isElement } from '../../core/realm';
import { CdpError } from '../../core/session';
import { resolveNode } from '../dom/dom';
import { LAYER_STYLE, OwnLayer, RANK } from '../../core/top-layer';
import { OverlayDrawing, type DrawCall, type InspectorOverlayLoader } from './drawing';
import { containerQueryHighlight } from './highlights/container-query';
import { flexHighlight } from './highlights/flex';
import { gridHighlight } from './highlights/grid';
import { scrollSnapHighlight } from './highlights/scroll-snap';
import { deserialize, RECT, RGBA as RGBA_SHAPE, type Shape } from './params';
import { cutoutHighlight, hingeHighlight } from './highlights/device';
import {
  isolatedData,
  KINDS,
  type Isolated,
  type Kind,
  mapHighlight,
  MERGED_HIGHLIGHTS,
  type MergedReply,
  type MergedRequest,
  type NodeConfig,
  resizeIsolated,
} from './merged';

type RGBA = Protocol.DOM.RGBA;
type Box = { left: number; top: number; right: number; bottom: number };

/** A color as CSS; none, the part is not drawn, as in Chrome, which paints only what is given a color. */
const css = (c: RGBA | undefined) => (c ? `rgba(${c.r},${c.g},${c.b},${c.a ?? 1})` : '');

/** Axis-aligned bounds of a CDP quad. */
function bounds(quad: number[]): Box {
  const xs = quad.filter((_, i) => i % 2 === 0);
  const ys = quad.filter((_, i) => i % 2 === 1);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
}

/**
 * What the tools draw, as SVG elements in viewport coordinates, built one by one rather than
 * parsed from markup, which pages requiring Trusted Types refuse: each shape says what it is
 * (`data-kind`), so that its geometry can be checked.
 */
class Shapes {
  readonly parts: [kind: string, x: number, y: number, width: number, height: number, fill: string][] = [];

  rect(kind: string, b: Box, fill: string) {
    if (fill)
      this.parts.push([kind, b.left, b.top, Math.max(b.right - b.left, 0), Math.max(b.bottom - b.top, 0), fill]);
  }

  /** The shapes, as elements in `svg`. */
  build(svg: SVGSVGElement) {
    for (const [kind, x, y, width, height, fill] of this.parts) {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const attributes = { 'data-kind': kind, x, y, width, height, fill };
      for (const [name, value] of Object.entries(attributes)) rect.setAttribute(name, String(value));
      svg.append(rect);
    }
  }
}

const HINGE: Shape = {
  rect: [RECT],
  contentColor: [RGBA_SHAPE, 'optional'],
  outlineColor: [RGBA_SHAPE, 'optional'],
};

/**
 * Checks a hinge's config as Chrome deserializes and checks it, and returns it with its rectangle
 * in whole pixels, as Chrome takes it. A config kept unchecked would throw on each redraw.
 */
function checkHinge(config: Protocol.Overlay.HingeConfig): Protocol.Overlay.HingeConfig {
  deserialize(config, HINGE, 'hingeConfig');
  const [x, y, width, height] = [config.rect.x, config.rect.y, config.rect.width, config.rect.height].map(Math.trunc);
  if ([x, y, width, height].some(n => n === undefined || n < 0)) throw new CdpError('Invalid hinge rectangle.', -32602);
  return {
    ...config,
    rect: { x: x ?? 0, y: y ?? 0, width: width ?? 0, height: height ?? 0 },
  };
}

const CUTOUT: Shape = {
  rect: [RECT],
  shape: ['string'],
  borderRadius: ['int32', 'optional'],
  upperRadius: ['int32', 'optional'],
  lowerRadius: ['int32', 'optional'],
  cx: ['int32', 'optional'],
  cy: ['int32', 'optional'],
  radius: ['int32', 'optional'],
  contentColor: [RGBA_SHAPE, 'optional'],
};

/** Checks a cutout's config as Chrome deserializes and checks it, in the same order. */
function checkCutout(config: Protocol.Overlay.DisplayCutoutConfig) {
  deserialize(config, CUTOUT, 'displayCutoutConfig');
  const shapes: string[] = ['pill', 'notch', 'circle', 'rectangle'];
  if (!shapes.includes(config.shape)) throw new CdpError('Unsupported display cutout shape.', -32602);
  const { rect } = config;
  const numbers = [rect.x, rect.y, rect.width, rect.height, config.borderRadius, config.upperRadius];
  numbers.push(config.lowerRadius, config.cx, config.cy, config.radius);
  if (numbers.some(n => n !== undefined && Math.trunc(n) < 0))
    throw new CdpError('Invalid display cutout geometry.', -32602);
  if (config.shape === 'pill' && config.borderRadius === undefined)
    throw new CdpError('Pill display cutout requires borderRadius.', -32602);
  if (config.shape === 'notch' && (config.upperRadius === undefined || config.lowerRadius === undefined))
    throw new CdpError('Notch display cutout requires upperRadius and lowerRadius.', -32602);
  if (config.shape === 'circle' && (config.cx === undefined || config.cy === undefined || config.radius === undefined))
    throw new CdpError('Circle display cutout requires cx, cy, and radius.', -32602);
}

const HANDLE = 16;

/** An isolation handle: where it is, the element's size, how to resize it, along which axes. */
interface Handle {
  box: Box;
  size: () => { width: number; height: number };
  resize: (width: number | undefined, height: number | undefined) => void;
  /** How many top viewport px one px of the element's document is: a move is divided by it. */
  scale: number;
  dx: boolean;
  dy: boolean;
  /** Its element, which gives the cursor. */
  div: HTMLElement;
}

/** An isolated element as drawn: its border box in the top viewport, its size, how to resize it. */
interface IsolatedBox {
  border: Box;
  size: Handle['size'];
  resize: Handle['resize'];
  scale: number;
  config: Protocol.Overlay.IsolationModeHighlightConfig;
}

/**
 * Isolation mode: the page masked around the element, with handles on its right, bottom and
 * corner that resize it by its inline `width` and `height`, as Chrome's do. The handles' elements
 * give the cursor; `handles` gets where they are, for {@link dragHandle}.
 */
function isolate(layer: HTMLElement, s: Shapes, iso: IsolatedBox, handles: Handle[]) {
  const { border: b, config } = iso;
  const mask = css(config.maskColor);
  s.rect('mask', { left: 0, top: 0, right: innerWidth, bottom: b.top }, mask);
  s.rect('mask', { left: 0, top: b.bottom, right: innerWidth, bottom: innerHeight }, mask);
  s.rect('mask', { left: 0, top: b.top, right: b.left, bottom: b.bottom }, mask);
  s.rect('mask', { left: b.right, top: b.top, right: innerWidth, bottom: b.bottom }, mask);
  const sides: [string, Box, boolean, boolean][] = [
    ['ew-resize', { left: b.right, top: b.top, right: b.right + HANDLE, bottom: b.bottom }, true, false],
    ['ns-resize', { left: b.left, top: b.bottom, right: b.right, bottom: b.bottom + HANDLE }, false, true],
    ['nwse-resize', { left: b.right, top: b.bottom, right: b.right + HANDLE, bottom: b.bottom + HANDLE }, true, true],
  ];
  for (const [cursor, box, dx, dy] of sides) {
    s.rect('resizer', box, css(config.resizerColor));
    const handle = document.createElement('div');
    handle.style.cssText = `position:absolute;left:${box.left}px;top:${box.top}px;width:${box.right - box.left}px;
      height:${box.bottom - box.top}px;pointer-events:auto;cursor:${cursor};touch-action:none`;
    layer.appendChild(handle);
    handles.push({ box, size: iso.size, resize: iso.resize, scale: iso.scale, dx, dy, div: handle });
  }
}

/**
 * Starts resizing by the handle under a pointerdown, if any (the last drawn, the corner, first).
 * Found by where it is rather than by the event's target: the handles do not get the page's
 * events while a modal dialog is open (everything but the dialog is inert then), and Chrome's
 * still resize.
 */
function dragHandle(event: PointerEvent, handles: Handle[], onDrag: () => void) {
  const { clientX: x, clientY: y } = event;
  let handle: Handle | undefined;
  for (const h of handles) if (x >= h.box.left && x < h.box.right && y >= h.box.top && y < h.box.bottom) handle = h;
  if (!handle) return;
  event.preventDefault();
  event.stopPropagation();
  // Pressed on the handle itself (in our shadow root: the event's target is its host), the moves are its until the release: over a merged iframe they
  // would go into the iframe otherwise (measured: none reach this window).
  if (event.composedPath()[0] === handle.div) handle.div.setPointerCapture(event.pointerId);
  const { width, height } = handle.size();
  const start = { x, y, width, height };
  const stop = new AbortController();
  const h = handle;
  addEventListener(
    'pointermove',
    move => {
      h.resize(
        h.dx ? start.width + (move.clientX - start.x) / h.scale : undefined,
        h.dy ? start.height + (move.clientY - start.y) / h.scale : undefined
      );
      onDrag();
    },
    { capture: true, signal: stop.signal }
  );
  for (const end of ['pointerup', 'pointercancel'])
    addEventListener(end, () => stop.abort(), { capture: true, signal: stop.signal });
}

/** The data of a persistent overlay of an element (but isolation's), as Blink gives Chrome's overlay. */
export function overlayData(ctx: Context, kind: Exclude<Kind, 'isolated'>, el: Element, config: object): unknown {
  switch (kind) {
    case 'grid':
      return gridHighlight(el, config as Protocol.Overlay.GridHighlightConfig, ctx.declaredValue);
    case 'flex':
      return flexHighlight(el, config as Protocol.Overlay.FlexContainerHighlightConfig);
    case 'snap':
      return scrollSnapHighlight(el, config as Protocol.Overlay.ScrollSnapContainerHighlightConfig);
    case 'container':
      return containerQueryHighlight(
        el,
        config as Protocol.Overlay.ContainerQueryContainerHighlightConfig,
        ctx.containerQueries
      );
  }
}

/** The drawing package's method for each kind. */
const DRAW: Record<Exclude<Kind, 'isolated'>, string> = {
  grid: 'drawGridHighlight',
  flex: 'drawFlexContainerHighlight',
  snap: 'drawScrollSnapHighlight',
  container: 'drawContainerQueryHighlight',
};

/** A node with a persistent overlay: the page's own element, or a node of a merged iframe (`ns`) by its id. */
type Entry = { el: Element; config: object } | { ns: number; nodeId: number; config: object };

/** A merged iframe's nodes' overlays: its link when set, and its agent's last answer, for the entries it was asked for. */
interface Remote {
  link: ChildLink;
  pending: boolean;
  asked?: Record<Kind, Entry[]>;
  reply?: Partial<Record<Kind, unknown[]>> | undefined;
}

/** How much `m` scales lengths (1 for none). */
const scaleOf = (m: DOMMatrixReadOnly | null | undefined) => (m ? Math.hypot(m.a, m.b) || 1 : 1);

/** The link of merged frame `ns`, if linked. */
const linkOfNs = (ns: number) => [...mergedFrames.frames()].find(([n]) => n === ns)?.[1];

interface Tools {
  lists: Record<Kind, Entry[]>;
  hinge?: Protocol.Overlay.HingeConfig | undefined;
  cutout?: Protocol.Overlay.DisplayCutoutConfig | undefined;
}

/**
 * The persistent overlays (grid, flex, container query, scroll snap, isolation mode, hinge,
 * display cutout): drawn under highlightNode's, redrawn every frame while any is shown, since
 * Chrome's follow layout, scrolling and resizing alike. Grid, flex, scroll snap and container query
 * overlays are drawn by Chrome's own drawing code (drawing.ts), and so are the hinge and the cutout, in
 * the highlight's overlay over the rest as in Chrome; isolation mode in a click-through SVG layer.
 * A merged sandboxed iframe's nodes' are drawn here too, as Chrome draws them on the page, by the
 * data its agent computes each frame (merged.ts).
 */
export function registerOverlayTools(ctx: Context, zIndex: number, load: InspectorOverlayLoader | undefined) {
  const tools: Tools = { lists: { grid: [], flex: [], snap: [], container: [], isolated: [] } };
  const remotes = new Map<number, Remote>();
  const own = new OwnLayer('overlay-tools', RANK.tools, LAYER_STYLE(zIndex));
  let layer: HTMLDivElement | null = null;
  /** The isolation handles drawn, and the listener starting a drag on them while there are any. */
  let handles: Handle[] = [];
  let onPointerDown: AbortController | null = null;
  const listenToHandles = (on: boolean) => {
    if (on && !onPointerDown) {
      onPointerDown = new AbortController();
      addEventListener('pointerdown', e => dragHandle(e, handles, schedule), {
        capture: true,
        signal: onPointerDown.signal,
      });
    } else if (!on) {
      onPointerDown?.abort();
      onPointerDown = null;
      handles = [];
    }
  };
  const drawing = new OverlayDrawing(load, zIndex, 'overlay-drawing', RANK.drawing);
  // The hinge and the cutout, in the highlight's overlay as Chrome draws them, over the rest.
  const device = new OverlayDrawing(load, zIndex, 'overlay-device', RANK.device, 'highlight');
  let frame = 0;
  let drawn = '';
  const client = () => mergedFrames.forSession(ctx.session);

  const active = () => KINDS.some(kind => tools.lists[kind].length > 0) || !!tools.hinge || !!tools.cutout;

  /**
   * Drops the entries of merged frames gone or reloaded (Chrome's go with their document), and asks
   * each one left for its nodes' data, once its last answer is in.
   */
  function syncRemotes() {
    for (const [ns, remote] of remotes) {
      if (linkOfNs(ns) === remote.link) continue;
      remotes.delete(ns);
      for (const kind of KINDS) tools.lists[kind] = tools.lists[kind].filter(e => !('ns' in e) || e.ns !== ns);
    }
    for (const [ns, remote] of remotes) {
      if (remote.pending) continue;
      const asked = Object.fromEntries(
        KINDS.map(kind => [kind, tools.lists[kind].filter(e => 'ns' in e && e.ns === ns)])
      ) as Record<Kind, Entry[]>;
      if (KINDS.every(kind => !asked[kind].length)) {
        remotes.delete(ns);
        continue;
      }
      const overlays = Object.fromEntries(
        KINDS.map(kind => [kind, asked[kind].map(e => ({ nodeId: 'ns' in e ? e.nodeId : 0, config: e.config }))])
      );
      remote.pending = true;
      client()
        .ask(ns, MERGED_HIGHLIGHTS, { overlays } satisfies MergedRequest)
        .then(
          reply => {
            remote.asked = asked;
            remote.reply = (reply as MergedReply | undefined)?.overlays;
          },
          () => {}
        )
        .finally(() => {
          remote.pending = false;
          if (remotes.get(ns) === remote) schedule();
        });
    }
  }

  /** Each entry's data in the top viewport, null where there is none (yet). */
  function dataOf(kind: Kind, entries: Entry[], matrices: Map<number, DOMMatrixReadOnly | null>) {
    return entries.map(entry => {
      if ('el' in entry) {
        if (!entry.el.isConnected) return null;
        return kind === 'isolated' ? isolatedData(entry.el) : overlayData(ctx, kind, entry.el, entry.config);
      }
      const remote = remotes.get(entry.ns);
      const index = remote?.asked?.[kind].indexOf(entry) ?? -1;
      const data = index < 0 ? null : remote?.reply?.[kind]?.[index];
      if (!remote || data === null || data === undefined) return null;
      let m = matrices.get(entry.ns);
      if (m === undefined) {
        m = remote.link.owner.isConnected ? ownerContentToTop(remote.link.owner) : null;
        matrices.set(entry.ns, m);
      }
      if (!m) return null;
      // An isolated element's border is a quad, a list of numbers rather than a path.
      return kind === 'isolated'
        ? { ...(data as Isolated), border: mapPoints(m, (data as Isolated).border) }
        : mapHighlight(data, m);
    });
  }

  function draw() {
    frame = 0;
    syncRemotes();
    if (!active()) {
      own.remove();
      listenToHandles(false);
      layer = null;
      drawn = '';
      drawing.draw([]);
      device.draw([]);
      return;
    }
    const calls: DrawCall[] = [];
    const matrices = new Map<number, DOMMatrixReadOnly | null>();
    // Grid, flex, scroll snap, then containers, as in Chrome: scroll snap's clearing of the paddings and border boxes clears
    // what is under it.
    for (const kind of ['grid', 'flex', 'snap', 'container'] as const)
      for (const data of dataOf(kind, tools.lists[kind], matrices)) if (data) calls.push([DRAW[kind], data]);
    drawing.draw(calls);
    const { hinge, cutout } = tools;
    const deviceCalls: DrawCall[] = [];
    if (hinge) deviceCalls.push(['drawHighlight', hingeHighlight(hinge)]);
    if (cutout) deviceCalls.push(['drawHighlight', cutoutHighlight(cutout)]);
    device.draw(deviceCalls);
    const isolated: IsolatedBox[] = [];
    const isoEntries = tools.lists.isolated;
    dataOf('isolated', isoEntries, matrices).forEach((data, i) => {
      const entry = isoEntries[i];
      if (!data || !entry) return;
      const { border, width, height } = data as Isolated;
      const config = entry.config as Protocol.Overlay.IsolationModeHighlightConfig;
      if ('el' in entry) {
        const { el } = entry;
        isolated.push({
          border: bounds(border),
          config,
          size: () => el.getBoundingClientRect(),
          scale: 1,
          resize: (w, h) => resizeIsolated(el, w, h),
        });
      } else
        isolated.push({
          border: bounds(border),
          config,
          size: () => ({ width, height }),
          scale: scaleOf(matrices.get(entry.ns)),
          resize: (w, h) => {
            const resize = { nodeId: entry.nodeId, width: w, height: h };
            client()
              .ask(entry.ns, MERGED_HIGHLIGHTS, { resize } satisfies MergedRequest)
              .catch(() => {});
          },
        });
    });
    listenToHandles(isolated.length > 0);
    // Our own layer for isolation mode alone.
    if (!isolated.length) {
      own.remove();
      layer = null;
      drawn = '';
      schedule();
      return;
    }
    if (!own.shown) drawn = '';
    layer = own.show();
    // Rebuilt only when something moved: the isolation handles are rebuilt with the rest.
    const key = JSON.stringify(isolated.map(i => [i.border, i.config]));
    if (key !== drawn) {
      drawn = key;
      layer.replaceChildren();
      const shapes = new Shapes();
      handles = [];
      for (const iso of isolated) isolate(layer, shapes, iso, handles);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      // Inline, so that the page's own rules for svg do not apply.
      svg.style.cssText = `position:absolute;left:0;top:0;width:100%;height:100%;display:block;overflow:visible;
        margin:0;padding:0;border:0;max-width:none;max-height:none;transform:none;opacity:1;visibility:visible`;
      shapes.build(svg);
      layer.prepend(svg);
    }
    schedule();
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  /** Bumped by clear(): a set* command still checking a merged frame's ids then changes nothing. */
  let epoch = 0;
  /** The set* commands still checking a merged frame's ids, after which the next ones are applied, in order. */
  let tail: Promise<unknown> = Promise.resolve();
  let waiting = 0;

  /**
   * Applies a set* command: its nodes resolved up front, so that one missing one changes nothing, as in
   * Chrome; a merged iframe's checked by its agent first (asynchronously, the next commands waiting).
   */
  function set(kind: Kind, list: NodeConfig[]): unknown {
    // Cleared (disable, reset) before its turn or its check's answer: it changes nothing, as in Chrome,
    // where it was applied and then cleared.
    const at = epoch;
    const run = (): unknown => {
      if (epoch !== at) return undefined;
      const entries: Entry[] = [];
      const merged = new Map<number, NodeConfig[]>();
      for (const { nodeId, config } of list) {
        const ns = ownerOfId(nodeId);
        // A merged sandboxed iframe's node: its agent's own document, checked and computed there.
        if (ns !== undefined && linkOfNs(ns)) {
          entries.push({ ns, nodeId, config });
          merged.set(ns, [...(merged.get(ns) ?? []), { nodeId, config }]);
          continue;
        }
        const node = resolveNode(ctx, { nodeId });
        // A text node or the like is no container: it is left out, as Chrome does.
        if (isElement(node)) entries.push({ el: node, config });
      }
      // The links its ids are of: one gone or reloaded by the time it applies, its ids are of a
      // document gone, which Chrome's overlays go with.
      const links = new Map([...merged.keys()].map(ns => [ns, linkOfNs(ns)]));
      const apply = () => {
        if (epoch !== at) return;
        tools.lists[kind] = entries.filter(e => !('ns' in e) || linkOfNs(e.ns) === links.get(e.ns));
        for (const [ns, link] of links)
          if (link && linkOfNs(ns) === link && remotes.get(ns)?.link !== link)
            remotes.set(ns, { link, pending: false });
        schedule();
      };
      if (!merged.size) return apply();
      const checks = [...merged].map(([ns, nodes]) =>
        client().ask(ns, MERGED_HIGHLIGHTS, { overlays: { [kind]: nodes }, strict: true } satisfies MergedRequest)
      );
      return Promise.all(checks).then(apply);
    };
    const result = waiting ? tail.then(run) : run();
    if (result instanceof Promise) {
      waiting++;
      tail = result
        .catch(() => {})
        .finally(() => {
          waiting--;
        });
      return result.then(() => undefined);
    }
    return undefined;
  }

  function clear() {
    epoch++;
    for (const kind of KINDS) tools.lists[kind] = [];
    remotes.clear();
    tools.hinge = tools.cutout = undefined;
    cancelAnimationFrame(frame);
    draw();
  }
  ctx.session.onReset(clear);

  const configs = <C extends { nodeId: number }>(list: C[], pick: (c: C) => object): NodeConfig[] =>
    list.map(c => ({ nodeId: c.nodeId, config: pick(c) }));

  return {
    clear,
    commands: {
      setShowGridOverlays: (p: Protocol.Overlay.SetShowGridOverlaysRequest) =>
        set(
          'grid',
          configs(p.gridNodeHighlightConfigs, c => c.gridHighlightConfig)
        ),
      setShowFlexOverlays: (p: Protocol.Overlay.SetShowFlexOverlaysRequest) =>
        set(
          'flex',
          configs(p.flexNodeHighlightConfigs, c => c.flexContainerHighlightConfig)
        ),
      setShowContainerQueryOverlays: (p: Protocol.Overlay.SetShowContainerQueryOverlaysRequest) =>
        set(
          'container',
          configs(p.containerQueryHighlightConfigs, c => c.containerQueryContainerHighlightConfig)
        ),
      setShowScrollSnapOverlays: (p: Protocol.Overlay.SetShowScrollSnapOverlaysRequest) =>
        set(
          'snap',
          configs(p.scrollSnapHighlightConfigs, c => c.scrollSnapContainerHighlightConfig)
        ),
      setShowIsolatedElements: (p: Protocol.Overlay.SetShowIsolatedElementsRequest) =>
        set(
          'isolated',
          configs(p.isolatedElementHighlightConfigs, c => c.isolationModeHighlightConfig)
        ),
      setShowHinge(p: Protocol.Overlay.SetShowHingeRequest) {
        tools.hinge = p.hingeConfig && checkHinge(p.hingeConfig);
        schedule();
      },
      setShowDisplayCutout(p: Protocol.Overlay.SetShowDisplayCutoutRequest) {
        if (p.displayCutoutConfig) checkCutout(p.displayCutoutConfig);
        tools.cutout = p.displayCutoutConfig;
        schedule();
      },
    },
  };
}
