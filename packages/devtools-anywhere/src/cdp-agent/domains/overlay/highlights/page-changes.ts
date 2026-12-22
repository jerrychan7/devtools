/**
 * The page's changes that may change which elements a persistent overlay lists (a container's
 * querying descendants, a scroll container's snap areas): Chrome lists them from each frame's
 * layout, so they follow such a change on the next frame (measured in Chrome 159). The lists are
 * found again once {@link changes} has grown: the DOM changed (elements added or removed,
 * attributes set) in a tree watched, a sheet changed through the CSSOM (seen while the CSS domain
 * watches it), or a window was resized (media queries). What no event tells (a `:hover` rule
 * matching, an animation) is caught by the lists' periodic search. Watching stops a second or two
 * after the count was last read; the count then grows once, as what changes meanwhile goes unseen.
 */
import { closestOwn } from '../../../core/nodes/nodes';
import { realmOf } from '../../../core/realm';
import { disconnect, listenNative, newObserver, observe, takeRecords, unlistenNative } from '../../../core/natives';
import { cssomChanges } from '../../css/sheets/watch/cssom-watch';

/** How long after the last read the observer stays, in ms (to twice that): then it goes, not to cost the page. */
const IDLE = 1000;

let observed = 0;
let observer: MutationObserver | null = null;
let watched = new WeakSet<Node>();
/** The windows whose resizes are counted. */
const windows = new Set<Window>();
let readAt = 0;
/** Whether a change was counted since the count was last read: the records after it need no look. */
let counted = false;

/** Whether one of the nodes is the page's, not one of ours (the overlays' elements). */
function anyPages(nodes: NodeList): boolean {
  for (let i = 0; i < nodes.length; i++) if (!closestOwn(nodes[i] as Node)) return true;
  return false;
}

function take(records: MutationRecord[]) {
  if (counted) return;
  for (const r of records)
    if (r.type === 'childList' ? anyPages(r.addedNodes) || anyPages(r.removedNodes) : !closestOwn(r.target)) {
      observed++;
      counted = true;
      return;
    }
}

const resized = () => void observed++;

/** Stops watching, once no overlay read the count for {@link IDLE} ms. */
function stopWhenIdle() {
  if (!observer) return;
  if (performance.now() - readAt < IDLE) return void setTimeout(stopWhenIdle, IDLE);
  disconnect(observer);
  observer = null;
  watched = new WeakSet();
  for (const w of windows) unlistenNative(w, 'resize', resized);
  windows.clear();
  // What changes meanwhile goes unseen: the lists are found again when watching starts again.
  observed++;
}

/**
 * Watches a tree (a document or a shadow root) for changes of its elements, and its window for
 * resizes; not through its shadow roots' trees, which are watched apart.
 */
export function watchTree(root: Document | ShadowRoot): void {
  if (watched.has(root)) return;
  if (!observer) {
    observer = newObserver(take);
    readAt = performance.now();
    setTimeout(stopWhenIdle, IDLE);
  }
  watched.add(root);
  observe(observer, root, { subtree: true, childList: true, attributes: true });
  const w = realmOf(root);
  if (!windows.has(w)) {
    windows.add(w);
    listenNative(w, 'resize', resized);
  }
}

/** A count that grows with each change seen of the trees watched, of the sheets, of the windows' sizes. */
export function changes(): number {
  readAt = performance.now();
  // Those made in this task, not delivered yet.
  if (observer) take(takeRecords(observer));
  counted = false;
  return observed + cssomChanges();
}
