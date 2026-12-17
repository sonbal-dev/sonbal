// A mutual-exclusion lock as a promise chain: callers run one at a time, in the order they asked. A waiter that gives up
// (its `until` promise rejects) leaves the line without holding anyone else up.

export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  /**
   * Waits for this lock's turn and returns the function that gives it back (call it once; calling it again does nothing).
   * `until` bounds the wait: when it rejects first, the wait fails with its reason and the place in line is passed on.
   */
  async acquire(until?: Promise<never>): Promise<() => void> {
    const before = this.tail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    this.tail = mine;
    try {
      await (until ? Promise.race([before, until]) : before);
    } catch (e) {
      void before.then(release);   // the turn is passed on once the one ahead is done
      throw e;
    }
    let given = false;
    return () => { if (!given) { given = true; release(); } };
  }

  /** Runs `fn` holding the lock. */
  async run<T>(fn: () => Promise<T>, until?: Promise<never>): Promise<T> {
    const release = await this.acquire(until);
    try { return await fn(); } finally { release(); }
  }
}
