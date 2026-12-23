import { disconnect, nativeCall, newObserver, observe, takeRecords } from '../../../core/natives';
import { hideAdopted } from '../../../core/nodes/adopted';
import { closestOwn } from '../../../core/nodes/nodes';
import { documentOf, isElement, realmOf } from '../../../core/realm';
import { afterFrames } from '../../../core/turn';
import { ownCall } from '../../css/sheets/watch/cssom-watch';
import { followTrees, pageTrees, type Tree } from './trees';

/**
 * Style sheets and element scans of devtools-anywhere itself, by name, in every tree of the page
 * (the frames' documents and their shadow roots), following the trees as they come and go while
 * one is active. The sheets are adopted hidden from the page (`hideAdopted`): the page does not see
 * them in `adoptedStyleSheets`, and the CSS domain does not list them. The scans never visit
 * devtools-anywhere's own elements. The queries and the observer are the browser's own (core/natives.ts), not
 * what the page may have put over them; a sheet is made by the constructor its document's window has.
 *
 * Answers. A visit may write a mark on the element. The page's mutation observers get no record of it (dropMarks,
 * core/nodes/own-mutations.ts, through the probe's hook of `MutationObserver`), so the page has nothing to answer.
 *
 * Some observers still see the marks: one made before the probe ran, or by a constructor the probe has not hooked (an
 * iframe's before its load event, or one taken from an iframe just made). A page that answers a mark there by adding
 * elements would have them marked at once, which it answers again, and no task ever ends. So the rounds of such an
 * exchange are counted, per document: a round is an addition that comes after a mark, before two frames have passed
 * with no mark. After MAX_ROUNDS of them, or MAX_MARKS marks in them (each mark may be answered by several elements),
 * the next addition is held, for one frame, then two, and so on doubling up to MAX_WAIT.
 *
 * A page that adds elements on its own makes such rounds too, one a frame or one a microtask, and time does not tell
 * the two apart. Holding does: nothing is marked meanwhile, so a page that answers marks adds nothing, while one that
 * adds on its own goes on. An addition that comes after a frame of the hold therefore ends it: all that is held is
 * visited at once and the count starts again. So a page that adds elements in every frame has one wait two frames at
 * most, now and then; to wait for longer, a page must have added right after each of a run of marks, and nothing while
 * they were held.
 *
 * A page that answers each mark with several elements doubles them each round. From the third hold in a row on, what is
 * held is therefore visited in parts, MAX_MARKS marks at a time with a hold between, until a part goes unanswered. So
 * the marks between two holds are bounded, and a hold ends in a frame, never in the task it began in: the page's task
 * always ends, and it goes on running. The count is per document, so that a frame answering the marks does not hold
 * the scan of another.
 */

/** A sheet injected by name: its text, and per tree the function that takes it out again. */
interface Injection {
  css: string;
  /** One constructed sheet per document: a sheet can only be adopted by the documents it was made in. */
  sheets: WeakMap<Document, CSSStyleSheet>;
  into: Map<Tree, () => void>;
}

/** What a scan does with an element: it returns true where it wrote to the page (see the note on answers). */
export type Visit = (el: Element) => boolean | void;

/** A scan by name: its visit, and the elements it has visited (each is visited once by a scan). */
interface Scan {
  visit: Visit;
  seen: WeakSet<Element>;
}

const injections = new Map<string, Injection>();
const scans = new Map<string, Scan>();
/** Observes the trees the scans look at, while there are scans. */
let observer: MutationObserver | null = null;
const observed = new Set<Tree>();
let stopFollowing: (() => void) | null = null;
/** What the scans are given to visit: an element added, or a tree new to them; each with what is below it. */
type Added = Element | Tree;

/** The exchange of marks and additions in a document (see the note on answers). */
interface Pace {
  /** A scan has marked something since the last addition: the next one may answer it. */
  marked: boolean;
  /** The additions that came after a mark, and the marks written since the first of them. */
  rounds: number;
  marks: number;
  /** The frames since the last mark, while nothing is held. */
  quiet: number;
  /** The frames of the last hold; 0 before the first. */
  wait: number;
  /** What is held (weakly: the page may have dropped it by the time it is visited), and for how many frames so far. */
  held: WeakRef<Added>[] | null;
  frames: number;
  /** What is held is the rest of a part visited, and the page has added nothing since: its marks went unanswered. */
  unanswered: boolean;
}

/** The rounds, and the marks in them, after which an addition is held. */
const MAX_ROUNDS = 64;
const MAX_MARKS = 1024;
/** The frames of a hold from which on what is held is visited in parts. */
const IN_PARTS = 4;
/** The frames without a mark that end the rounds. */
const QUIET = 2;
/** The most frames an addition is held for. */
const MAX_WAIT = 64;

/** The pace of each document marked in the last frames; a new map once the last scan stops, which drops what is held. */
let paces = new WeakMap<Document, Pace>();

/** Notes a mark written in `doc`, and counts the frames from its first one. */
function noteMark(doc: Document): void {
  let pace = paces.get(doc);
  if (!pace) {
    pace = { marked: true, rounds: 0, marks: 0, quiet: 0, wait: 0, held: null, frames: 0, unanswered: false };
    paces.set(doc, pace);
    countFrames(doc, pace);
  }
  pace.marked = true;
  pace.marks++;
  pace.quiet = 0;
}

/** Counts the frames of `pace`: ends the hold that has waited its frames, and the rounds that have gone quiet. */
function countFrames(doc: Document, pace: Pace): void {
  afterFrames(1, () => {
    // The scans stopped since (and may run again): the ones that run now have visited what was held, or will.
    if (paces.get(doc) !== pace) return;
    if (!pace.held && ++pace.quiet >= QUIET) return void paces.delete(doc);
    countFrames(doc, pace);
    if (pace.held && ++pace.frames >= pace.wait) visitHeld(pace);
  });
}

/** Visits what `pace` holds: all of it, or a part of it with what is left held on (see the note on answers). */
function visitHeld(pace: Pace, inParts = pace.wait >= IN_PARTS && !pace.unanswered): void {
  const held = pace.held ?? [];
  pace.held = null;
  pace.quiet = pace.marks = 0;
  let i = 0;
  while (i < held.length && !(inParts && pace.marks > MAX_MARKS)) {
    const root = held[i++]?.deref();
    if (root) visitAdded([root]);
  }
  pace.unanswered = i < held.length;
  // An answer to this part may take until the next frame: only an addition after that is the page's own.
  if (pace.unanswered) hold(pace, held.slice(i), -1);
}

/** Holds `held` for twice the frames of the last hold; `frames` is where their count starts. */
function hold(pace: Pace, held: WeakRef<Added>[], frames = 0): void {
  pace.wait = Math.min(MAX_WAIT, pace.wait * 2 || 1);
  pace.frames = frames;
  pace.held = held;
}

/** Visits what `doc` got, at once, or later where it may be answering the marks (see the note on answers). */
function take(doc: Document, added: Added[]): void {
  const pace = paces.get(doc);
  if (!pace) return visitAdded(added);
  if (pace.held) {
    for (const root of added) pace.held.push(new WeakRef(root));
    pace.unanswered = false;
    if (pace.frames <= 0) return;
    // Nothing was marked for a frame, and the page still adds: on its own.
    pace.rounds = pace.wait = 0;
    pace.marked = false;
    return visitHeld(pace, false);
  }
  if (pace.marked) {
    pace.marked = false;
    if (!pace.rounds++) pace.marks = 0;
    if (pace.rounds > MAX_ROUNDS || pace.marks > MAX_MARKS)
      return hold(
        pace,
        added.map(root => new WeakRef(root))
      );
  }
  visitAdded(added);
}

/**
 * Puts a style sheet with `css` in every tree of the page under `name`, replacing the one it had
 * (`null` removes it). It applies to the page's elements in each tree, after the page's sheets.
 */
export function injectOwnStyle(name: string, css: string | null): void {
  const old = injections.get(name);
  if (old) for (const restore of old.into.values()) restore();
  injections.delete(name);
  if (css !== null) injections.set(name, { css, sheets: new WeakMap(), into: new Map() });
  update();
}

/**
 * Calls `visit` once for each element of the page, in every tree: those there now, and those added
 * later (through a mutation observer). `null` stops it. Setting a `visit` (replacing the one before)
 * visits the elements there now again, each once for that visit. devtools-anywhere's own elements are
 * never visited. A visit that writes to the page returns true: a page that keeps answering that by adding
 * elements has them visited some frames later (see the note on answers).
 */
export function scanElements(name: string, visit: Visit | null): void {
  if (!visit) {
    scans.delete(name);
    // The next scans start with nothing counted or held: the frames still to come find their pace gone.
    if (!scans.size) paces = new WeakMap();
  } else {
    // The trees observed already get the new visit now; the trees sync finds new get every scan.
    const now = new Set(pageTrees());
    const known = [...observed].filter(tree => now.has(tree));
    const scan: Scan = { visit, seen: new WeakSet() };
    scans.set(name, scan);
    for (const tree of known) visitAll(tree, scan);
  }
  update();
}

/** Visits `el` for `scan`, unless devtools-anywhere owns it or the scan has visited it. */
function visitElement(el: Element, scan: Scan): void {
  if (closestOwn(el) || scan.seen.has(el)) return;
  scan.seen.add(el);
  if (scan.visit(el) === true) noteMark(documentOf(el));
}

/** Visits each element of `root` and below for `scan`. */
function visitAll(root: ParentNode, scan: Scan): void {
  for (const el of nativeCall<NodeListOf<Element>>(root, 'querySelectorAll', '*')) visitElement(el, scan);
}

/** The sheet of `injection` for `tree`'s document, made in that document's realm with its text. */
function sheetOf(injection: Injection, tree: Tree): CSSStyleSheet {
  const doc = documentOf(tree);
  let sheet = injection.sheets.get(doc);
  if (!sheet) {
    sheet = new (realmOf(tree).CSSStyleSheet)();
    ownCall(sheet, 'replaceSync', injection.css);
    injection.sheets.set(doc, sheet);
  }
  return sheet;
}

/** The mutation observer's options: the trees' children, at any depth. */
const OBSERVED: MutationObserverInit = { childList: true, subtree: true };

/**
 * Puts every injection in the trees of the page, and observes the trees while there are scans. A
 * tree the page took out gets its injected sheet taken back out, as it may come back.
 */
function sync(): void {
  const trees = pageTrees();
  const now = new Set(trees);
  for (const injection of injections.values()) {
    for (const tree of trees)
      if (!injection.into.has(tree)) injection.into.set(tree, hideAdopted(tree, sheetOf(injection, tree)));
    for (const [tree, restore] of injection.into)
      if (!now.has(tree)) {
        restore();
        injection.into.delete(tree);
      }
  }
  if (!scans.size) {
    if (observer) disconnect(observer);
    observer = null;
    observed.clear();
    return;
  }
  const watching = (observer ??= newObserver(onRecords));
  const fresh = trees.filter(tree => !observed.has(tree));
  if ([...observed].some(tree => !now.has(tree))) {
    // A tree the page took out is no longer observed: the observer is set again on those there are,
    // and the records taken before are handled after that, so that what they make is observed too.
    const pending = takeRecords(watching);
    disconnect(watching);
    for (const tree of observed) if (!now.has(tree)) observed.delete(tree);
    for (const tree of observed) observe(watching, tree, OBSERVED);
    if (pending.length) onRecords(pending);
  }
  for (const tree of fresh) {
    observed.add(tree);
    observe(watching, tree, OBSERVED);
  }
  takeAll(fresh);
}

/** Visits each of `added`, and what is below it, for each scan. */
function visitAdded(added: Added[]): void {
  for (const root of added)
    for (const scan of scans.values()) {
      if (isElement(root)) visitElement(root, scan);
      visitAll(root, scan);
    }
}

/** Gives the scans the elements added to the trees, those of each document together (take). */
function onRecords(records: MutationRecord[]): void {
  takeAll(records.flatMap(record => Array.from(record.addedNodes).filter(isElement)));
}

/** Gives the scans `added`, the parts of each document together (take). */
function takeAll(added: Added[]): void {
  const byDocument = new Map<Document, Added[]>();
  for (const root of added) {
    const doc = documentOf(root);
    const before = byDocument.get(doc);
    if (before) before.push(root);
    else byDocument.set(doc, [root]);
  }
  for (const [doc, roots] of byDocument) take(doc, roots);
}

/** Keeps the trees in step with the page while something is injected or scanned; stops when nothing is. */
function update(): void {
  if (!injections.size && !scans.size) {
    stopFollowing?.();
    stopFollowing = null;
    sync();
    return;
  }
  stopFollowing ??= followTrees(sync);
  sync();
}
