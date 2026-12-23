/**
 * The observers that report the page's DOM changes to a client (the DOM domain's). The agent's own
 * writes into the page (the emulation's rewrites of attributes) are not changes of the page's:
 * {@link quietMutations} keeps them out of what these observers see, after giving them the
 * changes the page made so far.
 *
 * The page's own observers are kept from the marks the agent puts on elements (HIDDEN_ATTRIBUTES), as the page could
 * answer one with a change that is marked in turn: the probe's hook of `MutationObserver` gives their records to
 * {@link dropMarks} first. The attributes' names are ours, so a record of one is told by its name alone; a page that
 * writes such an attribute itself gets no record of that either. The emulation's rewrites of the page's own attributes
 * are not kept from it: the value the page reads did change.
 */
import { takeRecords } from '../natives';
import { HIDDEN_ATTRIBUTES } from './nodes';

type Deliver = (records: MutationRecord[]) => void;

/** Whether a mark was ever written: until then no record is looked at. */
let marked = false;

/** To be called before a mark is written: {@link dropMarks} takes out the records of marks from then on. */
export const willMark = (): void => void (marked = true);

/** Takes the records of the agent's marks out of `records`, in place: the array and the order stay the browser's. */
export function dropMarks(records: MutationRecord[]): void {
  if (!marked) return;
  let kept = 0;
  for (const record of records) {
    const name = record.attributeName;
    if (name === null || !HIDDEN_ATTRIBUTES.includes(name)) records[kept++] = record;
  }
  records.length = kept;
}

const sinks = new Map<MutationObserver, Deliver>();

/** Registers `observer`, whose records `deliver` takes; returns a function that unregisters it. */
export function sinkMutations(observer: MutationObserver, deliver: Deliver): () => void {
  sinks.set(observer, deliver);
  return () => void sinks.delete(observer);
}

/**
 * Runs `fn`, a write of the agent's own to the attribute `write.name` of `write.target`, which held
 * `write.before`, so that no registered observer reports that write. Records of the page's changes
 * not yet delivered are delivered first, as they are the page's; so are those made while `fn` ran (a
 * custom element's reaction to the write), as only the write's own record is left out: the one that
 * replaced `write.before`. The observers record the old value of each attribute change.
 */
export function quietMutations<T>(fn: () => T, write: { target: Node; name: string; before: string | null }): T {
  if (!sinks.size) return fn();
  for (const [observer, deliver] of sinks) {
    const records = takeRecords(observer);
    if (records.length) deliver(records);
  }
  try {
    return fn();
  } finally {
    for (const [observer, deliver] of sinks) {
      const records = takeRecords(observer).filter(
        r => !(r.target === write.target && r.attributeName === write.name && r.oldValue === write.before)
      );
      if (records.length) deliver(records);
    }
  }
}
