// The helper that sends Sonbal's own browser windows behind the user's: its protocol with a stand-in for the helper process.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { WATCH_MS, WindowsBehind } from "../../src/web/window-behind.js";

function helper(o: { answers?: boolean } = {}) {
  const words: string[] = [];
  let starts = 0;
  let last: (EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => boolean; exitCode: number | null }) | undefined;
  const start = (): never => {
    starts++;
    const c = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true, exitCode: null });
    c.stdin.on("data", (d: Buffer) => { words.push(String(d).trim()); if (o.answers !== false) c.stdout.write("ok\nbehind\n"); });
    last = c;
    return c as never;
  };
  return { start, words, starts: () => starts, end: () => last!.emit("exit", 0) };
}

describe("WindowsBehind", () => {
  it("one helper serves every window, and each word is answered before the window opens", async () => {
    const h = helper();
    const w = new WindowsBehind({ platform: "win32", start: h.start });
    await w.expect();
    await Promise.all([w.expect(), w.expect()]);
    expect([h.starts(), h.words.join(), w.moved]).toEqual([1, [WATCH_MS, WATCH_MS, WATCH_MS].join(), 3]);
  });

  it("a helper that ended is started again; one that does not start or answer holds nothing up", async () => {
    const h = helper();
    const w = new WindowsBehind({ platform: "win32", start: h.start });
    await w.expect();
    h.end();
    await w.expect();
    expect(h.starts()).toBe(2);
    await new WindowsBehind({ platform: "win32", start: () => { throw new Error("no PowerShell"); } }).expect();
    const quiet = helper({ answers: false });
    const q = new WindowsBehind({ platform: "win32", start: quiet.start });
    const waits = q.expect();
    quiet.end();
    await waits;
  });

  it("a pop-up that is there already is told to a helper that runs, and never starts one", async () => {
    const h = helper();
    const w = new WindowsBehind({ platform: "win32", start: h.start });
    w.back();
    expect(h.starts()).toBe(0);
    await w.expect();
    w.back();
    await w.expect();
    expect(h.starts()).toBe(1);
    expect(h.words.join("|")).toMatch(/^6000\|2000 2500\|6000$/);
  });

  it("does nothing outside Windows", async () => {
    const h = helper();
    await new WindowsBehind({ platform: "linux", start: h.start }).expect();
    expect(h.starts()).toBe(0);
  });
});
