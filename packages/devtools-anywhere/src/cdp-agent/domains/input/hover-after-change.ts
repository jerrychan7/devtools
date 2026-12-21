import { listenNative, nextFrame, unlistenNative } from '../../core/natives';

/** Events at a document or a shadow root after which what is under the mouse may have changed. */
const CHANGES = [
  'load',
  'transitionrun',
  'transitionend',
  'transitioncancel',
  'animationstart',
  'animationend',
  'animationcancel',
];

/**
 * When the hover is taken again at the mouse's last point once the page changed under a still mouse,
 * as measured in Chrome 159: after a layout or a removal, at the start of the frame after the one
 * that laid the change out (before the page's animation frame callbacks of that frame, where it can:
 * see the limitations); after a scroll or a resize of the viewport, right away, as Chrome does it at
 * the start of the frame that sends the scroll event. While an animation runs (on the main thread
 * or not, which the page cannot tell), it is taken every frame.
 *
 * Layouts cannot be seen from the page: they are taken from what makes them, the mutations of the
 * roots `watch` is given and the animations script plays (which the caller reports with `changed`),
 * loads, fonts, transitions and animations.
 */
export function hoverAfterChange(rehover: () => void, top: Window) {
  /** A frame callback is coming. */
  let armed = false;
  /** The change was laid out: the hover is taken at the next frame. */
  let ready = false;
  /** A change not laid out yet. */
  let dirty = false;
  /** The hover was taken for a scroll in this frame already. */
  let scrolled = false;
  let roots: Node[] = [];

  /**
   * Whether a root watched runs an animation, which may move things under the mouse every frame (a
   * document's `getAnimations()` leaves out its shadow trees').
   */
  const animating = () => {
    try {
      return roots.some(root => {
        const tree = root as Document | ShadowRoot;
        return typeof tree.getAnimations === 'function' && tree.getAnimations().some(a => a.playState === 'running');
      });
    } catch {
      // A page that replaced getAnimations() with one that throws.
      return false;
    }
  };

  function tick() {
    armed = false;
    scrolled = false;
    try {
      if (ready) {
        ready = false;
        rehover();
      }
    } finally {
      // The frame now starting lays out what changed: the hover is taken at the next one.
      if (dirty || animating()) {
        dirty = false;
        ready = true;
        arm();
      }
    }
  }

  function arm() {
    if (armed) return;
    armed = true;
    nextFrame(tick);
  }

  /** Something changed that the next frame lays out. */
  function changed() {
    if (!roots.length || dirty) return;
    dirty = true;
    arm();
  }

  /** The viewport or a scroller moved: as in Chrome, the hover is taken now, once a frame. */
  function moved() {
    if (scrolled) return;
    scrolled = true;
    arm();
    rehover();
  }

  const fontsOf = (root: Node) => (root.nodeType === 9 ? (root as Document).fonts : undefined);

  function listen(on: boolean) {
    const add = on ? listenNative : unlistenNative;
    for (const root of roots) {
      for (const type of CHANGES) add(root, type, changed, true);
      add(root, 'scroll', moved, true);
      const fonts = fontsOf(root);
      if (fonts) add(fonts, 'loadingdone', changed);
    }
    if (roots.length) add(top, 'resize', moved);
  }

  return {
    changed,
    /** A change is already waiting for its frame. */
    pending: () => dirty,
    /**
     * A mouse command took the hover at its point: as measured, the changes before it no longer
     * have the hover taken again.
     */
    taken() {
      ready = false;
      dirty = false;
    },
    /** Watches these documents and shadow roots, and only them. */
    watch(next: Iterable<Node>) {
      listen(false);
      roots = [...next];
      listen(true);
    },
  };
}
