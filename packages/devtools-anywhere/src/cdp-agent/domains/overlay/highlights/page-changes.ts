/**
 * The page's changes that may change which elements a persistent overlay lists (a container's
 * querying descendants, a scroll container's snap areas): Chrome lists them from each frame's
 * layout, so they follow such a change on the next frame (measured in Chrome 159). The lists are
 * found again once {@link changes} has grown: the DOM changed (elements added or removed,
 * attributes set) in a tree watched, a sheet changed through the CSSOM (seen while the CSS domain
 * watches it), or the window was resized (media queries). What no event tells (a `:hover` rule
 * matching, an animation) is caught by the lists' periodic search.
 */
import { closestOwn } from '../../../core/nodes/nodes';
import { disconnect, listenNative, newObserver, observe, takeRecords, unlistenNative } from '../../../core/natives';
import { cssomChanges } from '../../css/sheets/watch/cssom-watch';

/** How long after the last read the observer stays, in ms: then it goes, not to cost the page. */
const IDLE = 1000;

let observed = 0;
let observer: MutationObserver | null = null;
let watched = new WeakSet<Node>();
let readAt = 0;

/** Whether a record is a change of the page's, not of our own nodes (the overlay's canvas). */
const pages = (r: MutationRecord) =>
  r.type === 'childList' ? [...r.addedNodes, ...r.removedNodes].some(n => !closestOwn(n)) : !closestOwn(r.target);

function take(records: MutationRecord[]) {
  if (records.some(pages)) observed++;
}

const resized = () => observed++;

/** Stops watching, once no overlay read the count for {@link IDLE} ms. */
function stopWhenIdle() {
  if (!observer) return;
  if (performance.now() - readAt < IDLE) return void setTimeout(stopWhenIdle, IDLE);
  disconnect(observer);
  observer = null;
  watched = new WeakSet();
  unlistenNative(globalThis, 'resize', resized);
  // What changes meanwhile goes unseen: the lists are found again when watching starts again.
  observed++;
}

/**
 * Watches a tree (a document or a shadow root) for changes of its elements, through its shadow
 * roots' own trees not: those are watched apart.
 */
export function watchTree(root: Document | ShadowRoot): void {
  if (watched.has(root)) return;
  if (!observer) {
    observer = newObserver(take);
    listenNative(globalThis, 'resize', resized);
    readAt = performance.now();
    setTimeout(stopWhenIdle, IDLE);
  }
  watched.add(root);
  observe(observer, root, { subtree: true, childList: true, attributes: true });
}

/** A count that grows with each change seen of the trees watched, of the sheets, of the window size. */
export function changes(): number {
  readAt = performance.now();
  // Those made in this task, not delivered yet.
  if (observer) take(takeRecords(observer));
  return observed + cssomChanges();
}
