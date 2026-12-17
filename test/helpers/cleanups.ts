// Cleanups for tests that start real things (a browser, a server, a home on disk). A real browser ends slowly on a busy
// machine (a full suite on every core): the session waits for its exit, then kills it and waits again, and Chrome's
// child processes (renderers, GPU, crash handler) hold the profile for a while after that. So:
// - each test runs only the cleanups it added: a cleanup still running when its hook gave up never takes the next test's;
// - the hook has a bound of its own (CLEANUP_HOOK_MS), not vitest's 10 s default;
// - a home is removed without blocking the event loop, tried again while Windows says it is in use, and whatever is still
//   held after HOME_REMOVE_MS is left to the file's afterAll sweep (removeTmpDirs, in the setup file).
import { rm } from "node:fs/promises";
import { afterEach } from "vitest";

export type Cleanup = () => Promise<void> | void;

/**
 * The bound of one test's cleanups: up to two real browsers a test, each closed within the session's own waits (about
 * 9 s) and its home removed within HOME_REMOVE_MS, with room to spare.
 */
export const CLEANUP_HOOK_MS = 120_000;
/** How long a home in use (EPERM, EBUSY) is tried again before it is left to the afterAll sweep. */
export const HOME_REMOVE_MS = 30_000;
const RETRY_MS = 250;
const IN_USE = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * Registers an afterEach (in the calling describe block, or for the file) that runs the cleanups added during that test,
 * last first, and only those. Every cleanup runs even when one fails; the first failure is thrown after them.
 * `before` runs first (for example vi.useRealTimers, so a cleanup's own timers are real). Returns the list to push to.
 */
export function cleanupEach(o: { before?: () => void; timeoutMs?: number } = {}): Cleanup[] {
  const list: Cleanup[] = [];
  afterEach(async () => {
    o.before?.();
    const mine = list.splice(0).reverse();
    let first: unknown;
    let failed = false;
    for (const c of mine) {
      try { await c(); } catch (e) { if (!failed) { failed = true; first = e; } }
    }
    if (failed) throw first;
  }, o.timeoutMs ?? CLEANUP_HOOK_MS);
  return list;
}

/**
 * Removes a test home (or any folder) once nothing holds its files any more; one still in use after HOME_REMOVE_MS is
 * left to the afterAll sweep. Any other failure is thrown.
 */
export async function removeHome(dir: string): Promise<void> {
  const until = Date.now() + HOME_REMOVE_MS;
  for (;;) {
    try { await rm(dir, { recursive: true, force: true }); return; } catch (e) {
      if (!IN_USE.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      if (Date.now() > until) return;
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }
}
