/**
 * How long a wait of the tests may take, in ms: as long as `launch` gives a command, and as Puppeteer's own
 * waitFor* give a condition by default. It only ends a wait for what never comes, and says what that was: no
 * test may pass or fail by it, however slow the machine is.
 */
export const WAIT_LIMIT = 30_000;

/**
 * The same for a wait that runs in the page, within one command: less than the command is given, so that the
 * wait's own message is what is reported.
 */
export const PAGE_WAIT_LIMIT = 25_000;

/**
 * Reads until `done` accepts what was read, and returns it. Fails after `timeout` ms, saying what
 * was waited for and what was read last. The timeout only bounds a wait that will not end: a test
 * must not depend on it.
 */
export function until<T>(
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
  what: string,
  timeout?: number
): Promise<T>;
/**
 * Reads until there is something, neither undefined nor false (0, '' and null are something), and
 * returns it. `last`, if given, tells what was there instead when the wait fails.
 */
export function until<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  what: string,
  last?: () => unknown
): Promise<T>;
export async function until<T>(
  read: () => unknown,
  doneOrWhat: ((value: T) => boolean) | string,
  whatOrLast?: string | (() => unknown),
  timeout = WAIT_LIMIT
): Promise<T> {
  const there = typeof doneOrWhat === 'string';
  const what = there ? doneOrWhat : whatOrLast;
  for (const start = Date.now(); ; await new Promise(r => setTimeout(r, 20))) {
    const value = (await read()) as T;
    if (there ? value !== undefined && value !== false : doneOrWhat(value)) return value;
    if (Date.now() - start > timeout) {
      const seen = typeof whatOrLast === 'function' ? await whatOrLast() : value;
      throw new Error(`timed out waiting for ${what}; last read: ${JSON.stringify(seen)?.slice(0, 4000)}`);
    }
  }
}
