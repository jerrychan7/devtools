// The overlays of a sandboxed iframe merged into the page's agent (core/frames/merged-frames.ts):
// Chrome draws its nodes' persistent overlays and highlights on the page, in the page's viewport,
// past the iframe's edges (measured in Chrome 159), and so does the page's agent here. The
// iframe's agent, which alone reaches its nodes, computes their data (highlights/) in its own
// viewport when the page's asks ({@link MERGED_HIGHLIGHTS}); the page's maps it into its own
// viewport ({@link mapHighlight}) and draws it with its own.
import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { childTargets } from '../../core/frames/child-targets';
import { isElement, isText } from '../../core/realm';
import { CdpError } from '../../core/session';
import { resolveNode } from '../dom/dom';
import type { DrawCall } from './drawing';
import { isolatedHighlight, resizeIsolated, type ResizerType } from './highlights/isolated';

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
    /** highlightNode's selector, whose matches in the iframe's document are highlighted too. */
    selector?: string;
  };
  /** An isolated element resized by its resizer of `type`, as Chrome's overlay sends it. */
  resize?: { nodeId: number; type: ResizerType; width: string; height: string };
}

/** The answer: each kind's data, one per node asked for (null for none), and the highlight's calls. */
export interface MergedReply {
  overlays?: Partial<Record<Kind, unknown[]>>;
  hover?: DrawCall[];
}

/** What computes the data, in the iframe's agent: one per node, or null where there is none to draw. */
export interface MergedComputer {
  overlay(kind: Kind, el: Element, config: object): unknown;
  hover(node: Element | Text, config: Protocol.Overlay.HighlightConfig, selector?: string): Promise<DrawCall[]>;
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
    async [method](params: MergedRequest): Promise<MergedReply> {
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
            el?.isConnected
              ? kind === 'isolated'
                ? isolatedHighlight(el, config as Protocol.Overlay.IsolationModeHighlightConfig, 0)
                : compute.overlay(kind, el, config)
              : null
          );
        }
        reply.overlays = overlays;
      }
      if (params.hover) {
        // A highlight's node may be a text node; it draws nothing for any other that is no element.
        const { nodeId, backendNodeId, objectId } = params.hover;
        let node: Node | null = null;
        try {
          node = resolveNode(ctx, {
            ...(nodeId !== undefined && { nodeId }),
            ...(backendNodeId !== undefined && { backendNodeId }),
            ...(objectId !== undefined && { objectId }),
          });
        } catch {}
        reply.hover =
          isElement(node) || isText(node) ? await compute.hover(node, params.hover.config, params.hover.selector) : [];
      }
      if (params.resize) {
        const el = element({ nodeId: params.resize.nodeId }, false);
        const { type, width, height } = params.resize;
        if (el) resizeIsolated(el, type, width, height);
      }
      return reply;
    },
  });
}

/**
 * Overlay data of a merged iframe's viewport mapped into the page's by `m`: its paths (`['M', x, y,
 * 'L', …]`) and points (`{x, y}`, with whatever else they hold), flex items' baselines and base sizes scaled; other sizes,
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
  // A flex item's baseline, a length from its margin box's edge, and its base size: scaled, not
  // moved, as Chrome 159 scales them in a zoomed iframe. The container's gaps stay its computed
  // ones there, unscaled.
  for (const key of ['baseline', 'baseSize']) {
    const length = out[key];
    if (typeof length === 'number') out[key] = length * (Math.hypot(m.a, m.b) || 1);
  }
  const { x, y } = out;
  if (typeof x === 'number' && typeof y === 'number') {
    const p = m.transformPoint({ x, y });
    out['x'] = p.x;
    out['y'] = p.y;
  }
  return out;
}
