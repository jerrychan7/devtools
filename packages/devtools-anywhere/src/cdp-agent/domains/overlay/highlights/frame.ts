// Overlay.highlightFrame's highlight, as Blink hands it to Chrome's overlay
// (InspectorOverlayAgent::highlightFrame, inspector_overlay_agent.cc): a node highlight (node.ts)
// of the frame's owner whose config sets only the content box's fill and outline and the element
// info; and the accessible names and roles that node highlights' labels show.
import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../../core/context';
import { nativesInUse } from '../../../core/natives';
import { documentOf } from '../../../core/realm';
import type { AccessibilityLoader } from '../../accessibility/accessibility';
import type { AccessibilityModule } from '../../accessibility/ax-node';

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

/** How long after a failed load of accessibility.js to try again, in ms. */
const RETRY_AFTER = 3000;

/** The accessible name and role of elements, as the Accessibility domain computes them. */
export interface AccessibilityOf {
  /** Once accessibility.js is loaded (on the first call); null without it, or when it fails to load. */
  (el: Element): Promise<FrameAccessibility | null>;
  /**
   * Now: null without accessibility.js or when it failed to load, undefined while it loads (which
   * this starts; `loaded` is called once it is in).
   */
  now(el: Element, loaded: () => void): FrameAccessibility | null | undefined;
}

/**
 * The accessible name and role of an element, which Chrome's label shows, as the Accessibility
 * domain computes them (accessibility.js, loaded on the first element asked for).
 */
export function frameAccessibility(ctx: Context, load: AccessibilityLoader | undefined): AccessibilityOf {
  let module: Promise<AccessibilityModule> | null = null;
  let loaded: AccessibilityModule | null = null;
  /** When loading last failed: tried again a while after, not on every draw. */
  let failed = -Infinity;
  const compute = (m: AccessibilityModule, el: Element): FrameAccessibility => {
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
  };
  const loading = () =>
    (module ??= load
      ? load().then(
          m => {
            m.useNatives(nativesInUse());
            loaded = m;
            return m;
          },
          error => {
            // Not to be had: the next highlight tries again.
            module = null;
            failed = performance.now();
            throw error;
          }
        )
      : Promise.reject(new Error('no accessibility.js')));
  const of = async (el: Element): Promise<FrameAccessibility | null> => {
    if (!load) return null;
    try {
      return compute(await loading(), el);
    } catch {
      return null;
    }
  };
  of.now = (el: Element, onLoaded: () => void): FrameAccessibility | null | undefined => {
    if (!load) return null;
    try {
      if (loaded) return compute(loaded, el);
    } catch {
      return null;
    }
    // One that failed is tried again a few seconds after, the highlights drawn meanwhile without it.
    if (performance.now() - failed < RETRY_AFTER) return null;
    loading().then(onLoaded, () => {});
    return undefined;
  };
  return of;
}

/** The highlight config of a frame's highlight (highlightFrame): the content box and the label. */
export function frameConfig(frame: FrameHighlight) {
  return { showInfo: true, contentColor: frame.contentColor, contentOutlineColor: frame.contentOutlineColor };
}
