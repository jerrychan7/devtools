/**
 * Reads until `done` accepts what was read, and returns it. Fails after `timeout` ms, saying what
 * was waited for and what was read last. The timeout only bounds a wait that will not end: a test
 * must not depend on it.
 */
export async function until<T>(
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
  what: string,
  timeout = 10_000
): Promise<T> {
  for (const start = Date.now(); ; await new Promise(r => setTimeout(r, 20))) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - start > timeout)
      throw new Error(`timed out waiting for ${what}; last read: ${JSON.stringify(value)?.slice(0, 4000)}`);
  }
}
