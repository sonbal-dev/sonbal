// Gate fix G3: the root's arming confirms a dialog before it counts the tab as blocked (src/web/control/arm.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARM_CONFIRM_MS, ARM_GIVE_UP_MS, ARM_STALL_MS, armRoot } from "../../../src/web/control/arm.js";
import { CONTROL_TIMEOUT_MS } from "../../../src/web/extension/protocol.js";

/** A session's sender: Page.enable answers when `answer()` is called (never, if it is not), everything else at once. */
function session(): { send: (m: string) => Promise<unknown>; sent: string[]; answer: () => void } {
  const sent: string[] = [];
  let answer: () => void = () => {};
  return {
    sent,
    answer: () => answer(),
    send: (m: string) => {
      sent.push(m);
      return m === "Page.enable" ? new Promise((r) => { answer = () => r({}); }) : Promise.resolve({});
    },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("armRoot (G3)", () => {
  it("a renderer slowed by load answers Page.enable after the stall: the tab is armed, not blocked", async () => {
    const s = session();
    const heartbeat = vi.fn(async () => ({}));
    let done: string | undefined;
    void armRoot(s.send, { heartbeat }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS + 800);
    expect(done).toBeUndefined();
    s.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe("armed");
    expect(s.sent).toEqual(["Page.enable", "Target.setAutoAttach"]);
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it("a page silent while the browser answers, no dialog seen: only unanswered, at the give-up bound (a busy computer looks the same)", async () => {
    const s = session();
    const heartbeat = vi.fn(async () => ({}));
    let done: string | undefined;
    void armRoot(s.send, { heartbeat }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_CONFIRM_MS - 1);
    expect(done).toBeUndefined();
    expect(heartbeat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS - ARM_CONFIRM_MS);
    expect(done).toBe("unanswered");
    expect(s.sent).toEqual(["Page.enable"]);
  });

  it("a dialog the page hook saw: the heartbeat is asked at the stall, and the tab is blocked then", async () => {
    const s = session();
    let done: string | undefined;
    void armRoot(s.send, { heartbeat: async () => ({}), dialogSeen: () => true }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    expect(done).toBe("blocked");
  });

  it("a page five seconds late while the browser answers at once: armed, never called a dialog", async () => {
    const s = session();
    let done: string | undefined;
    void armRoot(s.send, { heartbeat: async () => ({}), dialogSeen: () => false }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBeUndefined();
    s.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe("armed");
  });

  it("a dialog the page hook reports only while the page is waited for: blocked", async () => {
    const s = session();
    let done: string | undefined, seen = false;
    void armRoot(s.send, { heartbeat: async () => ({}), dialogSeen: () => seen }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_CONFIRM_MS + 500);
    seen = true;
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS);
    expect(done).toBe("blocked");
  });

  it("a heartbeat that fails still shows the browser answered: blocked when a dialog was seen", async () => {
    const s = session();
    let done: string | undefined;
    void armRoot(s.send, { heartbeat: async () => { throw new Error("no"); }, dialogSeen: () => true }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    expect(done).toBe("blocked");
  });

  it("a browser that answers nothing, the heartbeat neither: unanswered at the give-up bound (blocked unconfirmed, never armed), nothing more sent (GF round 1)", async () => {
    const s = session();
    let done: string | undefined;
    void armRoot(s.send, { heartbeat: () => new Promise(() => {}) }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS - 1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe("unanswered");
    expect(s.sent).toEqual(["Page.enable"]);
  });

  it("the whole arm wait stays well inside the daemon's bound of an extension request (GF round 1)", () => {
    // The extension's attach and target lookup come before the arm: 2 s are left for them.
    expect(ARM_GIVE_UP_MS + 2_000).toBeLessThanOrEqual(CONTROL_TIMEOUT_MS);
  });

  it("the browser stalls, then Page.enable answers before the give-up bound: armed", async () => {
    const s = session();
    let done: string | undefined;
    void armRoot(s.send, { heartbeat: () => new Promise(() => {}) }).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS - 1_000);
    s.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe("armed");
  });

  it("without a heartbeat, the silence is blocked at the confirm bound", async () => {
    const s = session();
    let done: string | undefined;
    void armRoot(s.send).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_CONFIRM_MS - 1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe("blocked");
  });

  it("a failing Page.enable rejects", async () => {
    const send = (m: string): Promise<unknown> => (m === "Page.enable" ? Promise.reject(new Error("gone")) : Promise.resolve({}));
    await expect(armRoot(send, { heartbeat: async () => ({}) })).rejects.toThrow("gone");
  });
});
