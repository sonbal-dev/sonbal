import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonLink } from "../../extension/src/connection.js";
import { answerDebuggerRequest, ARM_CONFIRM_MS, ARM_GIVE_UP_MS, ARM_STALL_MS, DebuggerOps } from "../../extension/src/debugger.js";
import type { HookDialog } from "../../src/web/extension/wire.js";
import { installFakeBrowser, settle, type FakeBrowser } from "./fake-browser.js";

const DIALOG: HookDialog = { type: "alert", message: "hello", frameUrl: "https://page.example/" };
const AUTO = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

let b: FakeBrowser;
let sent: Record<string, unknown>[];
let ops: DebuggerOps;
let hook: ((tabId: number) => HookDialog | undefined) & ReturnType<typeof vi.fn>;

beforeEach(() => {
  b = installFakeBrowser();
  sent = [];
  hook = vi.fn(() => DIALOG) as typeof hook;
  ops = new DebuggerOps({ sendLarge: (m) => { sent.push(m as Record<string, unknown>); return true; } }, hook);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("DebuggerOps.attach", () => {
  it("attach arms the root: attach, Page.enable, then auto-attach waiting for the debugger", async () => {
    const r = await ops.attach(5);
    expect(r).toEqual({ targetId: "TARGET-5", armed: true });
    expect(b.debugger.log.filter((c) => c.fn !== "getTargets")).toEqual([
      { fn: "attach", tabId: 5, params: "1.3" },
      { fn: "send", tabId: 5, method: "Page.enable", params: undefined },
      { fn: "send", tabId: 5, method: "Target.setAutoAttach", params: AUTO },
    ]);
    expect(ops.attached()).toEqual([5]);
  });

  it("Page.enable goes out before the target id is looked up (a pop-up's load script races the arm)", async () => {
    const lookup = b.debugger.getTargets.getMockImplementation()!;
    let enableSentFirst: boolean | undefined;
    b.debugger.getTargets.mockImplementationOnce(async () => {
      enableSentFirst = b.debugger.log.some((c) => c.method === "Page.enable");
      return lookup();
    });
    expect(await ops.attach(5)).toEqual({ targetId: "TARGET-5", armed: true });
    expect(enableSentFirst).toBe(true);
  });

  it("a dialog that opens on the root session while Page.enable waits arms the tab: armed, not blocked, the event forwarded", async () => {
    // A pop-up of an unfocused window that alerts as it loads: Chrome answers Page.enable only once the dialog closes.
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    const p = ops.attach(5);
    await vi.waitFor(() => expect(b.debugger.log.some((c) => c.method === "Page.enable")).toBe(true));
    b.debugger.emit(5, "Page.javascriptDialogOpening", { type: "alert", message: "Install the security program" });
    await expect(p).resolves.toEqual({ targetId: "TARGET-5", armed: true });
    expect(ops.attached()).toEqual([5]);
    expect(b.debugger.log.filter((c) => c.fn === "send").map((c) => c.method)).toEqual(["Page.enable", "Target.setAutoAttach"]);
    expect(b.debugger.calls("detach")).toEqual([]);
    expect(sent).toContainEqual(expect.objectContaining({ op: "ev", kind: "cdp", tabId: 5, method: "Page.javascriptDialogOpening" }));
  });

  it("a dialog that opens right after Page.enable answered, before auto-attach did, arms the tab too", async () => {
    // Seen once on a real Chrome: the pop-up was never taken into the session, and its alert stayed unanswered.
    b.debugger.sendHandler = (_t, method) => (method === "Target.setAutoAttach" ? new Promise(() => {}) : {});
    let done: unknown;
    void ops.attach(5).then((r) => { done = r; });
    await vi.waitFor(() => expect(b.debugger.log.some((c) => c.method === "Target.setAutoAttach")).toBe(true));
    b.debugger.emit(5, "Page.javascriptDialogOpening", { type: "alert", message: "Install the security program" });
    await vi.waitFor(() => expect(done).toEqual({ targetId: "TARGET-5", armed: true }), { timeout: 500 });
    expect(ops.attached()).toEqual([5]);
  });

  it("a dialog in a child session does not count: a stalled root is still blocked", async () => {
    vi.useFakeTimers();
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    const p = ops.attach(5);
    await vi.advanceTimersByTimeAsync(10);
    b.debugger.emit(5, "Page.javascriptDialogOpening", { type: "alert", message: "in a frame" }, "CHILD-1");
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    await expect(p).resolves.toMatchObject({ blocked: {} });
  });

  it("a second attach of an attached tab arms nothing again", async () => {
    await ops.attach(5);
    expect(await ops.attach(5)).toEqual({ targetId: "TARGET-5", armed: true });
    expect(b.debugger.calls("attach")).toHaveLength(1);
    expect(b.debugger.calls("send")).toHaveLength(2);
  });

  it("two attaches at once share one attachment", async () => {
    const [x, y] = await Promise.all([ops.attach(5), ops.attach(5)]);
    expect(x).toEqual(y);
    expect(b.debugger.calls("attach")).toHaveLength(1);
  });

  it("Page.enable silent for 400 ms gives blocked with the hook's record, not later", async () => {
    vi.useFakeTimers();
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    let done: unknown;
    const p = ops.attach(5).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS - 1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(ARM_STALL_MS).toBe(400);
    expect(done).toEqual({ targetId: "TARGET-5", blocked: { dialog: DIALOG } });
    expect(hook).toHaveBeenCalledWith(5);
    // The stuck tab is let go, and auto-attach was not asked of it.
    expect(ops.attached()).toEqual([]);
    expect(b.debugger.calls("send")).toEqual(["5 Page.enable"]);
  });

  it("a silent page whose hook saw no dialog is unanswered, not a dialog (G3)", async () => {
    vi.useFakeTimers();
    hook.mockReturnValue(undefined);
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    const p = ops.attach(5);
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS);
    expect(await p).toEqual({ targetId: "TARGET-5", blocked: { unanswered: true } });
  });

  it("another debugger already attached: one detach and attach; a second failure is unattachable (our own earlier attachment would not release)", async () => {
    b.debugger.attachFailures = ["Another debugger is already attached to the tab with id: 5."];
    b.debugger.attachedTabs.add(5);   // so the detach in between has something to detach
    expect(await ops.attach(5)).toEqual({ targetId: "TARGET-5", armed: true });
    expect(b.debugger.calls("detach")).toEqual(["5"]);
    expect(b.debugger.calls("attach")).toEqual(["5", "5"]);

    b.debugger.attachFailures = ["Another debugger is already attached to the tab with id: 6.", "Another debugger is already attached to the tab with id: 6."];
    await expect(ops.attach(6)).rejects.toMatchObject({ cause: "unattachable", message: expect.stringContaining("the extension's own earlier attachment could not be released") });
    expect(b.debugger.calls("detach")).toEqual(["5", "6"]);
    expect(ops.attached()).toEqual([5]);
  });

  it("a tab Chrome refuses to attach to is unattachable with Chrome's own message", async () => {
    b.debugger.attachFailures = ["Cannot access a chrome:// URL"];
    await expect(ops.attach(7)).rejects.toMatchObject({ cause: "unattachable", message: expect.stringContaining("Cannot access a chrome:// URL") });
    expect(b.debugger.calls("detach")).toEqual([]);
  });
});

describe("child sessions", () => {
  it("a child session is armed before it runs, and its event is forwarded with its session id", async () => {
    await ops.attach(5);
    b.debugger.log.length = 0;
    b.debugger.emit(5, "Target.attachedToTarget", { sessionId: "S2", waitingForDebugger: true, targetInfo: { type: "page" } });
    await settle();
    expect(b.debugger.log).toEqual([
      { fn: "send", tabId: 5, sessionId: "S2", method: "Page.enable", params: undefined },
      { fn: "send", tabId: 5, sessionId: "S2", method: "Target.setAutoAttach", params: AUTO },
      { fn: "send", tabId: 5, sessionId: "S2", method: "Runtime.runIfWaitingForDebugger", params: undefined },
    ]);
    expect(sent).toContainEqual({ op: "ev", kind: "cdp", tabId: 5, method: "Target.attachedToTarget", params: { sessionId: "S2", waitingForDebugger: true, targetInfo: { type: "page" } } });
  });

  it("events of a session carry its id; the root's have none", async () => {
    await ops.attach(5);
    b.debugger.emit(5, "Page.frameNavigated", { a: 1 });
    b.debugger.emit(5, "Page.javascriptDialogOpening", { b: 2 }, "S2");
    expect(sent).toEqual([
      { op: "ev", kind: "cdp", tabId: 5, method: "Page.frameNavigated", params: { a: 1 } },
      { op: "ev", kind: "cdp", tabId: 5, sessionId: "S2", method: "Page.javascriptDialogOpening", params: { b: 2 } },
    ]);
  });

  it("a child that is not waiting is armed but not run; a nested child is armed on its own session", async () => {
    await ops.attach(5);
    b.debugger.log.length = 0;
    b.debugger.emit(5, "Target.attachedToTarget", { sessionId: "S3", waitingForDebugger: false }, "S2");
    await settle();
    expect(b.debugger.calls("send")).toEqual(["5/S3 Page.enable", "5/S3 Target.setAutoAttach"]);
  });

  it("a child whose arming fails still runs, so the page does not hang", async () => {
    await ops.attach(5);
    b.debugger.log.length = 0;
    b.debugger.sendHandler = (_t, method) => { if (method !== "Runtime.runIfWaitingForDebugger") throw new Error("'Page.enable' wasn't found"); return {}; };
    b.debugger.emit(5, "Target.attachedToTarget", { sessionId: "W1", waitingForDebugger: true });
    await settle();
    expect(b.debugger.calls("send")).toContain("5/W1 Runtime.runIfWaitingForDebugger");
  });

  it("a child that waits in a stuck renderer is run after the stall time, not never", async () => {
    await ops.attach(5);
    vi.useFakeTimers();
    b.debugger.log.length = 0;
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    b.debugger.emit(5, "Target.attachedToTarget", { sessionId: "S2", waitingForDebugger: true });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    expect(b.debugger.calls("send")).toContain("5/S2 Runtime.runIfWaitingForDebugger");
  });
});

describe("DebuggerOps.send", () => {
  it("sends to the root or to a child session and returns the result", async () => {
    await ops.attach(5);
    b.debugger.sendHandler = (_t, method) => ({ echoed: method });
    expect(await ops.send(5, undefined, "Runtime.evaluate", { expression: "1" })).toEqual({ echoed: "Runtime.evaluate" });
    expect(await ops.send(5, "S2", "DOM.getDocument")).toEqual({ echoed: "DOM.getDocument" });
    expect(b.debugger.log.slice(-2)).toEqual([
      { fn: "send", tabId: 5, method: "Runtime.evaluate", params: { expression: "1" } },
      { fn: "send", tabId: 5, sessionId: "S2", method: "DOM.getDocument", params: undefined },
    ]);
  });

  it("a send to a tab never attached attaches and arms it first", async () => {
    await ops.send(5, undefined, "Runtime.evaluate", {});
    expect(b.debugger.calls("send")).toEqual(["5 Page.enable", "5 Target.setAutoAttach", "5 Runtime.evaluate"]);
  });

  it("a send to a tab that lost its attachment re-attaches once and retries", async () => {
    await ops.attach(5);
    b.debugger.attachedTabs.delete(5);   // Chrome let go without telling
    b.debugger.log.length = 0;
    expect(await ops.send(5, undefined, "Runtime.evaluate", { expression: "1" })).toEqual({});
    expect(b.debugger.log.filter((c) => c.fn !== "getTargets").map((c) => `${c.fn} ${c.method ?? ""}`.trim())).toEqual([
      "send Runtime.evaluate", "attach", "send Page.enable", "send Target.setAutoAttach", "send Runtime.evaluate",
    ]);
  });

  it("a second such failure is unattachable", async () => {
    await ops.attach(5);
    // Chrome drops the attachment again on each evaluate.
    b.debugger.sendCommand.mockImplementation(async (t: { tabId: number }, method: string) => {
      b.debugger.log.push({ fn: "send", tabId: t.tabId, method });
      if (method === "Runtime.evaluate") { b.debugger.attachedTabs.delete(t.tabId); throw new Error(`Debugger is not attached to the tab with id: ${t.tabId}.`); }
      return {};
    });
    await expect(ops.send(5, undefined, "Runtime.evaluate", {})).rejects.toMatchObject({ cause: "unattachable" });
    expect(b.debugger.calls("attach")).toHaveLength(2);   // the first attach and the one re-attach
  });

  it("another failure of a command is the page's: cause cdp_error, no re-attach", async () => {
    await ops.attach(5);
    b.debugger.sendHandler = () => { throw new Error("Cannot find context with specified id"); };
    await expect(ops.send(5, undefined, "Runtime.evaluate", {})).rejects.toMatchObject({ cause: "cdp_error", message: "Cannot find context with specified id" });
    expect(b.debugger.calls("attach")).toHaveLength(1);
  });

  it("a send to a tab blocked by a dialog fails as blocked_by_dialog", async () => {
    vi.useFakeTimers();
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    const p = ops.send(5, undefined, "Runtime.evaluate", {});
    const assertion = expect(p).rejects.toMatchObject({ cause: "blocked_by_dialog" });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    await assertion;
  });

  it("has no timeout of its own: a command that takes long is waited for", async () => {
    await ops.attach(5);
    vi.useFakeTimers();
    let release: (v: unknown) => void = () => {};
    b.debugger.sendHandler = () => new Promise((r) => { release = r; });
    let out: unknown;
    const p = ops.send(5, undefined, "Page.captureScreenshot").then((r) => { out = r; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(out).toBeUndefined();
    release({ data: "x" });
    await p;
    expect(out).toEqual({ data: "x" });
  });
});

describe("detach, onDetach and refuse", () => {
  it("onDetach canceled_by_user is reported, and the next send attaches again", async () => {
    await ops.attach(5);
    b.debugger.detachByBrowser(5, "canceled_by_user");
    expect(sent).toContainEqual({ op: "ev", kind: "detached", tabId: 5, reason: "canceled_by_user" });
    expect(ops.attached()).toEqual([]);
    b.debugger.log.length = 0;
    await ops.send(5, undefined, "Runtime.evaluate", {});
    expect(b.debugger.calls("attach")).toEqual(["5"]);
    expect(ops.attached()).toEqual([5]);
  });

  it("detach lets the tab go and forgets it; detaching a tab Chrome already dropped is quiet", async () => {
    await ops.attach(5);
    await ops.detach(5);
    expect(b.debugger.attachedTabs.has(5)).toBe(false);
    expect(ops.attached()).toEqual([]);
    await expect(ops.detach(5)).resolves.toBeUndefined();
    await expect(ops.detach(99)).resolves.toBeUndefined();
  });

  it("refuse detaches the tabs and fails their attach and send as paused_by_user until allowed again", async () => {
    await ops.attach(5);
    await ops.attach(6);
    ops.refuse([5], "paused_by_user");
    await settle();
    expect(ops.attached()).toEqual([6]);
    expect(b.debugger.attachedTabs.has(5)).toBe(false);
    await expect(ops.attach(5)).rejects.toMatchObject({ cause: "paused_by_user" });
    await expect(ops.send(5, undefined, "Runtime.evaluate", {})).rejects.toMatchObject({ cause: "paused_by_user" });
    expect(await ops.send(6, undefined, "Runtime.evaluate", {})).toEqual({});
    ops.allow([5]);
    expect(await ops.attach(5)).toEqual({ targetId: "TARGET-5", armed: true });
  });
});

describe("large events", () => {
  it("an event over 1 MB goes as ev_chunk frames (through the real link's sendLarge)", async () => {
    const link = new DaemonLink({ onRequest: () => {} });
    await link.start();
    const ws = b.socket();
    ws.accept();
    await ws.handshake();
    ws.receive({ op: "welcome", admin_origins: [], build: "0.1.0", tabs: 4 });
    await settle();
    const real = new DebuggerOps(link, () => undefined);
    await real.attach(5);
    const before = ws.sent.length;
    b.debugger.emit(5, "Page.screencastFrame", { data: "x".repeat(2_200_000) });
    const frames = ws.messages().slice(before);
    expect(frames.filter((m) => m.op === "ev_chunk").length).toBeGreaterThanOrEqual(3);
    expect(frames.at(-1)).toMatchObject({ op: "ev", json_chunks: frames.filter((m) => m.op === "ev_chunk").length });
  });
});

describe("a detach or refuse that arrives during an attach", () => {
  it("refuse while Page.enable is pending leaves the tab detached, out of tabs, and silent", async () => {
    let release: (v: unknown) => void = () => {};
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise((r) => { release = r; }) : {});
    const p = ops.attach(5);
    const assertion = expect(p).rejects.toMatchObject({ cause: "paused_by_user" });
    await settle();
    ops.refuse([5], "paused_by_user");
    release({});
    await assertion;
    await settle();
    expect(b.debugger.attachedTabs.has(5)).toBe(false);
    expect(ops.attached()).toEqual([]);
    sent.length = 0;
    b.debugger.attachedTabs.add(5);
    b.debugger.emit(5, "Page.frameNavigated", {});
    expect(sent).toEqual([]);
  });

  it("refuse before Chrome has attached still ends detached (the early detach fails)", async () => {
    let finish: () => void = () => {};
    const attach = b.debugger.attach.getMockImplementation()!;
    b.debugger.attach.mockImplementationOnce(async (t: { tabId: number }, v: string) => { await new Promise<void>((r) => { finish = r; }); return attach(t, v); });
    const p = ops.attach(5);
    const assertion = expect(p).rejects.toMatchObject({ cause: "paused_by_user" });
    await settle();
    ops.refuse([5], "paused_by_user");
    await settle();
    finish();
    await assertion;
    expect(b.debugger.attachedTabs.has(5)).toBe(false);
    expect(ops.attached()).toEqual([]);
  });

  it("a daemon detach during an attach wins too", async () => {
    let release: (v: unknown) => void = () => {};
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise((r) => { release = r; }) : {});
    const p = ops.attach(5);
    const assertion = expect(p).rejects.toMatchObject({ cause: "detached" });
    await settle();
    await ops.detach(5);
    release({});
    await assertion;
    expect(b.debugger.attachedTabs.has(5)).toBe(false);
    expect(ops.attached()).toEqual([]);
  });
});

describe("getTargets", () => {
  it("a getTargets failure answers unattachable and keeps the attachment", async () => {
    b.debugger.targetsFailure = "boom";
    await expect(ops.attach(5)).rejects.toMatchObject({ cause: "unattachable", message: expect.stringContaining("boom") });
    expect(b.debugger.calls("detach")).toEqual([]);
    expect(ops.attached()).toEqual([]);
  });

  it("a tab with no target is let go and forgotten", async () => {
    b.debugger.knownTabs.clear();
    b.debugger.attachedTabs.delete(5);
    b.debugger.getTargets.mockImplementationOnce(async () => []);
    await expect(ops.attach(5)).rejects.toMatchObject({ cause: "unattachable" });
    expect(b.debugger.calls("detach")).toEqual(["5"]);
    expect(ops.attached()).toEqual([]);
  });

  it("the target id is the page target of the tab among many", async () => {
    b.debugger.knownTabs = new Set([3, 5, 8]);
    expect(await ops.attach(5)).toEqual({ targetId: "TARGET-5", armed: true });
  });

  it("the late Page.enable after a stall is rejected by the detach and does not leak", async () => {
    vi.useFakeTimers();
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    const p = ops.attach(5);
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    await expect(p).resolves.toMatchObject({ blocked: {} });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ops.attached()).toEqual([]);
  });
});

describe("child arming order", () => {
  it("Page.enable and setAutoAttach go out back to back, before the event's client can run the child", async () => {
    await ops.attach(5);
    b.debugger.log.length = 0;
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    b.debugger.emit(5, "Target.attachedToTarget", { sessionId: "S2", waitingForDebugger: true });
    // No await has returned yet: both commands are already sent, in this order.
    expect(b.debugger.calls("send")).toEqual(["5/S2 Page.enable", "5/S2 Target.setAutoAttach"]);
  });
});

describe("install guide", () => {
  it("explains the debugger, contentSettings and offscreen warnings, and keeps the reads promise with B1's exception", async () => {
    const { installGuide } = await import("../../src/web/extension/install.js");
    for (const lang of ["en", "ko"] as const) {
      const text = installGuide(lang, "/x", "chrome://extensions").permissions.join(" ");
      expect(text).toContain("debugger");
      expect(text).toContain("contentSettings");
      expect(text).toContain("offscreen");
    }
    expect(installGuide("en", "/x", "p").permissions.join(" ")).toContain("has not been checked on a real install screen");
  });
});

describe("answerDebuggerRequest", () => {
  it("answers attach, send and detach, and turns a failure into {cause, message}", async () => {
    const out: Record<string, unknown>[] = [];
    const link = { sendLarge: (m: unknown) => { out.push(m as Record<string, unknown>); return true; } };
    await answerDebuggerRequest(ops, link, { id: "1", op: "dbg.attach", tabId: 5 });
    await answerDebuggerRequest(ops, link, { id: "2", op: "dbg.send", tabId: 5, method: "Runtime.evaluate", params: { expression: "1" } });
    await answerDebuggerRequest(ops, link, { id: "3", op: "dbg.detach", tabId: 5 });
    b.debugger.attachFailures = ["Cannot access a chrome:// URL"];
    await answerDebuggerRequest(ops, link, { id: "4", op: "dbg.attach", tabId: 6 });
    await answerDebuggerRequest(ops, link, { id: "5", op: "dbg.send", method: "X" });
    expect(out).toEqual([
      { id: "1", ok: true, result: { targetId: "TARGET-5", armed: true } },
      { id: "2", ok: true, result: {} },
      { id: "3", ok: true, result: {} },
      { id: "4", ok: false, error: { cause: "unattachable", message: "Cannot access a chrome:// URL" } },
      { id: "5", ok: false, error: { cause: "bad_request", message: "dbg.send needs a tabId" } },
    ]);
  });
});

describe("the pre-attach rule confirms a dialog before blocking (gate fix G3)", () => {
  const silentEnable = (): void => { b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {}); };
  /** The tab's target lookup answers; every later target list (the heartbeat) never does: the browser is overloaded. */
  const browserStalls = (): void => {
    const lookup = b.debugger.getTargets.getMockImplementation()!;
    b.debugger.getTargets.mockImplementationOnce(lookup).mockImplementation(() => new Promise(() => {}));
  };

  it("a slow renderer under load with no dialog seen: Page.enable answering after 400 ms arms the tab, not blocked", async () => {
    vi.useFakeTimers();
    hook.mockReturnValue(undefined);
    let answer!: () => void;
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise((r) => { answer = () => r({}); }) : {});
    let done: unknown;
    void ops.attach(5).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS + 600);
    expect(done).toBeUndefined();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual({ targetId: "TARGET-5", armed: true });
    expect(b.debugger.calls("send")).toEqual(["5 Page.enable", "5 Target.setAutoAttach"]);
    expect(b.debugger.calls("detach")).toEqual([]);
  });

  it("a silent page with no dialog seen: waited for until the give-up bound though the browser answers, then unanswered and let go", async () => {
    vi.useFakeTimers();
    hook.mockReturnValue(undefined);
    silentEnable();
    let done: unknown;
    void ops.attach(5).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_CONFIRM_MS - 1);
    expect(done).toBeUndefined();
    const lists = b.debugger.getTargets.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    expect(b.debugger.getTargets.mock.calls.length).toBe(lists + 1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS - ARM_CONFIRM_MS);
    expect(done).toEqual({ targetId: "TARGET-5", blocked: { unanswered: true } });
    expect(ops.attached()).toEqual([]);
  });

  it("a dialog the hook saw: the heartbeat is asked at the stall, and the tab is blocked then with the hook's record", async () => {
    vi.useFakeTimers();
    silentEnable();
    let done: unknown;
    void ops.attach(5).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_STALL_MS);
    expect(done).toEqual({ targetId: "TARGET-5", blocked: { dialog: DIALOG } });
  });

  it("a browser that answers nothing (no heartbeat either): blocked as unanswered at the give-up bound, never armed, the tab let go (GF round 1)", async () => {
    vi.useFakeTimers();
    silentEnable();
    browserStalls();
    let done: unknown;
    void ops.attach(5).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS - 1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toEqual({ targetId: "TARGET-5", blocked: { dialog: DIALOG, unanswered: true } });
    expect(b.debugger.calls("send")).toEqual(["5 Page.enable"]);
    expect(ops.attached()).toEqual([]);
    expect(b.debugger.calls("detach")).toEqual(["5"]);
  });

  it("the hook's record and a browser that stalls too: Page.enable answering late still arms the tab", async () => {
    vi.useFakeTimers();
    browserStalls();
    let answer!: () => void;
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise((r) => { answer = () => r({}); }) : {});
    let done: unknown;
    void ops.attach(5).then((r) => { done = r; });
    await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS - 1_000);
    expect(done).toBeUndefined();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual({ targetId: "TARGET-5", armed: true });
  });
});
