// The overlays of a sandboxed iframe merged into the page's agent (core/frames/merged-frames.ts):
// Chrome draws its nodes' persistent overlays and highlights on the page, in the page's viewport,
// past the iframe's edges (measured in Chrome 159), and so does the page's agent here. The
// iframe's agent, which alone reaches its nodes, computes their data (highlights/) in its own
// viewport when the page's asks ({@link MERGED_HIGHLIGHTS}); the page's maps it into its own
// viewport ({@link mapHighlight}) and draws it with its own.
import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { childTargets } from '../../core/frames/child-targets';
import { isElement, isHtmlElement, isSvgElement } from '../../core/realm';
import { CdpError } from '../../core/session';
import { boxModel, resolveNode } from '../dom/dom';
import type { DrawCall } from './drawing';

/**
 * Asked by the page's agent of a merged iframe's, on the client's session with it: the data of the
 * persistent overlays of its nodes ({@link MergedRequest}), of a highlight's parts, or an isolated
 * element resized. Answered by a merged iframe's agent only.
 */
export const MERGED_HIGHLIGHTS = 'DevtoolsAnywhere.mergedHighlights';

/** The persistent overlays' kinds, in the order Chrome draws them (scroll snap before containers). */
export const KINDS = ['grid', 'flex', 'snap', 'container', 'isolated'] as const;
export type Kind = (typeof KINDS)[number];

/** A persistent overlay of a node: its id and its config, as the set* command gave them. */
export interface NodeConfig {
  nodeId: number;
  config: object;
}

/** What the page's agent asks of a merged iframe's ({@link MERGED_HIGHLIGHTS}). */
export interface MergedRequest {
  /** Each kind's nodes, the data of whose overlays is wanted. */
  overlays?: Partial<Record<Kind, NodeConfig[]>>;
  /** Whether an id of no node fails the request, as a set* command checks them; else it has no data. */
  strict?: boolean;
  /** A highlight's grid, flex and container parts (Overlay.highlightNode's), by the node's ids. */
  hover?: {
    nodeId?: number | undefined;
    backendNodeId?: number | undefined;
    objectId?: string | undefined;
    config: Protocol.Overlay.HighlightConfig;
  };
  /** An isolated element resized by its handles: its inline width or height, in px. */
  resize?: { nodeId: number; width?: number | undefined; height?: number | undefined };
}

/** An isolated element: its border box (a quad of the iframe's viewport) and size. */
export interface Isolated {
  border: number[];
  width: number;
  height: number;
}

/** The answer: each kind's data, one per node asked for (null for none), and the highlight's calls. */
export interface MergedReply {
  overlays?: Partial<Record<Kind, unknown[]>>;
  hover?: DrawCall[];
}

/** What computes the data, in the iframe's agent: one per node, or null where there is none to draw. */
export interface MergedComputer {
  overlay(kind: Kind, el: Element, config: object): unknown;
  hover(el: Element, config: Protocol.Overlay.HighlightConfig): DrawCall[];
}

/** An isolated element's data, as the page's agent draws its mask and handles. */
export function isolatedData(el: Element): Isolated {
  const { width, height } = el.getBoundingClientRect();
  return { border: boxModel(el).border, width, height };
}

/** Resizes an isolated element as its handles do: by its inline width and height. */
export function resizeIsolated(el: Element, width: number | undefined, height: number | undefined) {
  if (!isHtmlElement(el) && !isSvgElement(el)) return;
  if (width !== undefined) el.style.width = `${Math.max(width, 0)}px`;
  if (height !== undefined) el.style.height = `${Math.max(height, 0)}px`;
}

/** Registers {@link MERGED_HIGHLIGHTS} on a session of a merged iframe's agent. */
export function registerMergedHighlights(ctx: Context, compute: MergedComputer) {
  const [domain = '', method = ''] = MERGED_HIGHLIGHTS.split('.');
  const element = (
    ids: { nodeId?: number | undefined; backendNodeId?: number | undefined; objectId?: string | undefined },
    strict: boolean
  ) => {
    try {
      const { nodeId, backendNodeId, objectId } = ids;
      const node = resolveNode(ctx, {
        ...(nodeId !== undefined && { nodeId }),
        ...(backendNodeId !== undefined && { backendNodeId }),
        ...(objectId !== undefined && { objectId }),
      });
      return isElement(node) ? node : strict ? null : node.parentElement;
    } catch (error) {
      if (strict) throw error;
      return null;
    }
  };
  ctx.session.register(domain, {
    [method](params: MergedRequest): MergedReply {
      // Of no use to any other client: unknown, as Chrome's protocol has no such method.
      if (!childTargets.parentMerged) throw new CdpError(`'${MERGED_HIGHLIGHTS}' wasn't found`, -32601);
      const reply: MergedReply = {};
      const strict = params.strict === true;
      if (params.overlays) {
        const overlays: Partial<Record<Kind, unknown[]>> = {};
        // Every id resolved first, as a set* command does, so that one bad id fails it before anything.
        const resolved = KINDS.map(kind => {
          const list = params.overlays?.[kind] ?? [];
          return [kind, list.map(({ nodeId, config }) => [element({ nodeId }, strict), config] as const)] as const;
        });
        for (const [kind, list] of resolved) {
          if (!params.overlays[kind]) continue;
          overlays[kind] = list.map(([el, config]) =>
            el?.isConnected ? (kind === 'isolated' ? isolatedData(el) : compute.overlay(kind, el, config)) : null
          );
        }
        reply.overlays = overlays;
      }
      if (params.hover) {
        const el = element(params.hover, false);
        reply.hover = el ? compute.hover(el, params.hover.config) : [];
      }
      if (params.resize) {
        const el = element({ nodeId: params.resize.nodeId }, false);
        if (el) resizeIsolated(el, params.resize.width, params.resize.height);
      }
      return reply;
    },
  });
}

/**
 * Overlay data of a merged iframe's viewport mapped into the page's by `m`: its paths (`['M', x, y,
 * 'L', …]`) and points (`{x, y}`, with whatever else they hold), flex items' baselines scaled; other sizes,
 * angles and colors as they are.
 */
export function mapHighlight<T>(value: T, m: DOMMatrixReadOnly): T {
  return mapValue(value, m) as T;
}

function mapValue(value: unknown, m: DOMMatrixReadOnly): unknown {
  if (Array.isArray(value)) {
    if (typeof value[0] !== 'string') return value.map(v => mapValue(v, m));
    // A path: each command's numbers are x, y pairs.
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const x: unknown = value[i];
      const y: unknown = value[i + 1];
      if (typeof x === 'number' && typeof y === 'number') {
        const p = m.transformPoint({ x, y });
        out.push(p.x, p.y);
        i++;
      } else out.push(x);
    }
    return out;
  }
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) out[key] = mapValue(v, m);
  // A flex item's baseline is a length from its margin box's edge: scaled, not moved.
  if (typeof out['baseline'] === 'number') out['baseline'] = out['baseline'] * (Math.hypot(m.a, m.b) || 1);
  const { x, y } = out;
  if (typeof x === 'number' && typeof y === 'number') {
    const p = m.transformPoint({ x, y });
    out['x'] = p.x;
    out['y'] = p.y;
  }
  return out;
}
