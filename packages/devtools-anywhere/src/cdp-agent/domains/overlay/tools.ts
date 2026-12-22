import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import type { ChildLink } from '../../core/frames/child-targets';
import { ownerContentToTop } from '../../core/frames/geometry';
import { FAN_OUT_TIMEOUT, mergedFrames, ownerOfId } from '../../core/frames/merged-frames';
import { isElement } from '../../core/realm';
import { CdpError } from '../../core/session';
import { nextFrame } from '../../core/natives';
import { resolveNode } from '../dom/dom';
import { RANK } from '../../core/top-layer';
import { OverlayDrawing, type DrawCall, type InspectorOverlayLoader } from './drawing';
import { containerQueryHighlight } from './highlights/container-query';
import { flexHighlight } from './highlights/flex';
import { gridHighlight } from './highlights/grid';
import { isolatedHighlight, resizeIsolated, type IsolatedHighlight, type ResizerType } from './highlights/isolated';
import { scrollSnapHighlight } from './highlights/scroll-snap';
import { checkOverlayList, deserialize, OVERLAY_CONFIGS, RECT, RGBA as RGBA_SHAPE, type Shape } from './params';
import { cutoutHighlight, hingeHighlight } from './highlights/device';
import { IsolationInput } from './tool-input/isolation-input';
import {
  KINDS,
  type Kind,
  mapHighlight,
  MERGED_HIGHLIGHTS,
  type MergedReply,
  type MergedRequest,
  type NodeConfig,
} from './merged';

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
  /** Bumped when a set* command fills in its data from its check: an answer asked before is stale. */
  filled?: number;
}

/** The link of merged frame `ns`, if linked. */
const linkOfNs = (ns: number) => [...mergedFrames.frames()].find(([n]) => n === ns)?.[1];

interface Tools {
  lists: Record<Kind, Entry[]>;
  hinge?: Protocol.Overlay.HingeConfig | undefined;
  cutout?: Protocol.Overlay.DisplayCutoutConfig | undefined;
}

/** An isolated element's data of a merged iframe's viewport, in the page's (`m`). */
function mapIsolated(data: IsolatedHighlight, m: DOMMatrixReadOnly): IsolatedHighlight {
  const corner = m.transformPoint({ x: data.currentX, y: data.currentY });
  return { ...mapHighlight(data, m), currentX: corner.x, currentY: corner.y };
}

/** Far enough to cover any viewport, in px. */
const FAR = 1e6;

/**
 * A CSS clip-path of all but the holes isolation's overlay clears (clearRect's rectangles), '' for
 * none: what is clipped by it is cleared where Chrome's overlay clears it.
 */
function holesClipPath(isolated: IsolatedHighlight[]): string {
  // One without a width or height clears nothing (clearRect of NaN).
  const rects = isolated.flatMap(({ currentX: x, currentY: y, currentWidth: w, currentHeight: h }) =>
    w === undefined || h === undefined ? [] : [`M${x} ${y}h${w}v${h}h${-w}Z`]
  );
  if (!rects.length) return '';
  return `path(evenodd,"M${-FAR} ${-FAR}H${FAR}V${FAR}H${-FAR}Z${rects.join('')}")`;
}

/** What Chrome's overlay sends when an isolated element's resizer is dragged (tool_persistent.ts). */
interface ResizeMessage {
  highlightType?: unknown;
  highlightIndex?: unknown;
  newWidth?: unknown;
  newHeight?: unknown;
  resizerType?: unknown;
}

/**
 * The persistent overlays (grid, flex, container query, scroll snap, isolation mode, hinge,
 * display cutout): drawn under highlightNode's, redrawn every frame while any is shown, since
 * Chrome's follow layout, scrolling and resizing alike, by Chrome's own drawing code (drawing.ts):
 * grid, flex, scroll snap, container query, then isolation mode, whose mask covers the others;
 * the hinge and the cutout in the highlight's overlay over the rest as in Chrome. Isolation's
 * resizers get the mouse through isolation-input.ts.
 * A merged sandboxed iframe's nodes' are drawn here too, as Chrome draws them on the page, by the
 * data its agent computes each frame (merged.ts).
 */
export function registerOverlayTools(
  ctx: Context,
  zIndex: number,
  load: InspectorOverlayLoader | undefined,
  /** Gets isolation's holes as a CSS clip-path that leaves them out ('' for none), when they change. */
  onHoles: (clipPath: string) => void = () => {}
) {
  let holes = '';
  const setHoles = (path: string) => {
    if (path !== holes) onHoles((holes = path));
  };
  const tools: Tools = { lists: { grid: [], flex: [], snap: [], container: [], isolated: [] } };
  const remotes = new Map<number, Remote>();
  /** The isolated elements drawn last, by their index in the command's list (highlightIndex). */
  let isolatedDrawn: Entry[] = [];
  /** Whether the drawing package, since it was installed, has drawn any, whose resizers it keeps. */
  let isolatedShown = false;
  const drawing = new OverlayDrawing(load, zIndex, 'overlay-drawing', RANK.drawing, 'persistent', resized);
  const isolation = new IsolationInput(() => drawing.overlayWindow, zIndex);
  // The hinge and the cutout, in the highlight's overlay as Chrome draws them, over the rest.
  const device = new OverlayDrawing(load, zIndex, 'overlay-device', RANK.device, 'highlight');
  /** Cancels the next frame's draw, when one is asked for. */
  let cancelFrame: (() => void) | null = null;
  const client = () => mergedFrames.forSession(ctx.session);

  const hasLists = () => KINDS.some(kind => tools.lists[kind].length > 0);
  /** Whether anything is drawn: shown overlays only, so that hidden ones take no frames. */
  const active = () => (hasLists() && shown.persistent) || ((!!tools.hinge || !!tools.cutout) && shown.device);
  /**
   * What Chrome's overlay shows of them now (overlay.ts): the persistent overlays with a tool that
   * draws them, the hinge and the cutout on the highlight's overlay page.
   */
  const shown = { persistent: true, device: true };

  /** An isolated element resized by the drawing package's resizers, as Blink does it. */
  function resized(message: unknown) {
    const m = message as ResizeMessage;
    if (m.highlightType !== 'isolatedElement' || typeof m.highlightIndex !== 'number') return;
    const entry = isolatedDrawn[m.highlightIndex];
    const types: unknown[] = ['width', 'height', 'bidirection'];
    if (!entry || !types.includes(m.resizerType)) return;
    const type = m.resizerType as ResizerType;
    const width = String(m.newWidth);
    const height = String(m.newHeight);
    if ('el' in entry) resizeIsolated(entry.el, type, width, height);
    else {
      const resize = { nodeId: entry.nodeId, type, width, height };
      client()
        .ask(entry.ns, MERGED_HIGHLIGHTS, { resize } satisfies MergedRequest)
        .catch(() => {});
    }
    schedule();
  }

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
      const filled = remote.filled;
      client()
        .ask(ns, MERGED_HIGHLIGHTS, { overlays } satisfies MergedRequest, FAN_OUT_TIMEOUT)
        .then(
          reply => {
            // A list set meanwhile has its data from its check already: this answer, for entries
            // gone, would leave it none till the next.
            if (!KINDS.every(kind => asked[kind].every(e => tools.lists[kind].includes(e)))) return;
            // Another kind's list set meanwhile, filled in from its check: this answer has none of it.
            if (remote.filled !== filled) return;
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

  /**
   * Each entry's data in the top viewport, null where there is none (yet), or where computing it
   * failed: that entry is left out of this frame, the others and the next frames still drawn.
   */
  function dataOf(kind: Kind, entries: Entry[], matrices: Map<number, DOMMatrixReadOnly | null>) {
    return entries.map((entry, i) => {
      try {
        return entryData(kind, entry, i, matrices);
      } catch {
        // Not reported: the page's console, which DevTools shows, would get it on every frame.
        return null;
      }
    });
  }

  /** An entry's data in the top viewport (its index `i` in its list), null where there is none (yet). */
  function entryData(kind: Kind, entry: Entry, i: number, matrices: Map<number, DOMMatrixReadOnly | null>) {
    if ('el' in entry) {
      if (!entry.el.isConnected) return null;
      return kind === 'isolated'
        ? isolatedHighlight(entry.el, entry.config as Protocol.Overlay.IsolationModeHighlightConfig, i)
        : overlayData(ctx, kind, entry.el, entry.config);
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
    return kind === 'isolated'
      ? { ...mapIsolated(data as IsolatedHighlight, m), highlightIndex: i }
      : mapHighlight(data, m);
  }

  function draw() {
    cancelFrame = null;
    syncRemotes();
    if (!active()) {
      isolation.show([]);
      setHoles('');
      isolatedDrawn = [];
      isolatedShown = false;
      drawing.draw([]);
      device.draw([]);
      return;
    }
    // The next frame first: whatever fails below, the overlays are still redrawn.
    schedule();
    const calls: DrawCall[] = [];
    const matrices = new Map<number, DOMMatrixReadOnly | null>();
    // Grid, flex, scroll snap, then containers, as in Chrome: scroll snap's clearing of the paddings and border boxes clears
    // what is under it. Then isolation, whose mask covers them all, but the hole it clears.
    const isolated: IsolatedHighlight[] = [];
    if (shown.persistent) {
      for (const kind of ['grid', 'flex', 'snap', 'container'] as const)
        for (const data of dataOf(kind, tools.lists[kind], matrices)) if (data) calls.push([DRAW[kind], data]);
      for (const data of dataOf('isolated', tools.lists.isolated, matrices))
        if (data) isolated.push(data as IsolatedHighlight);
    }
    for (const data of isolated) calls.push(['drawIsolatedElementHighlight', data]);
    // The package keeps each index's resizers till it is installed again: those of a list set
    // anew would take the mouse where the earlier list's were. Not for an element of the same list
    // that has no box for a while, whose resizers Chrome's overlay keeps too. A drag going on ends
    // with the package.
    if (tools.lists.isolated !== isolatedDrawn && isolatedShown) {
      drawing.restart();
      isolation.endDrag();
      isolatedShown = false;
    }
    if (isolated.length) isolatedShown = true;
    isolatedDrawn = tools.lists.isolated;
    drawing.draw(calls);
    isolation.show(isolated);
    setHoles(holesClipPath(isolated));
    const { hinge, cutout } = tools;
    const deviceCalls: DrawCall[] = [];
    if (hinge && shown.device) deviceCalls.push(['drawHighlight', hingeHighlight(hinge)]);
    if (cutout && shown.device) deviceCalls.push(['drawHighlight', cutoutHighlight(cutout)]);
    device.draw(deviceCalls);
  }

  function schedule() {
    // By the browser's own requestAnimationFrame: the page's wrappers (zone.js) do not see the loop.
    cancelFrame ??= nextFrame(draw);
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
      const apply = (replies: unknown[] = []) => {
        if (epoch !== at) return;
        const applied = entries.filter(e => !('ns' in e) || linkOfNs(e.ns) === links.get(e.ns));
        tools.lists[kind] = applied;
        for (const [i, [ns, link]] of [...links].entries()) {
          if (!link || linkOfNs(ns) !== link) continue;
          let remote = remotes.get(ns);
          if (remote?.link !== link) remotes.set(ns, (remote = { link, pending: false }));
          // Drawn from the check's answer, which has their data, till the next one is in: the
          // overlays shown are not left out for a frame.
          const data = (replies[i] as MergedReply | undefined)?.overlays?.[kind];
          if (!data) continue;
          const none = Object.fromEntries(KINDS.map(k => [k, []])) as unknown as Record<Kind, Entry[]>;
          remote.asked = { ...none, ...remote.asked, [kind]: applied.filter(e => 'ns' in e && e.ns === ns) };
          remote.reply = { ...remote.reply, [kind]: data };
          remote.filled = (remote.filled ?? 0) + 1;
        }
        schedule();
      };
      if (!merged.size) return apply();
      // An agent not answering in time fails the command, so that the next ones do not wait for good.
      const checks = [...merged].map(([ns, nodes]) =>
        client().ask(
          ns,
          MERGED_HIGHLIGHTS,
          { overlays: { [kind]: nodes }, strict: true } satisfies MergedRequest,
          FAN_OUT_TIMEOUT
        )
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
    cancelFrame?.();
    draw();
  }
  ctx.session.onReset(clear);

  /**
   * A set* command's list, checked first as Chrome deserializes it: a config kept unchecked would
   * throw on each redraw.
   */
  function configs(params: object, kind: Kind, list: string, config: string): NodeConfig[] {
    checkOverlayList(params, list, config, OVERLAY_CONFIGS[kind]);
    return (Reflect.get(params, list) as Record<string, unknown>[]).map(c => ({
      nodeId: c['nodeId'] as number,
      config: c[config] as object,
    }));
  }

  return {
    clear,
    /** Whether any persistent overlay's list has nodes (Chrome's persistent tool is not empty). */
    hasLists,
    /** Whether the hinge or the cutout is shown. */
    hasDevice: () => !!tools.hinge || !!tools.cutout,
    /** Shows or hides the persistent overlays and the device ones, as Chrome's overlay does now. */
    show(persistent: boolean, device: boolean) {
      if (shown.persistent === persistent && shown.device === device) return;
      shown.persistent = persistent;
      shown.device = device;
      schedule();
    },
    commands: {
      setShowGridOverlays: (p: Protocol.Overlay.SetShowGridOverlaysRequest) =>
        set('grid', configs(p, 'grid', 'gridNodeHighlightConfigs', 'gridHighlightConfig')),
      setShowFlexOverlays: (p: Protocol.Overlay.SetShowFlexOverlaysRequest) =>
        set('flex', configs(p, 'flex', 'flexNodeHighlightConfigs', 'flexContainerHighlightConfig')),
      setShowContainerQueryOverlays: (p: Protocol.Overlay.SetShowContainerQueryOverlaysRequest) =>
        set(
          'container',
          configs(p, 'container', 'containerQueryHighlightConfigs', 'containerQueryContainerHighlightConfig')
        ),
      setShowScrollSnapOverlays: (p: Protocol.Overlay.SetShowScrollSnapOverlaysRequest) =>
        set('snap', configs(p, 'snap', 'scrollSnapHighlightConfigs', 'scrollSnapContainerHighlightConfig')),
      setShowIsolatedElements: (p: Protocol.Overlay.SetShowIsolatedElementsRequest) =>
        set('isolated', configs(p, 'isolated', 'isolatedElementHighlightConfigs', 'isolationModeHighlightConfig')),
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
