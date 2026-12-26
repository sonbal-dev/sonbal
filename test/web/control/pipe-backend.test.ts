import { EventEmitter } from "node:events";
import { createServer as createHttps } from "node:https";
import { existsSync, linkSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { LocalRenderer } from "../../../src/web/browser/renderer.js";
import { BrowserSession } from "../../../src/web/browser/session.js";
import { PipeDownloads } from "../../../src/web/control/pipe-downloads.js";
import { ReaderScope } from "../../../src/web/control/reader-scope.js";
import type { ControlSession } from "../../../src/web/control/session.js";
import { WarningPasser } from "../../../src/web/control/warnings.js";
import { HSTS_REFUSAL } from "../../../src/web/browser/cert-pass.js";
import { makeLeaf } from "../../helpers/certs.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { SessionQueue } from "../../../src/web/control/queue.js";
import { ToolSession } from "../../../src/web/control/tool-session.js";
import { CallQueue } from "../../../src/core/calls.js";
import { systemClock } from "../../../src/core/types.js";
import { cleanupEach, removeHome } from "../../helpers/cleanups.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";
import { waitFor } from "../../helpers/wait.js";
import { CdpPipe, TargetClaims } from "../../../src/web/browser/cdp-pipe.js";
import { ARM_CONFIRM_MS, ARM_GIVE_UP_MS, ARM_STALL_MS } from "../../../src/web/control/arm.js";
import { ATTACH_COMMAND_MS, BROWSER_AUTO_ATTACH, DEDICATED_GONE, dedicatedBrowserId, NETWORK_OWN, NO_HTTPS_FIRST, OVERRIDE_GONE, PipeBackend } from "../../../src/web/control/pipe-backend.js";
import { CommandTimeoutError, type BackendEvent } from "../../../src/web/control/types.js";

interface Cmd { id: number; method: string; params?: Record<string, unknown>; sessionId?: string; at: number }
const SILENT = Symbol("silent");

/** The browser end of a pipe, scripted: every command is recorded and answered ({} unless a handler says otherwise). */
class FakeBrowser {
  readonly cmds: Cmd[] = [];
  readonly pipe: CdpPipe;
  private readonly fromBrowser = new PassThrough();
  private readonly handlers = new Map<string, (c: Cmd) => unknown>();
  private n = 0;
  constructor() {
    const toBrowser = new PassThrough();
    let buf = "";
    toBrowser.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\0")) >= 0) {
        const c = { ...(JSON.parse(buf.slice(0, i)) as Omit<Cmd, "at">), at: Date.now() };
        buf = buf.slice(i + 1);
        this.cmds.push(c);
        const h = this.handlers.get(c.method);
        const r = h ? h(c) : this.default(c);
        if (r !== SILENT) this.send({ id: c.id, result: r });
      }
    });
    this.pipe = new CdpPipe(toBrowser, this.fromBrowser);
  }
  on(method: string, h: (c: Cmd) => unknown): this { this.handlers.set(method, h); return this; }
  event(method: string, params: unknown, sessionId?: string): void { this.send({ method, params, ...(sessionId ? { sessionId } : {}) }); }
  send(m: unknown): void { this.fromBrowser.write(`${JSON.stringify(m)}\0`); }
  /** The commands in order as "method@session" (session "-" for the browser level). */
  trail(): string[] { return this.cmds.map((c) => `${c.method}@${c.sessionId ?? "-"}`); }
  private default(c: Cmd): unknown {
    switch (c.method) {
      case "Target.createTarget": return { targetId: `T${++this.n}` };
      case "Target.attachToTarget": return { sessionId: `S-${String(c.params?.targetId)}` };
      case "Browser.getWindowForTarget": return { windowId: 70 + this.n, bounds: {} };
      case "Target.getTargets": return { targetInfos: [] };
      default: return {};
    }
  }
}

const VERSION = { product: "Chrome/158.0.8127.88", version: "158.0.8127.88", userAgent: "UA" };
const backends: PipeBackend[] = [];
afterEach(() => { while (backends.length) backends.pop()!.close(); });

async function open(): Promise<{ fb: FakeBrowser; b: PipeBackend; claims: TargetClaims; events: BackendEvent[] }> {
  const fb = new FakeBrowser();
  const claims = new TargetClaims();
  const b = await PipeBackend.open(fb.pipe, claims, { browserId: dedicatedBrowserId("/profile"), version: VERSION });
  backends.push(b);
  const events: BackendEvent[] = [];
  b.on((e) => events.push(e));
  return { fb, b, claims, events };
}
const until = async (ok: () => boolean, ms = 2_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 5)); }
};

describe("PipeBackend", () => {
  it("is the dedicated window: kind pipe, launch-flag pop-ups, no mute, no page hook, no user tabs, a stable id without the profile path", async () => {
    const { b, fb } = await open();
    expect(b).toMatchObject({ kind: "pipe", label: "dedicated window", caps: { mute: false, popups: "launch_flag", pageHook: false, userTabs: false } });
    expect(b.browserId).toMatch(/^dedicated:[0-9a-f]{12}$/);
    expect(b.browserId).toBe(dedicatedBrowserId("/profile"));
    expect(b.browserId).not.toContain("profile");
    expect(b.version()).toEqual(VERSION);
    // Following pop-ups: browser-level auto-attach that waits for the debugger.
    expect(fb.cmds.map((c) => [c.method, c.sessionId, c.params])).toEqual([
      ["Target.setDiscoverTargets", undefined, { discover: true }],
      ["Target.setAutoAttach", undefined, BROWSER_AUTO_ATTACH],
    ]);
    // The pop-up lists send nothing (the launch flag lets pop-ups through).
    const before = fb.cmds.length;
    await b.allowPopups(["*://example.com/*"]);
    await b.clearPopups([], { all: true });
    expect(fb.cmds.length).toBe(before);
  });

  it("createTab: createTarget (new window, background), attach (flatten), Page.enable within 400 ms, auto-attach, its certificate decisions, then navigate", async () => {
    const { b, fb, claims } = await open();
    fb.cmds.length = 0;
    const tab = await b.createTab({ url: "https://example.com/", newWindow: { focused: false } });
    expect(fb.trail()).toEqual([
      "Target.createTarget@-", "Target.attachToTarget@-", "Page.enable@S-T1", "Target.setAutoAttach@S-T1",
      "Security.enable@S-T1", "Security.setOverrideCertificateErrors@S-T1", "Network.enable@S-T1", "Browser.getWindowForTarget@-", "Page.navigate@S-T1",
    ]);
    const [create, attach, enable, auto, , override, network, , nav] = fb.cmds;
    expect(override!.params).toEqual({ override: true });
    // B1: the backend's own Network domain buffers no response bodies (a client's own enable sets its sizes again).
    expect(network!.params).toEqual(NETWORK_OWN);
    expect(create!.params).toEqual({ url: "about:blank", newWindow: true, background: true, focus: false });
    expect(attach!.params).toEqual({ targetId: "T1", flatten: true });
    expect(enable!.at - attach!.at).toBeLessThan(ARM_STALL_MS);
    expect(auto!.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(nav!.params).toEqual({ url: "https://example.com/" });
    expect(tab).toMatchObject({ tabId: 1, targetId: "T1", url: "https://example.com/", windowId: 71, armed: { targetId: "T1", armed: true } });
    expect(claims.has("T1")).toBe(true);
    // A later tab of the session gets a window of its own (createTarget has no parameter for a given window: Task 20 ruling).
    fb.cmds.length = 0;
    const second = await b.createTab({ url: "https://example.com/2", windowId: 71 });
    expect(fb.cmds[0]!.params).toMatchObject({ newWindow: true, background: true });
    expect(second.tabId).toBe(2);
  });

  it("send with timeoutMs races the answer: past it only that command fails (CommandTimeoutError); a later command answers (P20)", async () => {
    const { b, fb } = await open();
    const tab = await b.createTab({ url: "https://example.com/" });
    fb.on("Page.captureScreenshot", () => SILENT);
    const t0 = Date.now();
    const e = await b.send(tab.tabId, undefined, "Page.captureScreenshot", {}, { timeoutMs: 80 }).catch((x: unknown) => x);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(70);
    expect(e).toBeInstanceOf(CommandTimeoutError);
    expect(e).toMatchObject({ cause: "unreachable", message: `the browser did not answer Page.captureScreenshot within 80 ms (tab ${tab.tabId})` });
    fb.on("Runtime.evaluate", () => ({ result: { value: 2 } }));
    expect(await b.send(tab.tabId, undefined, "Runtime.evaluate", { expression: "2" }, { timeoutMs: 1_000 })).toEqual({ result: { value: 2 } });
  });

  it("send's onAnswer runs as the answer is read, before an event the browser sent after it is heard, and once (Task 27)", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "https://example.com/" });
    const order: string[] = [];
    b.on((e) => { if (e.kind === "cdp" && e.method === "Runtime.executionContextCreated") order.push("event"); });
    // One write: the answer, then the event (the browser's own order), as one read of the pipe.
    fb.on("Page.getFrameTree", (c) => {
      fb.send({ id: c.id, result: { frameTree: { frame: { id: "F" } } } });
      fb.event("Runtime.executionContextCreated", { context: { id: 1, auxData: { isDefault: true, frameId: "F" } } }, c.sessionId);
      return SILENT;
    });
    const sent = b.send(tab.tabId, undefined, "Page.getFrameTree", {}, { onAnswer: () => order.push("answer") });
    await sent;
    await until(() => order.includes("event"));
    expect(order).toEqual(["answer", "event"]);
    expect(events.some((e) => e.kind === "cdp" && e.method === "Runtime.executionContextCreated")).toBe(true);
    // An error answer arrives too; a timeout does not.
    fb.on("DOM.getDocument", (c) => { fb.send({ id: c.id, error: { code: -32000, message: "nope" } }); return SILENT; });
    let errs = 0;
    await b.send(tab.tabId, undefined, "DOM.getDocument", {}, { onAnswer: () => { errs++; } }).catch(() => undefined);
    expect(errs).toBe(1);
    fb.on("Page.captureScreenshot", () => SILENT);
    let late = 0;
    await b.send(tab.tabId, undefined, "Page.captureScreenshot", {}, { timeoutMs: 50, onAnswer: () => { late++; } }).catch(() => undefined);
    expect(late).toBe(0);
  });

  it("arming stalls (Page.enable silent, the browser answers its heartbeat, G3): the tab is unanswered at the give-up bound, its session let go, and it is still sent to the address", async () => {
    const { b, fb } = await open();
    fb.on("Page.enable", () => SILENT);
    const t0 = Date.now();
    const tab = await b.createTab({ url: "https://example.com/" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(ARM_GIVE_UP_MS - 20);
    // The heartbeat is browser-level: no renderer answers it.
    expect(fb.trail()).toContain("Browser.getVersion@-");
    expect(tab.armed).toEqual({ targetId: "T1", blocked: { unanswered: true } });
    expect(fb.trail()).not.toContain("Target.setAutoAttach@S-T1");
    expect(fb.cmds.some((c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === "S-T1")).toBe(true);
    expect(fb.cmds.some((c) => c.method === "Page.navigate" && c.params?.url === "https://example.com/")).toBe(true);
  });

  it("an attach never hangs: a certificate command the tab does not answer fails the attach unattachable after ATTACH_COMMAND_MS, and its session is let go (GF round 1)", async () => {
    const { b, fb } = await open();
    fb.on("Security.enable", () => SILENT);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const made = b.createTab({ url: "https://example.com/" }).catch((e: unknown) => e);
      await vi.waitFor(() => expect(fb.trail()).toContain("Security.enable@S-T1"));
      await vi.advanceTimersByTimeAsync(ATTACH_COMMAND_MS);
      expect(await made).toMatchObject({ cause: "unattachable" });
    } finally {
      vi.useRealTimers();
    }
    await until(() => fb.cmds.some((c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === "S-T1"));
  });

  it("a failed attach still ends when the browser does not answer the let-go commands either: each is bounded by ATTACH_COMMAND_MS", async () => {
    const { b, fb } = await open();
    fb.on("Security.enable", () => SILENT);
    fb.on("Security.setOverrideCertificateErrors", (c) => (c.params?.override === false ? SILENT : {}));
    fb.on("Target.detachFromTarget", () => SILENT);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const made = b.createTab({ url: "https://example.com/" }).catch((e: unknown) => e);
      await vi.waitFor(() => expect(fb.trail()).toContain("Security.enable@S-T1"));
      await vi.advanceTimersByTimeAsync(ATTACH_COMMAND_MS);
      await vi.waitFor(() => expect(fb.cmds.some((c) => c.method === "Security.setOverrideCertificateErrors" && c.params?.override === false)).toBe(true));
      await vi.advanceTimersByTimeAsync(ATTACH_COMMAND_MS);
      await vi.waitFor(() => expect(fb.cmds.some((c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === "S-T1")).toBe(true));
      await vi.advanceTimersByTimeAsync(ATTACH_COMMAND_MS);
      expect(await made).toMatchObject({ cause: "unattachable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("createTab with attach false is refused: the dedicated window has no tab without the debugger", async () => {
    const { b } = await open();
    await expect(b.createTab({ url: "https://example.com/", attach: false })).rejects.toMatchObject({ cause: "bad_request", message: "the dedicated window has no tab without the debugger" });
  });

  it("Page.enable and the heartbeat both silent: the tab is blocked as unanswered (never armed), its session let go (GF round 1)", async () => {
    const { b, fb } = await open();
    fb.on("Page.enable", () => SILENT);
    fb.on("Browser.getVersion", () => SILENT);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let tab: Awaited<ReturnType<typeof b.createTab>> | undefined;
    try {
      const made = b.createTab({ url: "https://example.com/" }).then((t) => { tab = t; });
      await vi.waitFor(() => expect(fb.trail()).toContain("Page.enable@S-T1"));
      await vi.advanceTimersByTimeAsync(ARM_GIVE_UP_MS);
      await vi.waitFor(() => expect(tab).toBeDefined());
      await made;
    } finally {
      vi.useRealTimers();
    }
    expect(tab!.armed).toEqual({ targetId: "T1", blocked: { unanswered: true } });
    expect(fb.trail()).not.toContain("Target.setAutoAttach@S-T1");
    expect(fb.trail()).not.toContain("Security.enable@S-T1");
  });

  it("a renderer slow under load (Page.enable answered after the stall) arms the tab, not blocked (G3)", async () => {
    const { b, fb } = await open();
    fb.on("Page.enable", (c) => { setTimeout(() => fb.send({ id: c.id, result: {} }), ARM_STALL_MS + 400); return SILENT; });
    const tab = await b.createTab({ url: "https://example.com/" });
    expect(tab.armed).toEqual({ targetId: "T1", armed: true });
    expect(fb.trail()).toContain("Target.setAutoAttach@S-T1");
    expect(fb.trail()).not.toContain("Browser.getVersion@-");
  });

  it("a pop-up with an owned opener is armed before it runs and reported as tab created; any other target is run and let go", async () => {
    const { b, fb, events, claims } = await open();
    await b.createTab({ url: "https://example.com/" });
    fb.cmds.length = 0;
    fb.event("Target.attachedToTarget", { sessionId: "P1", targetInfo: { targetId: "T9", type: "page", url: "https://example.com/pop", title: "", openerId: "T1" }, waitingForDebugger: true });
    await until(() => events.some((e) => e.kind === "tab"));
    const created = events.find((e) => e.kind === "tab");
    expect(created).toMatchObject({ kind: "tab", what: "created", tab: { tabId: 2, targetId: "T9", openerTabId: 1, url: "https://example.com/pop" }, armed: { targetId: "T9", armed: true } });
    // Its certificate decisions come before the run command (one session keeps its order).
    expect(fb.trail().slice(0, 6)).toEqual(["Security.enable@P1", "Security.setOverrideCertificateErrors@P1", "Network.enable@P1", "Page.enable@P1", "Target.setAutoAttach@P1", "Runtime.runIfWaitingForDebugger@P1"]);
    expect(claims.has("T9")).toBe(true);
    // Its events are the new tab's root events.
    fb.event("Page.javascriptDialogOpening", { type: "alert", message: "hi", url: "https://example.com/pop" }, "P1");
    await until(() => events.some((e) => e.kind === "cdp" && e.method === "Page.javascriptDialogOpening"));
    expect(events.find((e) => e.kind === "cdp")).toMatchObject({ kind: "cdp", tabId: 2, method: "Page.javascriptDialogOpening" });
    expect((events.find((e) => e.kind === "cdp") as { sessionId?: string }).sessionId).toBeUndefined();

    // A read's tab (no owned opener): it runs and the backend lets go of it.
    fb.cmds.length = 0;
    fb.event("Target.attachedToTarget", { sessionId: "R1", targetInfo: { targetId: "R", type: "page", url: "about:blank", title: "" }, waitingForDebugger: true });
    await until(() => fb.cmds.length >= 2);
    expect(fb.cmds.map((c) => [c.method, c.sessionId, c.params])).toEqual([
      ["Runtime.runIfWaitingForDebugger", "R1", undefined],
      ["Target.detachFromTarget", undefined, { sessionId: "R1" }],
    ]);
    expect(events.filter((e) => e.kind === "tab")).toHaveLength(1);
  });

  it("a new window that answers nothing until it is run (a process of its own) is armed, not taken for one with a dialog", async () => {
    const { b, fb, events } = await open();
    await b.createTab({ url: "https://example.com/" });
    const held: Cmd[] = [];
    let ran = false;
    const later = (c: Cmd): unknown => { if (c.sessionId !== "P1" || ran) return {}; held.push(c); return SILENT; };
    for (const m of ["Security.enable", "Security.setOverrideCertificateErrors", "Network.enable", "Page.enable", "Target.setAutoAttach"]) fb.on(m, later);
    // Run, it answers what was asked before, slower than a frame does.
    fb.on("Runtime.runIfWaitingForDebugger", () => { setTimeout(() => { ran = true; for (const c of held) fb.send({ id: c.id, result: {} }); }, ARM_STALL_MS + 100); return {}; });
    fb.event("Target.attachedToTarget", { sessionId: "P1", targetInfo: { targetId: "T9", type: "page", url: "https://example.com/pop", title: "", openerId: "T1" }, waitingForDebugger: true });
    await until(() => events.some((e) => e.kind === "tab"));
    expect(events.find((e) => e.kind === "tab")).toMatchObject({ what: "created", armed: { targetId: "T9", armed: true } });
  });

  it("a new window that stays silent is reported blocked as unanswered, so it is looked at again", async () => {
    const { b, fb, events } = await open();
    await b.createTab({ url: "https://example.com/" });
    fb.on("Page.enable", (c) => (c.sessionId === "P1" ? SILENT : {}));
    fb.event("Target.attachedToTarget", { sessionId: "P1", targetInfo: { targetId: "T9", type: "page", url: "https://example.com/pop", title: "", openerId: "T1" }, waitingForDebugger: true });
    await until(() => events.some((e) => e.kind === "tab"), ARM_CONFIRM_MS + 2000);
    expect(events.find((e) => e.kind === "tab")).toMatchObject({ armed: { blocked: { unanswered: true } } });
  });

  it("child sessions of a tab: armed, run, and their events carry their sessionId; the tab's close is told as removed", async () => {
    const { b, fb, events, claims } = await open();
    await b.createTab({ url: "https://example.com/" });
    fb.cmds.length = 0;
    fb.event("Target.attachedToTarget", { sessionId: "C1", targetInfo: { targetId: "F1", type: "iframe", url: "https://other.example/" }, waitingForDebugger: true }, "S-T1");
    await until(() => fb.trail().includes("Runtime.runIfWaitingForDebugger@C1"));
    fb.event("Page.frameNavigated", { frame: { id: "F1", url: "https://other.example/" } }, "C1");
    await until(() => events.some((e) => e.kind === "cdp" && e.method === "Page.frameNavigated"));
    expect(events.filter((e) => e.kind === "cdp").map((e) => [e.tabId, (e as { sessionId?: string }).sessionId, (e as { method: string }).method])).toEqual([
      [1, undefined, "Target.attachedToTarget"], [1, "C1", "Page.frameNavigated"],
    ]);
    await b.send(1, "C1", "Runtime.evaluate", { expression: "1" });
    expect(fb.cmds.at(-1)).toMatchObject({ method: "Runtime.evaluate", sessionId: "C1" });
    await expect(b.send(1, "nope", "Runtime.evaluate")).rejects.toMatchObject({ code: -32001 });
    fb.event("Target.targetDestroyed", { targetId: "T1" });
    await until(() => events.some((e) => e.kind === "tab" && e.what === "removed"));
    expect(claims.has("T1")).toBe(false);
  });

  it("snapshot (B2 Task 18): an isolated world in each frame, on the main session and on each cross-process child; the context id is in the answer", async () => {
    const { b, fb } = await open();
    await b.createTab({ url: "https://example.com/" });
    fb.event("Target.attachedToTarget", { sessionId: "C1", targetInfo: { targetId: "FO", type: "iframe", url: "https://other.example/" }, waitingForDebugger: false }, "S-T1");
    fb.event("Target.attachedToTarget", { sessionId: "W1", targetInfo: { targetId: "WK", type: "worker", url: "https://example.com/w.js" }, waitingForDebugger: false }, "S-T1");
    await until(() => fb.trail().includes("Target.attachedToTarget@S-T1") || true);
    await new Promise((r) => setTimeout(r, 30));
    const snap = (url: string, html: string): object => ({ url, html, shadowRoots: 0, title: "", contentType: "text/html", text: html, status: 200, images: 0 });
    // The page's tree lists the cross-process frame too; the child's own tree names it; a worker has no Page domain.
    fb.on("Page.getFrameTree", (c) => {
      if (c.sessionId === "C1") return { frameTree: { frame: { id: "FO" }, childFrames: [] } };
      if (c.sessionId === "W1") return {};   // no frame tree: a worker has no Page domain
      return { frameTree: { frame: { id: "MAIN" }, childFrames: [{ frame: { id: "LOCAL" } }, { frame: { id: "FO" } }] } };
    });
    let ctx = 100;
    fb.on("Page.createIsolatedWorld", () => ({ executionContextId: ++ctx }));
    fb.on("Runtime.evaluate", (c) => {
      const p = c.params as { contextId: number; expression: string };
      return { result: { value: snap(`https://example.com/ctx${p.contextId}`, `<p>c${p.contextId}</p>`) } };
    });
    fb.cmds.length = 0;
    const r = await b.snapshot(1);
    expect(r.main.url).toBe("https://example.com/ctx101");
    expect(r.frames.map((f) => f.url)).toEqual(["https://example.com/ctx102", "https://example.com/ctx103"]);
    const worlds = fb.cmds.filter((c) => c.method === "Page.createIsolatedWorld").map((c) => [c.sessionId, (c.params as { frameId: string }).frameId]);
    expect(worlds).toEqual([["S-T1", "MAIN"], ["S-T1", "LOCAL"], ["C1", "FO"]]);
    const evals = fb.cmds.filter((c) => c.method === "Runtime.evaluate").map((c) => [c.sessionId, (c.params as { contextId: number }).contextId]);
    expect(evals).toEqual([["S-T1", 101], ["S-T1", 102], ["C1", 103]]);
    const expression = (fb.cmds.find((c) => c.method === "Runtime.evaluate")!.params as { expression: string }).expression;
    expect(expression).toMatch(/^\(function snapshot\(/);
    expect(expression).toContain("-hidden");
  });

  it("a quiet snapshot (B4 Task 7) reads the main frame with a context-less Runtime.evaluate: no isolated world, no frames", async () => {
    const { b, fb } = await open();
    await b.createTab({ url: "https://example.com/" });
    fb.on("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN" }, childFrames: [{ frame: { id: "LOCAL" } }] } }));
    fb.on("Runtime.evaluate", () => ({ result: { value: { url: "https://example.com/", html: "<p>x</p>", shadowRoots: 0, title: "", contentType: "text/html", text: "x", status: 200, images: 0 } } }));
    fb.cmds.length = 0;
    const r = await b.snapshot(1, { quiet: true });
    expect(r.main.url).toBe("https://example.com/");
    expect(r.frames).toEqual([]);
    expect(fb.cmds.filter((c) => c.method === "Page.createIsolatedWorld")).toEqual([]);
    const evals = fb.cmds.filter((c) => c.method === "Runtime.evaluate");
    expect(evals).toHaveLength(1);
    expect(evals[0]!.params).not.toHaveProperty("contextId");
  });

  it("C2: a tab session's child is kept only when it is an auto-attached frame or worker of the tab; any other attach is let go at once and never told", async () => {
    const { b, fb, events } = await open();
    await b.createTab({ url: "https://example.com/" });
    await b.createTab({ url: "https://example.com/2" });
    fb.cmds.length = 0;
    events.length = 0;
    // Another tab of the browser (a read's, another session's, even one that waits), the browser's own target and a service
    // worker (shared by every tab of its site): none of them is a frame or a worker of the tab.
    const foreign = [
      { sessionId: "X1", targetInfo: { targetId: "T9", type: "page", url: "https://read.example/" }, waitingForDebugger: false },
      { sessionId: "X2", targetInfo: { targetId: "T2", type: "page", url: "https://example.com/2" }, waitingForDebugger: true },
      { sessionId: "X3", targetInfo: { targetId: "B", type: "browser", url: "" }, waitingForDebugger: false },
      { sessionId: "X4", targetInfo: { targetId: "SW", type: "service_worker", url: "https://example.com/sw.js" }, waitingForDebugger: true },
    ];
    for (const p of foreign) fb.event("Target.attachedToTarget", p, "S-T1");
    await until(() => ["X1", "X2", "X3", "X4"].every((x) => fb.cmds.some((c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === x)));
    // Each is detached on the tab's session that reported it; a waiting one is run first so it does not hang.
    expect(fb.cmds.filter((c) => c.method === "Target.detachFromTarget").map((c) => `${String(c.params?.sessionId)}@${c.sessionId}`).sort()).toEqual(["X1@S-T1", "X2@S-T1", "X3@S-T1", "X4@S-T1"]);
    expect(fb.trail().filter((t) => t.startsWith("Runtime.runIfWaitingForDebugger"))).toEqual(["Runtime.runIfWaitingForDebugger@X2", "Runtime.runIfWaitingForDebugger@X4"]);
    expect(fb.trail().some((t) => t.startsWith("Page.enable@X"))).toBe(false);
    expect(events).toEqual([]);
    for (const x of ["X1", "X2", "X3", "X4"]) await expect(b.send(1, x, "Runtime.evaluate", { expression: "1" })).rejects.toMatchObject({ code: -32001 });
    // The tab's own reach past it is refused at the backend too (the relay refuses it first for every backend).
    for (const m of ["Target.attachToTarget", "Target.getTargets", "Target.attachToBrowserTarget", "Target.setDiscoverTargets", "Browser.close", "Browser.setPermission"]) {
      await expect(b.send(1, undefined, m, { targetId: "T9" }), m).rejects.toMatchObject({ code: -32000 });
      await expect(b.send(1, "C1", m, {}), m).rejects.toBeDefined();
    }
    expect(fb.cmds.some((c) => c.method === "Target.attachToTarget" && c.sessionId !== undefined)).toBe(false);
    // A worker the tab's auto-attach reported is the tab's child.
    fb.event("Target.attachedToTarget", { sessionId: "W1", targetInfo: { targetId: "WK", type: "worker", url: "https://example.com/w.js" }, waitingForDebugger: true }, "S-T1");
    await until(() => events.some((e) => e.kind === "cdp" && e.method === "Target.attachedToTarget"));
    await b.send(1, "W1", "Runtime.evaluate", { expression: "w" });
    expect(fb.cmds.filter((c) => c.method === "Runtime.evaluate").at(-1)).toMatchObject({ sessionId: "W1", params: { expression: "w" } });
  });

  /**
   * A browser whose https hosts have certificate errors (`bad`: host → Chrome's errorType): a navigation there raises
   * Security.certificateError in the tab's session and is answered only once the backend decided (continue: it loads;
   * cancel: ERR_ABORTED, as Chrome 158 does with the override on).
   */
  function certBrowser(fb: FakeBrowser, bad: Record<string, string>, redirects: Record<string, string> = {}): { decided: string[] } {
    const decided: string[] = [];
    const waiting = new Map<number, Cmd>();
    let n = 0;
    fb.on("Page.navigate", (c) => {
      // A server redirect: the request that fails is the target's.
      // Chrome's request addresses carry no fragment (Network.Request.url; the certificate error's requestURL likewise).
      const url = (redirects[String(c.params?.url)] ?? String(c.params?.url)).split("#")[0]!;
      const type = bad[new URL(url).hostname];
      if (type === undefined) return { frameId: "F" };
      // The daemon's own document request, then its redirect under the same requestId, as Chrome tells them on the tab's
      // session (measured: the certificate error names the redirect's address).
      const frameId = String(c.sessionId).slice(2);
      fb.event("Network.requestWillBeSent", { requestId: `R${c.id}`, loaderId: `R${c.id}`, type: "Document", frameId, request: { url: String(c.params?.url).split("#")[0] } }, c.sessionId);
      if (url !== String(c.params?.url).split("#")[0]) {
        fb.event("Network.requestWillBeSent", { requestId: `R${c.id}`, loaderId: `R${c.id}`, type: "Document", frameId, request: { url }, redirectResponse: { status: 302, url: String(c.params?.url) } }, c.sessionId);
      }
      const eventId = ++n;
      waiting.set(eventId, c);
      fb.event("Security.certificateError", { eventId, errorType: type, requestURL: url }, c.sessionId);
      return SILENT;
    });
    fb.on("Security.handleCertificateError", (c) => {
      const nav = waiting.get(c.params?.eventId as number);
      if (!nav) return {};   // an error the test raised by itself (no navigation waits on it)
      waiting.delete(c.params?.eventId as number);
      const target = redirects[String(nav.params?.url)] ?? String(nav.params?.url);
      decided.push(`${new URL(target).hostname} ${String(c.params?.action)}`);
      fb.send({ id: nav.id, result: c.params?.action === "continue" ? { frameId: "F" } : { frameId: "F", errorText: "net::ERR_ABORTED" } });
      return {};
    });
    return { decided };
  }

  it("a passable certificate is passed for that host in that tab's session only (I2); every later error of another host, an HSTS host or an unpassable code is cancelled and reported; released → the allowance ends", async () => {
    const { b, fb, events } = await open();
    const { decided } = certBrowser(fb, { "bad.example": "ERR_CERT_AUTHORITY_INVALID", "other.example": "ERR_CERT_AUTHORITY_INVALID", "hsts.example": "ERR_CERT_DATE_INVALID" });
    const fine = await b.createTab({ url: "https://fine.example/" });   // another tab: keeps its certificate errors
    const tab = await b.createTab({ url: "https://bad.example/" });
    // Told once the tab is in the caller's hands (a new tab's first navigation reports come later, as the extension's do).
    expect(events.some((e) => e.kind === "nav_error")).toBe(false);
    await until(() => events.some((e) => e.kind === "warning"));
    // Cancelled, and told as the warning it is (the code the browser named, not ERR_ABORTED).
    expect(events.filter((e) => e.kind === "nav_error" || e.kind === "warning")).toEqual([
      { kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://bad.example/", error: "net::ERR_CERT_AUTHORITY_INVALID" },
      { kind: "warning", tabId: tab.tabId, type: "certificate", cert: "untrusted", host: "bad.example", title: "", url: "https://bad.example/", redirects: [] },
    ]);
    expect(decided).toEqual(["bad.example cancel"]);
    events.length = 0;
    expect(await b.passWarning(tab.tabId, "certificate", "bad.example")).toEqual({ passed: true });
    expect(decided).toEqual(["bad.example cancel", "bad.example continue"]);
    // No blanket setting: nothing but the decisions of that tab's session.
    expect(fb.cmds.some((c) => c.method === "Security.setIgnoreCertificateErrors")).toBe(false);
    expect(fb.cmds.filter((c) => c.method === "Security.handleCertificateError").every((c) => c.sessionId === "S-T2")).toBe(true);
    // After the pass: another host, an HSTS host (never passed by the passer, so never allowed) and the passed host with an
    // unpassable code are all cancelled and reported.
    await b.updateTab(tab.tabId, { url: "https://other.example/" });
    await b.updateTab(tab.tabId, { url: "https://hsts.example/" });
    fb.event("Security.certificateError", { eventId: 99, errorType: "ERR_CERT_REVOKED", requestURL: "https://bad.example/late" }, "S-T2");
    await until(() => fb.cmds.some((c) => c.method === "Security.handleCertificateError" && c.params?.eventId === 99));
    expect(fb.cmds.find((c) => c.params?.eventId === 99)!.params).toEqual({ eventId: 99, action: "cancel" });
    expect(decided.slice(2)).toEqual(["other.example cancel", "hsts.example cancel"]);
    expect(events.filter((e) => e.kind === "nav_error").map((e) => (e as { error: string }).error)).toEqual(["net::ERR_CERT_AUTHORITY_INVALID", "net::ERR_CERT_DATE_INVALID"]);
    // The passed host's passable error still goes through in that tab, and never in the other one.
    await b.updateTab(tab.tabId, { url: "https://bad.example/again" });
    expect(decided.at(-1)).toBe("bad.example continue");
    await b.updateTab(fine.tabId, { url: "https://bad.example/" });
    expect(decided.at(-1)).toBe("bad.example cancel");
    // HTTPS-First never shows in the dedicated window, and another host's warning is not this navigation's.
    expect(await b.passWarning(tab.tabId, "https_first", "bad.example")).toEqual({ passed: false, why: NO_HTTPS_FIRST });
    expect((await b.passWarning(tab.tabId, "certificate", "elsewhere.example")).passed).toBe(false);
    fb.cmds.length = 0;
    await b.detach(tab.tabId);
    expect(fb.cmds.map((c) => [c.method, c.sessionId, c.params])).toEqual([
      ["Security.setOverrideCertificateErrors", "S-T2", { override: false }],
      ["Target.detachFromTarget", undefined, { sessionId: "S-T2" }],
    ]);
    // Attached again, the tab has no allowance left.
    await b.updateTab(tab.tabId, { url: "https://bad.example/" });
    expect(decided.at(-1)).toBe("bad.example cancel");
  });

  it("a server redirect to a host with a passable certificate error: reported with the target's address and the host among redirects, and passable for that host only", async () => {
    const { b, fb, events } = await open();
    const { decided } = certBrowser(fb, { "intranet.example": "ERR_CERT_AUTHORITY_INVALID" }, { "http://short.example/go": "https://intranet.example/app" });
    const tab = await b.createTab({ url: "http://short.example/go" });
    await until(() => events.some((e) => e.kind === "warning"));
    expect(events.filter((e) => e.kind === "nav_error" || e.kind === "warning")).toEqual([
      // The address the error was for, not the one asked for (the agent sees the right host).
      { kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://intranet.example/app", error: "net::ERR_CERT_AUTHORITY_INVALID" },
      { kind: "warning", tabId: tab.tabId, type: "certificate", cert: "untrusted", host: "intranet.example", title: "", url: "http://short.example/go", redirects: ["intranet.example"] },
    ]);
    expect((await b.passWarning(tab.tabId, "certificate", "elsewhere.example")).passed).toBe(false);
    expect(await b.passWarning(tab.tabId, "certificate", "intranet.example")).toEqual({ passed: true });
    expect(decided).toEqual(["intranet.example cancel", "intranet.example continue"]);
  });

  it("B2: a page-script navigation that is itself server-redirected during a daemon navigation does not enter the chain (it is keyed by the daemon's own document request)", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    fb.on("Page.navigate", (c) => {
      // The daemon's request, then the outgoing page's own navigation (another request) redirected to a bad host.
      fb.event("Network.requestWillBeSent", { requestId: "D1", loaderId: "D1", type: "Document", frameId: "T1", request: { url: "https://site.example/" } }, c.sessionId);
      fb.event("Network.requestWillBeSent", { requestId: "P1", loaderId: "P1", type: "Document", frameId: "T1", request: { url: "http://x.example/" } }, c.sessionId);
      fb.event("Network.requestWillBeSent", { requestId: "P1", loaderId: "P1", type: "Document", frameId: "T1", request: { url: "https://bad.example/" }, redirectResponse: { status: 302, url: "http://x.example/" } }, c.sessionId);
      fb.event("Security.certificateError", { eventId: 71, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://bad.example/" }, c.sessionId);
      setTimeout(() => fb.send({ id: c.id, result: { frameId: "F", errorText: "net::ERR_ABORTED" } }), 20);
      return SILENT;
    });
    events.length = 0;
    await b.updateTab(tab.tabId, { url: "https://site.example/" });
    expect(events.some((e) => e.kind === "warning")).toBe(false);
    expect((await b.passWarning(tab.tabId, "certificate", "bad.example")).passed).toBe(false);
  });

  it("B3: addresses are matched without their fragments on both sides (a hash-routed page of a self-signed host)", async () => {
    const { b, fb, events } = await open();
    const { decided } = certBrowser(fb, { "admin.example": "ERR_CERT_AUTHORITY_INVALID" }, { "http://go.example/#/start": "https://admin.example/app" });
    const tab = await b.createTab({ url: "https://admin.example/#/dashboard" });
    await until(() => events.some((e) => e.kind === "warning"));
    expect(events.filter((e) => e.kind === "warning")).toMatchObject([{ host: "admin.example", url: "https://admin.example/#/dashboard", redirects: [] }]);
    events.length = 0;
    // A redirect chain entry has no fragment; the daemon's address has one.
    await b.updateTab(tab.tabId, { url: "http://go.example/#/start" });
    expect(events.filter((e) => e.kind === "warning")).toMatchObject([{ host: "admin.example", redirects: ["admin.example"] }]);
    expect(decided.every((d) => d.endsWith("cancel"))).toBe(true);
  });

  it("navigate prefers the cancel of its own host, maps another host's only on ERR_ABORTED, and a non-certificate failure keeps its own error", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    // A stray subresource cancel of another host first, then the navigation's own host fails on its certificate.
    fb.on("Page.navigate", (c) => {
      const url = String(c.params?.url);
      if (url === "https://own.example/") {
        fb.event("Security.certificateError", { eventId: 41, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://cdn.example/x.js" }, c.sessionId);
        fb.event("Security.certificateError", { eventId: 42, errorType: "ERR_CERT_DATE_INVALID", requestURL: url }, c.sessionId);
        setTimeout(() => fb.send({ id: c.id, result: { frameId: "F", errorText: "net::ERR_ABORTED" } }), 20);
        return SILENT;
      }
      if (url === "https://gone.example/") {
        fb.event("Security.certificateError", { eventId: 43, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://cdn.example/y.js" }, c.sessionId);
        setTimeout(() => fb.send({ id: c.id, result: { frameId: "F", errorText: "net::ERR_NAME_NOT_RESOLVED" } }), 20);
        return SILENT;
      }
      return { frameId: "F" };
    });
    events.length = 0;
    await b.updateTab(tab.tabId, { url: "https://own.example/" });
    expect(events.filter((e) => e.kind === "nav_error" || e.kind === "warning")).toEqual([
      { kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://own.example/", error: "net::ERR_CERT_DATE_INVALID" },
      { kind: "warning", tabId: tab.tabId, type: "certificate", cert: "expired", host: "own.example", title: "", url: "https://own.example/", redirects: [] },
    ]);
    events.length = 0;
    await b.updateTab(tab.tabId, { url: "https://gone.example/" });
    expect(events.filter((e) => e.kind === "nav_error" || e.kind === "warning")).toEqual([
      { kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://gone.example/", error: "net::ERR_NAME_NOT_RESOLVED" },
    ]);
  });

  it("N2: a stray subresource of another host cancelled during a daemon navigation that aborts gets no allowance and no warning", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    fb.on("Page.navigate", (c) => {
      // A late request of the outgoing page fails on its certificate; the navigation itself aborts (a 204, a download...).
      fb.event("Security.certificateError", { eventId: 61, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://poll.example/x" }, c.sessionId);
      setTimeout(() => fb.send({ id: c.id, result: { frameId: "F", errorText: "net::ERR_ABORTED" } }), 20);
      return SILENT;
    });
    events.length = 0;
    await b.updateTab(tab.tabId, { url: "https://site.example/" });
    expect(events.filter((e) => e.kind === "nav_error" || e.kind === "warning")).toEqual([
      { kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://site.example/", error: "net::ERR_ABORTED" },
    ]);
    expect((await b.passWarning(tab.tabId, "certificate", "poll.example")).passed).toBe(false);
  });

  it("N2: a page-script navigation to another host during a daemon navigation is not a redirect: never offered for passing (otherSite)", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    fb.on("Page.navigate", (c) => {
      // The page navigates itself (a new document request of the main frame, no redirect answer), and that fails.
      fb.event("Network.requestWillBeSent", { requestId: "R2", loaderId: "L2", type: "Document", frameId: "T1", request: { url: "https://script.example/" } }, c.sessionId);
      fb.event("Security.certificateError", { eventId: 62, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://script.example/" }, c.sessionId);
      setTimeout(() => fb.send({ id: c.id, result: { frameId: "F", errorText: "net::ERR_ABORTED" } }), 20);
      return SILENT;
    });
    events.length = 0;
    await b.updateTab(tab.tabId, { url: "https://site.example/" });
    expect(events.some((e) => e.kind === "warning")).toBe(false);
    expect((await b.passWarning(tab.tabId, "certificate", "script.example")).passed).toBe(false);
    // The backend's own Network domain is not passed on (no client turned it on).
    expect(events.some((e) => e.kind === "cdp" && e.method.startsWith("Network."))).toBe(false);
  });

  it("the root's Network domain: a client's enable passes its events on, its disable is noted and never turns the backend's off", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    fb.event("Network.loadingFinished", { requestId: "A" }, "S-T1");
    await b.send(tab.tabId, undefined, "Network.enable", {});
    fb.event("Network.loadingFinished", { requestId: "B" }, "S-T1");
    const n = fb.cmds.length;
    expect(await b.send(tab.tabId, undefined, "Network.disable", {})).toEqual({});
    expect(fb.cmds.length).toBe(n);   // not sent
    fb.event("Network.loadingFinished", { requestId: "C" }, "S-T1");
    await until(() => fb.trail().length > 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.kind === "cdp" && e.method === "Network.loadingFinished").map((e) => ((e as { params: { requestId: string } }).params.requestId))).toEqual(["B"]);
  });

  it("B4: a client's Network enable ends with the tab's root session (released, or detached by the browser): a later attach passes no Network events", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    await b.send(tab.tabId, undefined, "Network.enable", {});
    await b.detach(tab.tabId);
    await b.attach(tab.tabId);
    fb.event("Network.loadingFinished", { requestId: "A" }, "S-T1");
    await b.send(tab.tabId, undefined, "Network.enable", {});
    fb.event("Target.detachedFromTarget", { sessionId: "S-T1", targetId: "T1" });
    await new Promise((r) => setTimeout(r, 20));
    await b.attach(tab.tabId);
    fb.event("Network.loadingFinished", { requestId: "B" }, "S-T1");
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.kind === "cdp" && e.method === "Network.loadingFinished")).toEqual([]);
  });

  it("a client's own certificate commands are refused (the backend decides): nothing reaches the browser", async () => {
    const { b, fb } = await open();
    await b.createTab({ url: "about:blank" });
    const n = fb.cmds.length;
    for (const method of ["Security.setIgnoreCertificateErrors", "Security.setOverrideCertificateErrors", "Security.handleCertificateError", "Security.disable"]) {
      await expect(b.send(1, undefined, method, {})).rejects.toMatchObject({ code: -32000, data: { cause: "blocked_by_policy" } });
    }
    expect(fb.cmds.length).toBe(n);
  });

  it("a Chrome without Security.setOverrideCertificateErrors (-32601): logged once for the browser, tabs still attach, every certificate warning is left to Chrome (not passed, with why), and setIgnoreCertificateErrors is never sent", async () => {
    const fb = new FakeBrowser();
    fb.on("Security.setOverrideCertificateErrors", (c) => {
      fb.send({ id: c.id, error: { code: -32601, message: "'Security.setOverrideCertificateErrors' wasn't found" }, ...(c.sessionId ? { sessionId: c.sessionId } : {}) });
      return SILENT;
    });
    // Without the override Chrome shows its own interstitial: the navigation answers the certificate error itself.
    fb.on("Page.navigate", (c) => (String(c.params?.url).startsWith("https://bad.example") ? { frameId: "F", errorText: "net::ERR_CERT_AUTHORITY_INVALID" } : { frameId: "F" }));
    const claims = new TargetClaims();
    const warned: string[] = [];
    const log = { warn: (m: string) => warned.push(m) };
    const tabIds = { next: 1 };
    const b = await PipeBackend.open(fb.pipe, claims, { browserId: "dedicated:x", version: VERSION, log, tabIds });
    backends.push(b);
    const events: BackendEvent[] = [];
    b.on((e) => events.push(e));
    expect(b.passesOff()).toBeUndefined();
    const tab = await b.createTab({ url: "https://bad.example/" });
    expect(tab.armed).toEqual({ targetId: tab.targetId, armed: true });
    expect(warned).toEqual([OVERRIDE_GONE]);
    expect(b.passesOff()).toBe(OVERRIDE_GONE);
    // The warning is told as the extension tells it, so the guards block the tab with the reason (warnings.test.ts).
    await until(() => events.some((e) => e.kind === "warning"));
    expect(events.filter((e) => e.kind === "nav_error" || e.kind === "warning")).toEqual([
      { kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://bad.example/", error: "net::ERR_CERT_AUTHORITY_INVALID" },
      { kind: "warning", tabId: tab.tabId, type: "certificate", cert: "untrusted", host: "bad.example", title: "", url: "https://bad.example/", redirects: [] },
    ]);
    // The passer stops at passesOff (no report wait, no probe, no pass), not final.
    const session = { owns: () => true, backend: b, report: () => {}, log: { warn: () => {} }, dialogs: { attached: () => {} }, reattached: () => {} };
    const passer = new WarningPasser(session as unknown as ConstructorParameters<typeof WarningPasser>[0], { hsts: async () => { throw new Error("not probed"); } });
    expect(await passer.pass({ tabId: tab.tabId, type: "certificate", url: "https://bad.example/", cert: "untrusted" })).toEqual({ passed: false, why: OVERRIDE_GONE });
    // The backend's own pass refuses too: nothing is allowed or loaded again.
    const navs = fb.cmds.filter((c) => c.method === "Page.navigate").length;
    expect(await b.passWarning(tab.tabId, "certificate", "bad.example")).toEqual({ passed: false, why: OVERRIDE_GONE });
    expect(fb.cmds.filter((c) => c.method === "Page.navigate").length).toBe(navs);
    // Another tab, a release and a later backend on the same browser: not asked again, not logged again.
    await b.createTab({ url: "about:blank" });
    await b.detach(tab.tabId);
    b.close();
    const later = await PipeBackend.open(fb.pipe, claims, { browserId: "dedicated:x", version: VERSION, log, tabIds });
    backends.push(later);
    await later.createTab({ url: "about:blank" });
    expect(later.passesOff()).toBe(OVERRIDE_GONE);
    expect(warned).toEqual([OVERRIDE_GONE]);
    expect(fb.cmds.filter((c) => c.method === "Security.setOverrideCertificateErrors")).toHaveLength(1);
    // No fallback that would let every host through (B1 ruling I2).
    expect(fb.cmds.some((c) => c.method === "Security.setIgnoreCertificateErrors")).toBe(false);
  });

  it("another failure of the override (a lost session's \"not found\" too) still refuses the attach and marks nothing (I2: no tab without the backend's certificate decisions)", async () => {
    const { b, fb } = await open();
    const errors = [{ code: -32000, message: "Internal error" }, { code: -32001, message: "Session with given id not found." }];
    fb.on("Security.setOverrideCertificateErrors", (c) => {
      if (c.params?.override !== true) return {};   // the release after the failed attach
      fb.send({ id: c.id, error: errors.shift(), ...(c.sessionId ? { sessionId: c.sessionId } : {}) });
      return SILENT;
    });
    await expect(b.createTab({ url: "about:blank" })).rejects.toMatchObject({ cause: "unattachable" });
    await expect(b.createTab({ url: "about:blank" })).rejects.toMatchObject({ cause: "unattachable" });
    expect(b.passesOff()).toBeUndefined();
  });

  it("a page's own main-frame navigation to a host with a certificate error is cancelled and reported (never passed)", async () => {
    const { b, fb, events } = await open();
    const tab = await b.createTab({ url: "about:blank" });
    fb.event("Page.frameStartedNavigating", { frameId: "T1", url: "https://evil.example/", loaderId: "L", navigationType: "differentDocument" }, "S-T1");
    fb.event("Security.certificateError", { eventId: 7, errorType: "ERR_CERT_COMMON_NAME_INVALID", requestURL: "https://evil.example/" }, "S-T1");
    // A subresource of another host while nothing navigates there: cancelled, not reported as the tab's page.
    fb.event("Security.certificateError", { eventId: 8, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://cdn.example/x.js" }, "S-T1");
    await until(() => fb.cmds.filter((c) => c.method === "Security.handleCertificateError").length === 2);
    expect(fb.cmds.filter((c) => c.method === "Security.handleCertificateError").map((c) => c.params?.action)).toEqual(["cancel", "cancel"]);
    expect(events.filter((e) => e.kind === "nav_error")).toEqual([{ kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://evil.example/", error: "net::ERR_CERT_COMMON_NAME_INVALID" }]);
    expect(events.some((e) => e.kind === "warning")).toBe(false);
    expect(events.some((e) => e.kind === "cdp" && e.method === "Security.certificateError")).toBe(false);
  });

  it("the browser ending (I1): every tab is told closed, then the link goes down, and every command fails with why", async () => {
    const { b, fb, events, claims } = await open();
    await b.createTab({ url: "about:blank" });
    await b.createTab({ url: "about:blank" });
    fb.pipe.close();
    expect(events.filter((e) => e.kind === "tab" || e.kind === "link").map((e) => (e.kind === "tab" ? `removed ${e.tab.tabId}` : `link ${String(e.up)}`))).toEqual(["removed 1", "removed 2", "link false"]);
    expect(b.ended).toBe(true);
    expect(claims.has("T1")).toBe(false);
    await expect(b.send(1, undefined, "Runtime.evaluate")).rejects.toMatchObject({ cause: "unreachable", message: DEDICATED_GONE });
    await expect(b.createTab({ url: "about:blank" })).rejects.toMatchObject({ cause: "unreachable", message: DEDICATED_GONE });
    await expect(b.tabs()).rejects.toMatchObject({ message: DEDICATED_GONE });
  });

  it("tab ids stay unique when a later backend opens on the same browser (m7); a root's detach takes its children along (m8)", async () => {
    const fb = new FakeBrowser();
    const claims = new TargetClaims();
    const tabIds = { next: 1 };
    const first = await PipeBackend.open(fb.pipe, claims, { browserId: "dedicated:x", version: VERSION, tabIds });
    backends.push(first);
    expect((await first.createTab({ url: "about:blank" })).tabId).toBe(1);
    first.close();
    const second = await PipeBackend.open(fb.pipe, claims, { browserId: "dedicated:x", version: VERSION, tabIds });
    backends.push(second);
    const t = await second.createTab({ url: "about:blank" });
    expect(t.tabId).toBe(2);
    fb.event("Target.attachedToTarget", { sessionId: "C9", targetInfo: { targetId: "F9", type: "iframe" }, waitingForDebugger: false }, `S-${t.targetId}`);
    await until(() => fb.trail().includes("Page.enable@C9"));
    await second.send(t.tabId, "C9", "Runtime.evaluate", { expression: "1" });
    fb.event("Target.detachedFromTarget", { sessionId: `S-${t.targetId}`, targetId: t.targetId });
    await new Promise((r) => setTimeout(r, 20));
    await expect(second.send(t.tabId, "C9", "Runtime.evaluate", { expression: "1" })).rejects.toMatchObject({ code: -32001 });
  });

  it("m2: a closed tab leaves the backend's tables (a long dedicated-window run does not grow them); its id is not given again", async () => {
    const { b, fb, events } = await open();
    const sizes = (): number[] => { const x = b as unknown as { tabsById: Map<unknown, unknown>; byTarget: Map<unknown, unknown> }; return [x.tabsById.size, x.byTarget.size]; };
    for (let i = 0; i < 3; i++) {
      const t = await b.createTab({ url: "about:blank" });
      fb.event("Target.targetDestroyed", { targetId: t.targetId });
      await until(() => events.filter((e) => e.kind === "tab" && e.what === "removed").length === i + 1);
      expect(sizes()).toEqual([0, 0]);
      await expect(b.send(t.tabId, undefined, "Runtime.evaluate", {})).rejects.toMatchObject({ cause: "bad_request" });
    }
    expect((await b.createTab({ url: "about:blank" })).tabId).toBe(4);
  });

  it("windows through Browser.getWindowBounds and setWindowBounds (never focused); a window the browser does not know is gone", async () => {
    const { b, fb } = await open();
    fb.on("Browser.getWindowBounds", (c) => (c.params?.windowId === 5 ? { bounds: { left: 10, top: 20, width: 800, height: 600, windowState: "normal" } } : SILENT));
    fb.on("Browser.setWindowBounds", () => ({}));
    expect(await b.window(5)).toEqual({ windowId: 5, left: 10, top: 20, width: 800, height: 600, state: "normal", focused: false });
    fb.cmds.length = 0;
    await b.updateWindow(5, { left: 1, top: 2, state: "normal", focused: true });
    expect(fb.cmds.map((c) => [c.method, c.params])).toEqual([
      ["Browser.setWindowBounds", { windowId: 5, bounds: { windowState: "normal" } }],
      ["Browser.setWindowBounds", { windowId: 5, bounds: { left: 1, top: 2 } }],
      ["Browser.getWindowBounds", { windowId: 5 }],
    ]);
    fb.on("Browser.getWindowBounds", (c) => { fb.send({ id: c.id, error: { code: -32000, message: "Browser window not found" } }); return SILENT; });
    expect(await b.window(6)).toBeUndefined();
  });

  it("the pipe's end is the link going down, and a command then fails unreachable", async () => {
    const { b, fb, events } = await open();
    await b.createTab({ url: "about:blank" });
    fb.pipe.close();
    expect(b.connected()).toBe(false);
    await until(() => events.some((e) => e.kind === "link"));
    expect(events.find((e) => e.kind === "link")).toEqual({ kind: "link", up: false });
    await expect(b.send(1, undefined, "Runtime.evaluate", { expression: "1" })).rejects.toMatchObject({ cause: "unreachable" });
  });
});

describe.skipIf(!findBrowser())("the dedicated browser shared by a read and a control session (RB3, Review Focus 1)", () => {
  const cleanups = cleanupEach();

  /** A dedicated browser (headless for the test) with control sessions on it; `passer`: Task 17's pass hook with an HSTS stub. */
  const REPORT = "browser:\n  interstitial: report\n";
  async function controlRig(o: { hsts?: (u: URL) => boolean; config?: string } = {}) {
    const core = await testCore(o.config !== undefined ? { config: o.config } : {});
    const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: async () => await import("playwright-core") });
    const control = new ControlSessions(core, () => undefined, {
      hold: (id) => session.hold(id),
      dedicated: async () => { await session.get({ visible: true }); return session.controlBackend(); },
      ...(o.hsts ? { warningPasser: (s: ControlSession) => new WarningPasser(s, { hsts: async (u) => ({ hsts: o.hsts!(u) }) }) } : {}),
    });
    cleanups.push(async () => {
      await control.close();
      await session.close();
      await core.close();
      await removeHome(core.paths.home);
    });
    return { core, session, control };
  }

  async function httpsSite(name: string): Promise<string> {
    const day = 86_400_000, now = Date.now();
    const c = makeLeaf({ names: [name], selfSigned: true, notBefore: new Date(now - day), notAfter: new Date(now + 30 * day) });
    const server = createHttps({ cert: c.certPem, key: c.keyPem }, (_q, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<title>page of ${name}</title><p>${name}</p>`); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));
    return `https://${name}:${(server.address() as AddressInfo).port}/`;
  }

  it("I1: the held browser ending lets go of the session's hold and tabs at once; its calls say why, reads launch headless again, and the next open starts anew", async () => {
    const { session, control } = await controlRig();
    const s = await control.open({ client: "route|test", name: "default" });
    const tab = await s.openTab("about:blank");
    expect(s.owns(tab.tabId)).toBe(true);
    expect(session.held).toBe(true);
    const pid = session.running!.pid;
    process.kill(pid);
    await waitFor(() => !session.held && !s.owns(tab.tabId), 15_000);
    await expect(Promise.resolve().then(() => s.beforeSend({ clientId: "c", method: "Runtime.evaluate", params: {}, tabId: undefined }))).rejects.toMatchObject({ message: DEDICATED_GONE });
    await expect(s.openTab("about:blank")).rejects.toMatchObject({ cause: "unreachable", message: DEDICATED_GONE });
    // A read goes back to its normal launch: headless, not a window for nobody.
    const h = await session.get({ visible: false });
    expect(h.visible).toBe(false);
    // The next open starts the session anew on a dedicated browser launched again.
    const again = await control.open({ client: "route|test", name: "default" });
    expect(again).not.toBe(s);
    expect(again.backend).not.toBe(s.backend);
    expect((await again.openTab("about:blank")).tabId).toBeGreaterThan(0);
    expect(session.held).toBe(true);
  }, 120_000);

  it("a server redirect (http to a self-signed https host) is passed for the redirect's host; an HSTS redirect target is not", async () => {
    const target = await httpsSite("localhost");
    const redirector = createServer((_q, res) => { res.writeHead(302, { location: target }); res.end(); });
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => { redirector.close(() => r()); redirector.closeAllConnections(); }));
    const start = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/go`;
    const title = async (s: ControlSession, tabId: number): Promise<string> =>
      String(((await s.backend.send(tabId, undefined, "Runtime.evaluate", { expression: "document.title", returnByValue: true })) as { result: { value: unknown } }).result.value);

    // No HSTS: passed for localhost, the page loads.
    const passing = await controlRig({ hsts: () => false, config: REPORT });
    const s = await passing.control.open({ client: "route|test", name: "default" });
    const tab = await s.openTab(start);
    await waitFor(() => s.events.since(0).some((e) => e.kind === "certificate_warning_passed"), 30_000).catch((e: unknown) => { console.log("EVENTS", JSON.stringify(s.events.since(0))); throw e; });
    expect(s.events.since(0).find((e) => e.kind === "certificate_warning_passed")).toMatchObject({ host: "localhost" });
    await waitFor(async () => (await title(s, tab.tabId)) === "page of localhost", 15_000);
    await s.end();

    // The redirect target sends HSTS (the passer probes the redirect's address): not passed, the tab stays blocked.
    const probed: string[] = [];
    const refusing = await controlRig({ hsts: (u) => { probed.push(u.href); return u.hostname === "localhost"; }, config: REPORT });
    const s2 = await refusing.control.open({ client: "route|test", name: "default" });
    const tab2 = await s2.openTab(start);
    await waitFor(() => s2.guardError(tab2.tabId)?.message.includes(HSTS_REFUSAL) === true, 30_000);
    expect(probed).toEqual([target]);
    expect(s2.events.since(0).some((e) => e.kind === "certificate_warning_passed")).toBe(false);
    expect(await title(s2, tab2.tabId).catch(() => "")).not.toBe("page of localhost");
  }, 150_000);

  it("I2: after a pass on one host, a certificate error of another host (or an HSTS host) in the same tab is cancelled and reported, never loaded", async () => {
    const passed = await httpsSite("127.0.0.1");
    const other = await httpsSite("localhost");   // the passer's HSTS stub says localhost sends HSTS
    // browser.interstitial report: a warning that was not passed keeps blocking its tab (so its reason can be read).
    const { control } = await controlRig({ hsts: (u) => u.hostname === "localhost", config: REPORT });
    const s = await control.open({ client: "route|test", name: "default" });
    const tab = await s.openTab(passed);
    await waitFor(() => s.events.since(0).some((e) => e.kind === "certificate_warning_passed"), 30_000).catch((e: unknown) => { console.log("EVENTS", JSON.stringify(s.events.since(0))); throw e; });
    const page = async (): Promise<string> => String(((await s.backend.send(tab.tabId, undefined, "Runtime.evaluate", { expression: "document.title", returnByValue: true })) as { result: { value: unknown } }).result.value);
    await waitFor(async () => (await page()) === "page of 127.0.0.1", 15_000);
    // The same tab sent to the other host: its error is the backend's to decide, and the allowance was for 127.0.0.1 only.
    await s.backend.updateTab(tab.tabId, { url: other });
    await waitFor(() => s.events.since(0).some((e) => e.kind === "interstitial" && e.tab === tab.tabId && String(e.url).startsWith("https://localhost")), 15_000);
    expect(await page()).not.toBe("page of localhost");
    // A tab of its own for the HSTS host: the passer refuses it.
    const second = await s.openTab(other);
    await waitFor(() => s.guardError(second.tabId)?.message.includes(HSTS_REFUSAL) === true, 30_000);
    expect(s.guardError(second.tabId)).toMatchObject({ cause: "interstitial" });
    expect(s.events.since(0).filter((e) => e.kind === "certificate_warning_passed")).toHaveLength(1);
  }, 120_000);

  it("the reader scope does not see a control session's tab, so the reader's connection never answers that tab's dialog; the gate does at 3000 ms; a read's own confirm is still answered by LocalRenderer and listed in RenderResult.dialogs", async () => {
    // The event log stamps events with the core clock: wall time, so the gap between two events is measured by the log,
    // not by when a polling timer happened to run under load.
    const core = await testCore({ clock: systemClock });
    const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: async () => await import("playwright-core") });
    const renderer = new LocalRenderer(core, { session });
    const control = new ControlSessions(core, () => undefined, {
      hold: (id) => session.hold(id),
      dedicated: async () => { await session.get({ visible: true }); return session.controlBackend(); },
    });
    const server = createServer((q, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (q.url === "/ctl") res.end("<title>ctl</title><p>control</p><script>setTimeout(() => { document.title = String(confirm('control?')); }, 100)</script>");
      else res.end("<title>read</title><p id=a>waiting</p><script>document.getElementById('a').textContent = confirm('read?') ? 'yes' : 'no'</script>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(async () => {
      await control.close();
      await renderer.close();
      await session.close();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      await core.close();
      await removeHome(core.paths.home);
    });

    const s = await control.open({ client: "route|test", name: "default" });
    expect(s.backend.kind).toBe("pipe");
    expect(session.held).toBe(true);
    const opened = Date.now();
    const tab = await s.openTab(`${base}/ctl`);

    // A read in the same browser meanwhile: its own confirm is answered by the read (OK) and reported.
    const r = await renderer.render({ url: `${base}/read`, timeout_ms: 15_000, max_bytes: 1_000_000, denyPrivate: false });
    expect(r.dialogs).toEqual([{ type: "confirm", message: "read?" }]);
    expect(r.html).toContain("yes");
    // The reads' playwright never got the control tab (not listed, so it cannot answer its dialog).
    const h = await session.get({ visible: false });
    expect(h.context.pages().map((p) => p.url())).not.toContain(`${base}/ctl`);

    // The control tab's dialog is answered by the gate, by policy, once browser.dialogs.timeout_ms (3000) passed.
    await waitFor(() => s.events.since(0).some((e) => e.kind === "dialog.closed"), 15_000);
    const closed = s.events.since(0).find((e) => e.kind === "dialog.closed")!;
    expect(closed).toMatchObject({ tab: tab.tabId, dialog: "confirm", answeredBy: "automatically", result: true });
    const openedEvents = s.events.since(0).filter((e) => e.kind === "dialog.opened");
    expect(openedEvents).toHaveLength(1);
    expect(closed.t - openedEvents[0]!.t).toBeGreaterThanOrEqual(2_900);
    expect(closed.t - opened).toBeGreaterThanOrEqual(3_000);
    await s.end();
    expect(session.held).toBe(false);
  }, 90_000);
  it("a read's download and a control tab's download at the same time each land with their owner; the browser's behaviour is the daemon's, set once", async () => {
    const userDir = tmpDir("dl-user-"), temp = tmpDir("dl-pipe-");
    // Wall time: the download's wait sleeps on the core's clock while the browser works in real time.
    const core = await testCore({ clock: systemClock });
    const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: async () => await import("playwright-core"), downloadsTemp: temp, userDownloads: async () => userDir });
    const renderer = new LocalRenderer(core, { session });
    const control = new ControlSessions(core, () => undefined, {
      hold: (id) => session.hold(id),
      dedicated: async () => { await session.get({ visible: true }); return session.controlBackend(); },
    });
    const server = createServer((q, res) => {
      if (q.url === "/ctl.csv") { res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="control.csv"' }); res.end("c,1;"); return; }
      if (q.url === "/read.bin") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="read.bin"' }); res.end(Buffer.alloc(3000, 5)); return; }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>read</title><p>your file is coming</p><script>setTimeout(() => { location.href = '/read.bin'; }, 50)</script>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let ts: ToolSession | undefined;
    cleanups.push(async () => {
      await ts?.close();
      await control.close();
      await renderer.close();
      await session.close();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      await core.close();
      rmSync(core.paths.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const s = await control.open({ client: "route|test", name: "default" });
    expect(s.backend.kind).toBe("pipe");
    ts = new ToolSession(s, new SessionQueue(s, { queue: new CallQueue(), unreceived: () => [] }), { core });
    const tab = await s.openTab("about:blank");
    const since = core.clock.now();
    // Both at once: the control tab goes to a file, and a read in the same browser downloads one.
    const ctl = s.command(tab.tabId, "Page.navigate", { url: `${base}/ctl.csv` });
    const read = renderer.render({ url: `${base}/page`, timeout_ms: 20_000, max_bytes: 1_000_000, denyPrivate: false });
    const [r] = await Promise.all([read, ctl]);
    const done = await ts.downloads.waitFor(tab.tabId, { since, deadline: core.clock.now() + 20_000 });
    // The read's file reached the read (its Playwright handling unchanged), the control tab's the Sonbal file folder.
    expect(r).toMatchObject({ kind: "file", file: { name: "read.bin" } });
    expect(r.file!.bytes.length).toBe(3000);
    expect(done).toMatchObject({ path: join(core.paths.workspace, "control.csv"), name: "control.csv", size: 4 });
    expect(readFileSync(done.path, "utf8")).toBe("c,1;");
    expect(s.events.since(0).map((e) => e.kind).filter((k) => k.startsWith("download."))).toEqual(["download.started", "download.done"]);
    // Nothing went to the user's Downloads, and nothing is left in the pipe's folder.
    expect(readdirSync(userDir)).toEqual([]);
    // The owner's own folder for this run is under `temp`, empty after the moves, and goes with the browser.
    expect(readdirSync(temp)).toHaveLength(1);
    await waitFor(() => readdirSync(join(temp, readdirSync(temp)[0]!)).length === 0, 5_000);
    await session.close();
    expect(readdirSync(temp)).toEqual([]);
  }, 120_000);
});

/** A client socket for the reader scope: what it was sent, and `say` for what it sends. */
class FakeWs extends EventEmitter {
  readonly got: Array<Record<string, unknown>> = [];
  closed = false;
  send(text: string): void { this.got.push(JSON.parse(text) as Record<string, unknown>); }
  close(): void { this.closed = true; this.emit("close"); }
  say(m: unknown): void { this.emit("message", Buffer.from(JSON.stringify(m))); }
}

describe("browser.block_admin on the dedicated window (a pipe: Fetch, through the tab's one Fetch owner)", () => {
  const ADMIN = "http://127.0.0.1:7662";
  const ADMIN_NAME = "http://localhost:7662";
  const rigs: Array<() => Promise<void>> = [];
  afterEach(async () => { while (rigs.length) await rigs.pop()!(); });

  async function rig(config: string) {
    const rig = await open();
    const core = await testCore({ config });
    core.selfOrigins = new Set([ADMIN, ADMIN_NAME]);
    const sessions = new ControlSessions(core, () => rig.b);
    rigs.push(async () => { await sessions.close(); await core.close(); });
    const s = await sessions.open({ client: "route|test", name: "default" });
    return { ...rig, core, s };
  }
  const fetchCmds = (fb: FakeBrowser): Cmd[] => fb.cmds.filter((c) => c.method.startsWith("Fetch.") && c.method !== "Fetch.continueRequest");
  const paused = (url: string, requestId: string) => ({ requestId, request: { url, method: "GET" }, frameId: "T1", resourceType: "Document", networkId: requestId });

  it("a control tab's request to the admin origin is failed BlockedByClient; every other request is continued", async () => {
    const { fb, s } = await rig("browser:\n  block_admin: true\n");
    await s.openTab("https://work.example/");
    await until(() => fetchCmds(fb).length > 0);
    const enable = fetchCmds(fb)[0]!;
    expect(enable).toMatchObject({ method: "Fetch.enable", sessionId: "S-T1" });
    expect(enable.params!.patterns).toEqual([
      { urlPattern: `${ADMIN}/*`, resourceType: "Document", requestStage: "Request" },
      { urlPattern: `${ADMIN_NAME}/*`, resourceType: "Document", requestStage: "Request" },
    ]);
    fb.event("Fetch.requestPaused", paused(`${ADMIN}/approvals`, "R1"), "S-T1");
    fb.event("Fetch.requestPaused", paused(`${ADMIN_NAME}/`, "R2"), "S-T1");
    fb.event("Fetch.requestPaused", paused("https://work.example/next", "R3"), "S-T1");
    await until(() => fb.cmds.filter((c) => c.method === "Fetch.failRequest" || c.method === "Fetch.continueRequest").length === 3);
    expect(fb.cmds.filter((c) => c.method === "Fetch.failRequest").map((c) => c.params)).toEqual([
      { requestId: "R1", errorReason: "BlockedByClient" }, { requestId: "R2", errorReason: "BlockedByClient" },
    ]);
    expect(fb.cmds.find((c) => c.method === "Fetch.continueRequest")!.params).toEqual({ requestId: "R3" });
  });

  it("a client's own Fetch.enable on the tab is merged with the block, not replacing it", async () => {
    const { fb, s, b } = await rig("browser:\n  block_admin: true\n");
    const tab = await s.openTab("https://work.example/");
    await until(() => fetchCmds(fb).length > 0);
    await s.command(tab.tabId, "Fetch.enable", { patterns: [{ urlPattern: "*://*/*.png" }] });
    const last = fetchCmds(fb).at(-1)!;
    expect((last.params!.patterns as Array<{ urlPattern: string }>).map((p) => p.urlPattern)).toEqual([`${ADMIN}/*`, `${ADMIN_NAME}/*`, "*://*/*.png"]);
    expect(b.kind).toBe("pipe");
  });

  it("off (the default): no Fetch rule; turning the setting on and off in config.yaml follows at once", async () => {
    const { fb, s, core } = await rig("");
    await s.openTab("https://work.example/");
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchCmds(fb)).toEqual([]);
    writeFileSync(core.paths.config, "browser:\n  block_admin: true\n");
    core.config.reload();
    await until(() => fetchCmds(fb).some((c) => c.method === "Fetch.enable"));
    writeFileSync(core.paths.config, "browser:\n  block_admin: false\n");
    core.config.reload();
    await until(() => fetchCmds(fb).some((c) => c.method === "Fetch.disable"));
  });
});

describe("the reader scope (the gate's internal scope for reads)", () => {
  async function connect(): Promise<{ fb: FakeBrowser; claims: TargetClaims; ws: FakeWs }> {
    const fb = new FakeBrowser();
    fb.on("Target.attachToBrowserTarget", () => ({ sessionId: "B" }));
    const claims = new TargetClaims();
    const scope = new ReaderScope({ pipe: fb.pipe, claims, version: () => ({ product: "Chrome/158", userAgent: "UA", revision: "@0" }) });
    const ws = new FakeWs();
    scope.connect(ws as never);
    await until(() => fb.trail().includes("Target.attachToBrowserTarget@-"));
    return { fb, claims, ws };
  }

  it("each connection has a browser session of its own: its browser-level commands go there and answers come back without it", async () => {
    const { fb, ws } = await connect();
    ws.say({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } });
    await until(() => ws.got.length === 1);
    expect(fb.cmds.at(-1)).toMatchObject({ method: "Target.setAutoAttach", sessionId: "B" });
    expect(ws.got).toEqual([{ id: 1, result: {} }]);
    fb.event("Target.attachedToTarget", { sessionId: "R1", targetInfo: { targetId: "R", type: "page", url: "about:blank" }, waitingForDebugger: true }, "B");
    fb.event("Page.loadEventFired", { timestamp: 1 }, "R1");
    await until(() => ws.got.length === 3);
    expect(ws.got[1]).toEqual({ method: "Target.attachedToTarget", params: { sessionId: "R1", targetInfo: { targetId: "R", type: "page", url: "about:blank" }, waitingForDebugger: true } });
    expect(ws.got[2]).toEqual({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "R1" });
    // Browser.close is a no-op that answers {}: nothing reaches the browser.
    const n = fb.cmds.length;
    ws.say({ id: 2, method: "Browser.close" });
    await until(() => ws.got.length === 4);
    expect(ws.got[3]).toEqual({ id: 2, result: {} });
    expect(fb.cmds.length).toBe(n);
  });

  it("with no download owner (it did not start), a read's own Browser.setDownloadBehavior reaches the browser as before", async () => {
    const { fb, ws } = await connect();
    ws.say({ id: 3, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: "/r", eventsEnabled: true } });
    await until(() => ws.got.some((m) => m.id === 3));
    expect(fb.cmds.find((c) => c.method === "Browser.setDownloadBehavior")).toMatchObject({ sessionId: "B", params: { downloadPath: "/r" } });
  });

  it("a target browser control is creating is decided once it is made: hidden (run and let go), while a read's own target keeps its order before its answer", async () => {
    const { fb, claims, ws } = await connect();
    let made!: () => void;
    const creating = claims.creatingTarget(() => new Promise<void>((r) => { made = () => { claims.claim("C1"); r(); }; }));
    // The control target shows first, then the read's own createTarget is answered after its attach.
    fb.on("Target.createTarget", (c) => {
      fb.event("Target.attachedToTarget", { sessionId: "X", targetInfo: { targetId: "C1", type: "page", url: "about:blank" }, waitingForDebugger: true }, "B");
      fb.event("Target.attachedToTarget", { sessionId: "R2", targetInfo: { targetId: "R2", type: "page", url: "about:blank" }, waitingForDebugger: true }, "B");
      fb.send({ id: c.id, result: { targetId: "R2" } });
      return SILENT;
    });
    ws.say({ id: 5, method: "Target.createTarget", params: { url: "about:blank" } });
    await until(() => fb.trail().includes("Target.createTarget@B"));
    await new Promise((r) => setTimeout(r, 30));
    expect(ws.got).toEqual([]);   // held: the first page may be browser control's
    made();
    await creating;
    await until(() => ws.got.length === 2);
    expect(ws.got.map((m) => m.method ?? `reply ${String(m.id)}`)).toEqual(["Target.attachedToTarget", "reply 5"]);
    expect((ws.got[0]!.params as { sessionId: string }).sessionId).toBe("R2");
    await until(() => fb.trail().includes("Target.detachFromTarget@B"));
    expect(fb.cmds.filter((c) => c.sessionId === "X" || c.params?.sessionId === "X").map((c) => `${c.method}@${c.sessionId}`)).toEqual([
      "Runtime.runIfWaitingForDebugger@X", "Target.detachFromTarget@B",
    ]);
    // Its later events and its detach are not the read's, and the read cannot name it.
    fb.event("Page.javascriptDialogOpening", { type: "confirm", message: "control?" }, "X");
    fb.event("Target.detachedFromTarget", { sessionId: "X", targetId: "C1" }, "B");
    const n = fb.cmds.length;
    ws.say({ id: 6, method: "Target.attachToTarget", params: { targetId: "C1", flatten: true } });
    ws.say({ id: 7, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "X" });
    await until(() => ws.got.length === 4);
    expect(ws.got.slice(2)).toEqual([
      { id: 6, error: { code: -32602, message: "No target with given id found" } },
      { id: 7, error: { code: -32001, message: "Session with given id not found" }, sessionId: "X" },
    ]);
    expect(fb.cmds.length).toBe(n);
    // Target lists leave it out.
    fb.on("Target.getTargets", () => ({ targetInfos: [{ targetId: "C1", type: "page" }, { targetId: "P", type: "page", openerId: "C1" }, { targetId: "R2", type: "page" }] }));
    ws.say({ id: 8, method: "Target.getTargets" });
    await until(() => ws.got.length === 5);
    expect(ws.got[4]).toEqual({ id: 8, result: { targetInfos: [{ targetId: "R2", type: "page" }] } });
  });
});

describe("downloads on the dedicated window (Task 14b, S8: one behaviour owner, the events fanned out by owner)", () => {
  const URL_C = "https://files.example/c.csv";
  const URL_R = "https://files.example/r.pdf";
  const URL_U = "https://files.example/u.txt";

  /** The pipe's download owner with a control backend and one read connection on it; temp folders for its files. */
  async function rig(o: { visible?: boolean } = {}) {
    const fb = new FakeBrowser();
    fb.on("Target.attachToBrowserTarget", () => ({ sessionId: "B" }));
    const claims = new TargetClaims();
    const parent = tmpDir("dl-owner-"), readerDir = tmpDir("dl-reader-"), userDir = tmpDir("dl-user-");
    const userFiles: string[] = [];
    const downloads = new PipeDownloads({ pipe: fb.pipe, claims, parent, userDownloads: async () => userDir, onUserFile: (p) => userFiles.push(p), hintMs: 100, visible: () => o.visible ?? true });
    await downloads.start();
    const dir = downloads.dir!;
    const b = await PipeBackend.open(fb.pipe, claims, { browserId: dedicatedBrowserId("/profile"), version: VERSION, downloads });
    backends.push(b);
    const events: BackendEvent[] = [];
    b.on((e) => events.push(e));
    const scope = new ReaderScope({ pipe: fb.pipe, claims, downloads, version: () => ({ product: "Chrome/158", userAgent: "UA", revision: "@0" }) });
    const ws = new FakeWs();
    scope.connect(ws as never);
    await until(() => fb.trail().includes("Target.attachToBrowserTarget@-"));
    return { fb, claims, b, events, ws, dir, parent, readerDir, userDir, userFiles, downloads, scope };
  }
  type Rig = Awaited<ReturnType<typeof rig>>;
  /** The read's connection opens a tab of its own (Target.createTarget, answered with `targetId`) and is attached to it as `sid`. */
  async function readTab(r: Rig, targetId: string, sid: string): Promise<void> {
    r.fb.on("Target.createTarget", (c) => {
      r.fb.event("Target.attachedToTarget", { sessionId: sid, targetInfo: { targetId, type: "page", url: "about:blank" }, waitingForDebugger: false }, "B");
      r.fb.send({ id: c.id, result: { targetId } });
      return SILENT;
    });
    const n = r.ws.got.length;
    r.ws.say({ id: 900, method: "Target.createTarget", params: { url: "about:blank" } });
    await until(() => r.ws.got.length >= n + 2);
  }
  /** A finished download's file in the owner's folder, named by its guid (allowAndName). */
  const file = (r: Rig, guid: string, body = "data"): string => { const p = join(r.dir, guid); writeFileSync(p, body); return p; };
  const begin = (r: Rig, frameId: string, guid: string, url: string, name: string): void =>
    r.fb.event("Browser.downloadWillBegin", { frameId, guid, url, suggestedFilename: name });
  const complete = (r: Rig, guid: string, bytes = 4): void =>
    r.fb.event("Browser.downloadProgress", { guid, totalBytes: bytes, receivedBytes: bytes, state: "completed", filePath: join(r.dir, guid) });
  const downloadEvents = (r: Rig): BackendEvent[] => r.events.filter((e) => e.kind === "download");

  it("the behaviour is set once at launch, on the owner's own root session; a read's setDownloadBehavior is answered {} and never sent", async () => {
    const r = await rig();
    const sets = (): Cmd[] => r.fb.cmds.filter((c) => c.method === "Browser.setDownloadBehavior");
    expect(sets()).toHaveLength(1);
    expect(sets()[0]).toMatchObject({ params: { behavior: "allowAndName", downloadPath: r.dir, eventsEnabled: true } });
    expect(sets()[0]!.sessionId).toBeUndefined();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    await until(() => r.ws.got.some((m) => m.id === 1));
    expect(r.ws.got.find((m) => m.id === 1)).toEqual({ id: 1, result: {} });
    // A second start (a later backend on the same browser) does not set it again: it is never toggled.
    await r.downloads.start();
    expect(sets()).toHaveLength(1);
  });

  it("a read's download and a control tab's download at the same time each land with their owner", async () => {
    const r = await rig();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    const tab = await r.b.createTab({ url: "about:blank" });
    await readTab(r, "R1", "SR1");
    const ctlTarget = tab.targetId!;
    file(r, "G-C", "control");
    file(r, "G-R", "read");
    begin(r, ctlTarget, "G-C", URL_C, "c.csv");
    begin(r, "R1", "G-R", URL_R, "r.pdf");
    r.fb.event("Browser.downloadProgress", { guid: "G-R", totalBytes: 4, receivedBytes: 2, state: "inProgress" });
    complete(r, "G-C", 7);
    complete(r, "G-R", 4);
    await until(() => downloadEvents(r).length === 2 && r.ws.got.filter((m) => String(m.method).startsWith("Browser.download")).length === 3);
    // The control tab's: a download event of its tab (no session in it: the daemon decides by the tab it holds), its file where it is.
    expect(downloadEvents(r)).toEqual([
      { kind: "download", tabId: tab.tabId, id: "G-C", state: "started", url: URL_C, name: "c.csv" },
      { kind: "download", tabId: tab.tabId, id: "G-C", state: "done", url: URL_C, name: "c.csv", size: 7, path: join(r.dir, "G-C") },
    ]);
    // The read's: its own browser-level events, in order, with the file moved by guid into the folder it asked for.
    const dl = r.ws.got.filter((m) => String(m.method).startsWith("Browser.download"));
    expect(dl).toEqual([
      { method: "Browser.downloadWillBegin", params: { frameId: "R1", guid: "G-R", url: URL_R, suggestedFilename: "r.pdf" } },
      { method: "Browser.downloadProgress", params: { guid: "G-R", totalBytes: 4, receivedBytes: 2, state: "inProgress" } },
      { method: "Browser.downloadProgress", params: { guid: "G-R", totalBytes: 4, receivedBytes: 4, state: "completed", filePath: join(r.readerDir, "G-R") } },
    ]);
    expect(readFileSync(join(r.readerDir, "G-R"), "utf8")).toBe("read");
    expect(existsSync(join(r.dir, "G-R"))).toBe(false);
    expect(readFileSync(join(r.dir, "G-C"), "utf8")).toBe("control");
    // Nobody else heard the control tab's download.
    expect(dl.some((m) => JSON.stringify(m).includes("G-C"))).toBe(false);
    expect(r.userFiles).toEqual([]);
  });

  it("a download of neither (a tab the user opened in the window) goes to the user's Downloads under its own name, numbered, never replacing", async () => {
    const r = await rig();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    // The user's tab: the read's connection is attached to it (auto-attach), but it did not open it.
    r.fb.event("Target.attachedToTarget", { sessionId: "SU", targetInfo: { targetId: "U1", type: "page", url: "https://user.example/" }, waitingForDebugger: false }, "B");
    writeFileSync(join(r.userDir, "u.txt"), "older");
    file(r, "G-U1", "first");
    begin(r, "U1", "G-U1", URL_U, "u.txt");
    complete(r, "G-U1");
    file(r, "G-U2", "second");
    begin(r, "U1", "G-U2", URL_U, "u.txt");
    complete(r, "G-U2");
    await until(() => r.userFiles.length === 2);
    expect(r.userFiles).toEqual([join(r.userDir, "u (1).txt"), join(r.userDir, "u (2).txt")]);
    expect(readFileSync(join(r.userDir, "u.txt"), "utf8")).toBe("older");
    expect(readFileSync(join(r.userDir, "u (1).txt"), "utf8")).toBe("first");
    expect(readFileSync(join(r.userDir, "u (2).txt"), "utf8")).toBe("second");
    expect(existsSync(join(r.dir, "G-U1"))).toBe(false);
    expect(r.ws.got.some((m) => String(m.method).startsWith("Browser.download"))).toBe(false);
    expect(downloadEvents(r)).toEqual([]);
  });

  it("a filePath the browser names outside the folder is never used: nothing outside it is moved, linked, deleted or reported", async () => {
    const r = await rig();
    const outside = tmpDir("dl-victim-");
    const victim = (n: string): string => { const p = join(outside, n); writeFileSync(p, `secret-${n}`); return p; };
    const vr = victim("read.key"), vu = victim("user.key"), vc = victim("control.key"), vd = victim("gone.key");
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    const tab = await r.b.createTab({ url: "about:blank" });
    await readTab(r, "R1", "SR1");
    r.fb.event("Target.attachedToTarget", { sessionId: "SU", targetInfo: { targetId: "U1", type: "page", url: "https://user.example/" }, waitingForDebugger: false }, "B");
    const evil = (guid: string, filePath: string): void =>
      r.fb.event("Browser.downloadProgress", { guid, totalBytes: 4, receivedBytes: 4, state: "completed", filePath });
    begin(r, "R1", "G-R", URL_R, "r.pdf");
    evil("G-R", vr);
    begin(r, "U1", "G-U", URL_U, "u.txt");
    evil("G-U", vu);
    file(r, "G-C", "control");
    begin(r, tab.targetId!, "G-C", URL_C, "c.csv");
    evil("G-C", vc);
    // A guid that climbs out of the folder is no download at all.
    begin(r, "R1", `../${basename(outside)}/gone.key`, URL_R, "x");
    evil(`../${basename(outside)}/gone.key`, vd);
    // A hard link in the folder to a file elsewhere (nlink 2) is not moved either.
    linkSync(victim("linked.key"), join(r.dir, "G-L"));
    begin(r, "U1", "G-L", URL_U, "l.txt");
    evil("G-L", join(outside, "linked.key"));
    await until(() => downloadEvents(r).length === 2);
    await new Promise((res) => setTimeout(res, 300));
    for (const [p, n] of [[vr, "read.key"], [vu, "user.key"], [vc, "control.key"], [vd, "gone.key"]] as const) expect(readFileSync(p, "utf8")).toBe(`secret-${n}`);
    expect(readFileSync(join(outside, "linked.key"), "utf8")).toBe("secret-linked.key");
    expect(readdirSync(r.readerDir)).toEqual([]);
    expect(readdirSync(r.userDir)).toEqual([]);
    expect(r.userFiles).toEqual([]);
    const seen = JSON.stringify([downloadEvents(r), r.ws.got]);
    expect(seen).not.toContain(basename(outside));
    expect(downloadEvents(r).find((e) => (e as { state?: string }).state === "done")).toMatchObject({ path: join(r.dir, "G-C") });
  });

  it("the owner's folder is its own for this browser run: a new folder under the parent (0700, this user's, not a link), removed at close", async () => {
    const r = await rig();
    const other = new PipeDownloads({ pipe: new FakeBrowser().pipe, claims: new TargetClaims(), parent: r.parent, userDownloads: async () => r.userDir });
    await other.start();
    expect(dirname(r.dir)).toBe(r.parent);
    expect(basename(r.dir)).toMatch(/^sonbal-downloads-/);
    expect(other.dir).not.toBe(r.dir);
    const st = lstatSync(r.dir);
    expect(st.isDirectory() && !st.isSymbolicLink()).toBe(true);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o700);
      expect(st.uid).toBe(process.getuid!());
    }
    file(r, "G-LEFT", "left over");
    await r.downloads.close();
    await other.close();
    expect(existsSync(r.dir)).toBe(false);
    expect(existsSync(other.dir!)).toBe(false);
    expect(readdirSync(r.parent)).toEqual([]);
  });

  it("a control tab's download while no backend follows the browser is left where it landed, and reaches nobody", async () => {
    const r = await rig();
    const tab = await r.b.createTab({ url: "about:blank" });
    r.b.close();   // the last control session ended: the backend stops following; the tab is still claimed meanwhile
    r.claims.claim(tab.targetId!);
    file(r, "G-N", "orphan");
    begin(r, tab.targetId!, "G-N", URL_C, "c.csv");
    complete(r, "G-N");
    await new Promise((ok) => setTimeout(ok, 250));
    expect(existsSync(join(r.dir, "G-N"))).toBe(true);
    expect(r.userFiles).toEqual([]);
    expect(downloadEvents(r)).toEqual([]);
  });

  it("a read whose connection closed before its download finished: the file is removed from the owner's folder", async () => {
    const r = await rig();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    await readTab(r, "R1", "SR1");
    file(r, "G-Z", "read");
    begin(r, "R1", "G-Z", URL_R, "r.pdf");
    r.ws.close();
    complete(r, "G-Z");
    await until(() => !existsSync(join(r.dir, "G-Z")));
    expect(readdirSync(r.readerDir)).toEqual([]);
  });

  it("a tab session no owner knows yet is given the wait too, before the download is the user's (a read's tab announced late)", async () => {
    const r = await rig();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    file(r, "G-L", "read");
    begin(r, "FRAME-L", "G-L", URL_R, "late.bin");
    r.fb.event("Page.downloadWillBegin", { frameId: "FRAME-L", guid: "G-L", url: URL_R, suggestedFilename: "late.bin" }, "SR9");
    complete(r, "G-L");
    // The read's tab and its session become known within the wait.
    await readTab(r, "R9", "SR9");
    await until(() => existsSync(join(r.readerDir, "G-L")));
    expect(r.userFiles).toEqual([]);
  });

  it("in a browser without a window (headless reads) nobody but a read or a control tab downloads: such a file stays in the pipe's folder", async () => {
    const r = await rig({ visible: false });
    file(r, "G-H", "stray");
    begin(r, "NOBODY", "G-H", URL_U, "u.txt");
    complete(r, "G-H");
    await new Promise((ok) => setTimeout(ok, 300));
    expect(r.userFiles).toEqual([]);
    expect(readdirSync(r.userDir)).toEqual([]);
    expect(existsSync(join(r.dir, "G-H"))).toBe(true);
  });

  it("a frame's download (its frameId names no target) goes by the tab session that reported Page.downloadWillBegin, whichever came first", async () => {
    const r = await rig();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: r.readerDir, eventsEnabled: true } });
    const tab = await r.b.createTab({ url: "about:blank" });
    await readTab(r, "R1", "SR1");
    // A read's iframe: the browser event first, the tab session's a moment later.
    file(r, "G-F1");
    begin(r, "FRAME-1", "G-F1", URL_R, "frame.bin");
    r.fb.event("Page.downloadWillBegin", { frameId: "FRAME-1", guid: "G-F1", url: URL_R, suggestedFilename: "frame.bin" }, "SR1");
    complete(r, "G-F1");
    // A control tab's iframe: the tab session's first.
    file(r, "G-F2");
    r.fb.event("Page.downloadWillBegin", { frameId: "FRAME-2", guid: "G-F2", url: URL_C, suggestedFilename: "frame2.bin" }, `S-${tab.targetId}`);
    begin(r, "FRAME-2", "G-F2", URL_C, "frame2.bin");
    complete(r, "G-F2");
    await until(() => existsSync(join(r.readerDir, "G-F1")) && downloadEvents(r).length === 2);
    expect(downloadEvents(r).map((e) => (e as { id: string; tabId: number }).tabId)).toEqual([tab.tabId, tab.tabId]);
    expect(r.userFiles).toEqual([]);
  });

  it("a read that asked to deny downloads gets its download cancelled; a canceled control download is reported failed", async () => {
    const r = await rig();
    r.ws.say({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "deny" } });
    const tab = await r.b.createTab({ url: "about:blank" });
    await readTab(r, "R1", "SR1");
    begin(r, "R1", "G-D", URL_R, "r.pdf");
    await until(() => r.fb.cmds.some((c) => c.method === "Browser.cancelDownload"));
    expect(r.fb.cmds.find((c) => c.method === "Browser.cancelDownload")).toMatchObject({ params: { guid: "G-D" } });
    begin(r, tab.targetId!, "G-X", URL_C, "c.csv");
    r.fb.event("Browser.downloadProgress", { guid: "G-X", totalBytes: 4, receivedBytes: 1, state: "canceled" });
    await until(() => downloadEvents(r).length === 2);
    expect(downloadEvents(r)[1]).toMatchObject({ id: "G-X", state: "failed", error: "canceled" });
  });
});

describe("PipeBackend.browserPid (B3 Task 12)", () => {
  it("reports the browser's main process when it was given one, else nothing", async () => {
    const fb = new FakeBrowser();
    const withPid = await PipeBackend.open(fb.pipe, new TargetClaims(), { browserId: "dedicated:pid", version: VERSION, pid: 4242 });
    backends.push(withPid);
    expect(withPid.browserPid()).toBe(4242);
    const { b } = await open();
    expect(b.browserPid()).toBeUndefined();
  });
});
