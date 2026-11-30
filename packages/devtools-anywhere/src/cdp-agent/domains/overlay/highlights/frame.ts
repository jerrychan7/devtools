// Overlay.highlightFrame's highlight, as Blink hands it to Chrome's overlay
// (InspectorOverlayAgent::highlightFrame, inspector_overlay_agent.cc): a node highlight of the
// frame's owner whose config sets only the content box's fill and outline and the element info,
// which Chrome's drawHighlight draws (the outline 2px wide, astride the edge; the label with the
// bounding client rect's size and the accessibility section).
import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../../core/context';
import { nativesInUse } from '../../../core/natives';
import { documentOf } from '../../../core/realm';
import type { AccessibilityLoader } from '../../accessibility/accessibility';
import type { AccessibilityModule } from '../../accessibility/ax-node';
import { boxModel } from '../../dom/dom';
import type { DrawCall } from '../drawing';

type RGBA = Protocol.DOM.RGBA;

/** The owner's accessible name and role, as the Accessibility domain computes them. */
export interface FrameAccessibility {
  name: string;
  role: string;
}

/** What a frame's highlight draws. */
export interface FrameHighlight {
  contentColor: RGBA | undefined;
  contentOutlineColor: RGBA | undefined;
  /** The accessibility section's values; none without accessibility.js, which leaves it out. */
  accessibility: FrameAccessibility | null;
}

/**
 * The accessible name and role of a frame's owner, which Chrome's label shows, as the
 * Accessibility domain computes them (accessibility.js, loaded on the first frame highlighted);
 * null without it, or when it fails to load.
 */
export function frameAccessibility(ctx: Context, load: AccessibilityLoader | undefined) {
  let module: Promise<AccessibilityModule> | null = null;
  return async (el: Element): Promise<FrameAccessibility | null> => {
    if (!load) return null;
    try {
      const m = await (module ??= load().then(loaded => {
        loaded.useNatives(nativesInUse());
        return loaded;
      }));
      const doc = documentOf(el);
      const tree = m.createAXTree(
        doc,
        node => ctx.nodes.backendIdOf(node),
        ctx.frames.ofNode(doc).id,
        () => 0,
        (host, type) => ctx.nodes.backendIdOf(ctx.nodes.pseudoOf(host, type))
      );
      const node = tree.node(el, true);
      const text = (value: unknown) => (typeof value === 'string' ? value : '');
      const role = text(node.role?.value);
      // Chrome's label gives ARIA roles only: an internal one (Iframe, capitalized: ax-role.ts's
      // isInternalRole) shows as none.
      return { name: text(node.name?.value), role: /^[A-Z]/.test(role) ? '' : role };
    } catch {
      // Not to be had: the next highlight tries again.
      module = null;
      return null;
    }
  };
}

/** A color as Blink serializes it for the overlay. */
const css = (c: RGBA | undefined) => (c ? `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a ?? 1})` : 'rgba(0, 0, 0, 0)');
const transparent = (c: RGBA | undefined) => !c || (c.a ?? 1) === 0;

/** A quad as Blink's path. */
const path = (q: number[]) => ['M', q[0], q[1], 'L', q[2], q[3], 'L', q[4], q[5], 'L', q[6], q[7], 'Z'];

/**
 * Whether Blink deems an element keyboard focusable (Element::IsKeyboardFocusable), as the page
 * can tell: in the sequential focus order, and not disabled or inert.
 */
function keyboardFocusable(el: Element): boolean {
  const tabIndex = Reflect.get(el, 'tabIndex');
  if (typeof tabIndex !== 'number' || tabIndex < 0) return false;
  if (el.matches(':disabled') || el.closest('[inert]')) return false;
  return true;
}

/** The drawHighlight call of a frame's highlight of `el`, its owner. */
export function frameHighlightCall(el: Element, frame: FrameHighlight): DrawCall {
  const model = boxModel(el);
  const rect = el.getBoundingClientRect();
  const outline = transparent(frame.contentOutlineColor) ? {} : { outlineColor: css(frame.contentOutlineColor) };
  const classes = [...new Set(Array.from(el.classList))];
  const elementInfo = {
    tagName: el.localName,
    idValue: el.id,
    ...(classes.length ? { className: classes.map(c => `.${c}`).join('') } : {}),
    // The bounding client rect's, transforms and fractions included, as Blink's String::Number
    // writes a float (six significant digits at most).
    nodeWidth: String(Number(rect.width.toPrecision(6))),
    nodeHeight: String(Number(rect.height.toPrecision(6))),
    isLocked: false,
    isLockedAncestor: false,
    isKeyboardFocusable: keyboardFocusable(el),
    accessibleName: frame.accessibility?.name ?? '',
    accessibleRole: frame.accessibility?.role ?? '',
    showAccessibilityInfo: frame.accessibility !== null,
  };
  return [
    'drawHighlight',
    {
      paths: [
        { path: path(model.content), fillColor: css(frame.contentColor), ...outline, name: 'content' },
        { path: path(model.padding), fillColor: 'rgba(0, 0, 0, 0)', name: 'padding' },
        { path: path(model.border), fillColor: 'rgba(0, 0, 0, 0)', name: 'border' },
        { path: path(model.margin), fillColor: 'rgba(0, 0, 0, 0)', name: 'margin' },
      ],
      showRulers: false,
      showExtensionLines: false,
      showAccessibilityInfo: frame.accessibility !== null,
      colorFormat: 'hex',
      elementInfo,
    },
  ];
}
