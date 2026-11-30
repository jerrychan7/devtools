// The flex parts of a highlight (Overlay.highlightNode, inspect mode): a flex container's lines,
// items and spaces, a flex item's base size and flexibility, which Chrome's highlight overlay
// (inspector_overlay's drawHighlight) draws over the highlight's boxes.
import type { Protocol } from 'devtools-protocol';
import { boxModel } from '../../dom/dom';
import type { DrawCall } from '../drawing';
import { flexHighlight, flexItemHighlight } from './flex';

/** A quad as Blink's path. */
const path = (q: number[]) => ['M', q[0], q[1], 'L', q[2], q[3], 'L', q[4], q[5], 'L', q[6], q[7], 'Z'];

/**
 * The drawHighlight call for the flex parts of an element's highlight, or null for none: those its
 * config asks for, of a flex container (flexContainerHighlightConfig) and of a flex item
 * (flexItemHighlightConfig).
 */
export function flexHighlightCall(el: Element, config: Protocol.Overlay.HighlightConfig): DrawCall | null {
  const container = config.flexContainerHighlightConfig;
  const item = config.flexItemHighlightConfig;
  const flexInfo = container ? flexHighlight(el, container) : null;
  const flexItemInfo = item ? flexItemHighlight(el, item) : null;
  if (!flexInfo && !flexItemInfo) return null;
  // The boxes themselves are the highlight's layer's: here only their outlines, which a flex item's
  // base size starts from, with nothing to fill.
  const model = boxModel(el);
  const paths = [
    { path: path(model.content), fillColor: 'transparent', name: 'content' },
    { path: path(model.border), fillColor: 'transparent', name: 'border' },
  ];
  return [
    'drawHighlight',
    {
      paths,
      showRulers: false,
      showExtensionLines: false,
      ...(flexInfo && { flexInfo: [flexInfo] }),
      ...(flexItemInfo && { flexItemInfo: [flexItemInfo] }),
    },
  ];
}
