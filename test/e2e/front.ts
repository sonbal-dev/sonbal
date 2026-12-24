import { createServer } from "node:net";
import { onTestFinished } from "vitest";
import { sleep } from "./helpers.js";

const PORT = 47_613;
/** What a test that takes the front may wait for its turn, on top of its own time. */
export const FRONT_WAIT_MS = 180_000;
let hadIt = false;

/**
 * Chrome's warnings are pressed in the window in front, and a computer has one front: the test files run side by side, so
 * a test that presses them waits here until no other does, and keeps the turn until it ends. The turn is a listening
 * port: a test process that dies gives it back.
 */
export async function takeFront(): Promise<void> {
  if (hadIt) await sleep(700);   // another file that waits looks every 200 ms: it goes first
  hadIt = true;
  const end = Date.now() + FRONT_WAIT_MS;
  for (;;) {
    const s = createServer();
    const got = await new Promise<boolean>((ok) => { s.once("error", () => ok(false)); s.listen(PORT, "127.0.0.1", () => ok(true)); });
    if (got) { onTestFinished(() => new Promise<void>((ok) => { s.close(() => ok()); })); return; }
    if (Date.now() > end) throw new Error(`no turn at the front within ${FRONT_WAIT_MS / 1000} s`);
    await sleep(200);
  }
}
