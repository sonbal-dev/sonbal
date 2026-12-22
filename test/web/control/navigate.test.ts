// Page opening (B2 Task 9, design 5 6.9, S14). 9a: a PDF address is stopped at its response, so the tab stays on its page
// and never shows the PDF viewer; every other response is continued and the pattern is removed after the navigation.
// 9b: the load wait with an end-to-end deadline, the bot-check wait (never clicked), and an address that is a file. The
// browser is a FakeBackend whose Page.navigate plays a navigation as Chrome does; the clock is fake (sleeps move it).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toolset } from "../../../src/mcp/toolset.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import {
  CHALLENGE_STEP, CHALLENGE_WAIT_MS, FILE_NOTE, isPdfResponse, navigateTab, PDF_ADVICE, PDF_STOP_PATTERN, pdfStop,
} from "../../../src/web/control/navigate.js";
import type { RunningCall } from "../../../src/web/control/queue.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import type { Backend, DownloadDone, SendOptions } from "../../../src/web/control/types.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY: SessionKey = { client: "local|claude-code", name: "default" };

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let ts: ToolSession;
let tab: number;
let target: string;

/** What the page shows to the probe (title, text, address); a function of the fake time. */
let shows: () => { title: string; text: string; url?: string; ready?: boolean } = () => ({ title: "Next", text: "Hello" });

interface Serve {
  contentType?: string;
  status?: number;
  /** The frame the response pause names (default: the main frame). */
  frameId?: string;
  throwWhenFailed?: boolean;
  /** How long the server takes to answer (fake time). */
  slowMs?: number;
  /** "load": the page commits and loads; "commit": it commits and never loads; "file": the address is an attachment. */
  ends?: "load" | "commit" | "lifecycle" | "file" | "aborted";
  /** A load event of the page before, heard before the new one commits. */
  oldLoad?: boolean;
  /** The page opens an alert once it has loaded. */
  dialog?: boolean;
}

/**
 * The page opens a JavaScript dialog the debugger cannot answer: the tab's attach reports it, and the session's dialog
 * tracker blocks the tab, so its commands (Sonbal's own too) fail at the "dialogs" stage with blocked_by_dialog.
 */
async function openDialog(tabId: number): Promise<void> {
  backend.attachAnswer = (t) => (t === tabId ? { targetId: `T${t}`, blocked: { dialog: { type: "alert", message: "Hello", frameUrl: "https://work.example/" } } } : { targetId: `T${t}`, armed: true });
  ts.session.dialogs.sendBlocked(tabId);
  await vi.waitFor(() => { if (!ts.session.dialogs.blockFor(tabId)) throw new Error("not blocked yet"); });
}

/**
 * Page.navigate as Chrome plays it with a response-stage pattern on: the main frame's response pauses (Fetch.requestPaused
 * on the tab's root) and the navigation waits for Sonbal's answer. Failed: net::ERR_ABORTED and no commit; continued: the
 * frame commits at the new address and (by `ends`) loads.
 */
function serve(o: Serve = {}): void {
  let answer: ((method: string) => void) | undefined;
  backend.answer("Fetch.failRequest", () => { answer?.("fail"); return {}; });
  backend.answer("Fetch.continueRequest", () => { answer?.("continue"); return {}; });
  backend.answer("Page.navigate", async (tabId, _sid, params) => {
    const url = (params as { url: string }).url;
    if (o.slowMs) clock.advance(o.slowMs);
    if (o.oldLoad) backend.emit({ kind: "cdp", tabId, method: "Page.loadEventFired", params: { timestamp: 1 } });
    if (o.ends === "file" || o.ends === "aborted") {
      if (o.ends === "file") backend.emit({ kind: "cdp", tabId, method: "Page.downloadWillBegin", params: { frameId: target, guid: "G1", url, suggestedFilename: "report.bin" } });
      return { frameId: target, loaderId: "L1", errorText: "net::ERR_ABORTED" };
    }
    const decided = new Promise<string>((resolve) => { answer = resolve; });
    backend.emit({
      kind: "cdp", tabId, method: "Fetch.requestPaused",
      params: {
        requestId: "interception-job-1.0", request: { url, method: "GET", headers: {} }, frameId: o.frameId ?? target, resourceType: "Document",
        responseStatusCode: o.status ?? 200, responseHeaders: [{ name: "Content-Type", value: o.contentType ?? "text/html" }],
      },
    });
    if ((await decided) === "fail") {
      if (o.throwWhenFailed) throw new Error("net::ERR_ABORTED");
      return { frameId: target, loaderId: "L1", errorText: "net::ERR_ABORTED" };
    }
    backend.emit({ kind: "cdp", tabId, method: "Page.frameNavigated", params: { frame: { id: target, loaderId: "L1", url, securityOrigin: new URL(url).origin, mimeType: "text/html" }, type: "Navigation" } });
    if ((o.ends ?? "load") === "load") backend.emit({ kind: "cdp", tabId, method: "Page.loadEventFired", params: { timestamp: 2 } });
    if (o.dialog) await openDialog(tabId);
    if (o.ends === "lifecycle") backend.emit({ kind: "cdp", tabId, method: "Page.lifecycleEvent", params: { frameId: target, loaderId: "L1", name: "load", timestamp: 2 } });
    return { frameId: target, loaderId: "L1" };
  });
}

const methods = (): string[] => backend.sent.filter((s) => s.tabId === tab).map((s) => s.method);
const fetchAndNavigate = (): string[] => methods().filter((m) => m.startsWith("Fetch.") || m === "Page.navigate");
const deadline = (ms = 30_000): number => clock.now() + ms;

function stubRunning(): RunningCall & { steps: string[] } {
  const steps: string[] = [];
  return { id: "call_test", tab, signal: new AbortController().signal, steps, step: (t) => { steps.push(t); } };
}

/** A tab whose target id the session does not know (`""`), opened in the session. */
async function tabWithoutTarget(): Promise<number> {
  const make = backend.createTab.bind(backend);
  backend.createTab = async (o) => {
    const t = await make(o);
    return { ...t, targetId: undefined, armed: { ...t.armed, targetId: "" } } as unknown as Awaited<ReturnType<FakeBackend["createTab"]>>;
  };
  const t = await ts.session.openTab("https://work.example/two");
  backend.createTab = make;
  return t.tabId;
}

beforeEach(async () => {
  clock = fakeClock();
  shows = () => ({ title: "Next", text: "Hello" });
  backend = new FakeBackend();
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, gate, sessions);
  core.control = control;
  const toolset = new Toolset(core);
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  ts = await tools.open(KEY);
  const t = await ts.session.openTab("https://work.example/");
  tab = t.tabId;
  target = t.targetId ?? `T${tab}`;
  backend.answer("Runtime.evaluate", (_tab, _sid, params) => {
    const expr = String((params as { expression?: string }).expression ?? "");
    if (expr.includes("devicePixelRatio")) return { result: { type: "number", value: 1 } };
    const p = shows();
    return { result: { type: "object", value: { title: p.title, text: p.text, length: p.text.length, ready: p.ready, url: p.url ?? "https://work.example/next" } } };
  });
  backend.sent.length = 0;
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("isPdfResponse", () => {
  it("reads the Content-Type header in any case, with or without parameters", () => {
    expect(isPdfResponse([{ name: "Content-Type", value: "application/pdf" }])).toBe(true);
    expect(isPdfResponse([{ name: "content-type", value: " Application/PDF; qs=0.9" }])).toBe(true);
    expect(isPdfResponse([{ name: "Content-Type", value: "text/html; charset=utf-8" }])).toBe(false);
    expect(isPdfResponse([{ name: "X-Content-Type", value: "application/pdf" }])).toBe(false);
    expect(isPdfResponse(undefined)).toBe(false);
  });
});

describe("navigateTab: the PDF stop", () => {
  it("a PDF address: kind pdf with the advice, Fetch.failRequest sent, the tab's URL unchanged, the next command works", async () => {
    serve({ contentType: "application/pdf" });
    const r = await navigateTab(ts, tab, "https://work.example/report.pdf", { deadline: deadline() });
    expect(r).toEqual({ kind: "pdf", url: "https://work.example/report.pdf", advice: PDF_ADVICE });
    expect(PDF_ADVICE).toBe("PDF pages are not driven: read it with read_url, or fetch it with sonbal.fetchFile in browser_run");
    const fail = backend.sent.find((s) => s.method === "Fetch.failRequest");
    expect(fail).toMatchObject({ tabId: tab, sessionId: undefined, params: { requestId: "interception-job-1.0", errorReason: "Aborted" } });
    expect(ts.session.owned().find((t) => t.tabId === tab)?.url).toBe("https://work.example/");
    // The pattern went on before the navigation and came off after it.
    expect(methods()).toEqual(["Fetch.enable", "Page.navigate", "Fetch.failRequest", "Fetch.disable"]);
    expect(backend.sent[0]!.params).toEqual({ patterns: [PDF_STOP_PATTERN] });
    backend.answer("Runtime.evaluate", () => ({ result: { type: "number", value: 2 } }));
    await expect(ts.session.command(tab, "Runtime.evaluate", { expression: "1+1" })).resolves.toEqual({ result: { type: "number", value: 2 } });
  });

  it("a non-PDF response with the pattern on is continued, and the pattern is removed afterwards", async () => {
    serve({ contentType: "text/html; charset=utf-8", status: 200 });
    const r = await navigateTab(ts, tab, "https://work.example/next", { deadline: deadline() });
    expect(r).toMatchObject({ kind: "page", url: "https://work.example/next", status: 200, challenge: "none" });
    expect(fetchAndNavigate()).toEqual(["Fetch.enable", "Page.navigate", "Fetch.continueRequest", "Fetch.disable"]);
    expect(backend.sent.find((s) => s.method === "Fetch.continueRequest")?.params).toEqual({ requestId: "interception-job-1.0" });
  });

  it("a PDF in a frame of the page is not the navigation: it is continued", async () => {
    serve({ contentType: "application/pdf", frameId: "SUBFRAME" });
    const r = await navigateTab(ts, tab, "https://work.example/with-frame", { deadline: deadline() });
    expect(r.kind).toBe("page");
    expect(methods()).toContain("Fetch.continueRequest");
    expect(methods()).not.toContain("Fetch.failRequest");
  });

  it("a browser that fails Page.navigate for the stopped PDF still answers kind pdf", async () => {
    serve({ contentType: "application/pdf", throwWhenFailed: true });
    const r = await navigateTab(ts, tab, "https://work.example/report.pdf", { deadline: deadline() });
    expect(r).toMatchObject({ kind: "pdf", url: "https://work.example/report.pdf" });
    expect(methods().at(-1)).toBe("Fetch.disable");
  });

  it("a navigation that fails still removes the pattern", async () => {
    backend.answer("Page.navigate", () => { throw new Error("Cannot navigate to invalid URL"); });
    await expect(navigateTab(ts, tab, "notaurl", { deadline: deadline() })).rejects.toThrow();
    expect(methods()).toEqual(["Fetch.enable", "Page.navigate", "Fetch.disable"]);
  });

  it("a tab of another session is refused before any pattern goes on", async () => {
    backend.tabList.push(tabOf(9, { url: "https://user.example/" }));
    await expect(navigateTab(ts, 9, "https://work.example/x", { deadline: deadline() })).rejects.toMatchObject({ cause: "tab_not_owned" });
    expect(backend.sent).toEqual([]);
  });

  it("a tab whose target id is unknown: the main frame is read from Page.getFrameTree, and its PDF is stopped", async () => {
    const other = await tabWithoutTarget();
    backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAINFRAME", loaderId: "L0", url: "https://work.example/two" } } }));
    const keep = { target, tab };
    target = "MAINFRAME";
    tab = other;
    serve({ contentType: "application/pdf" });
    const r = await navigateTab(ts, other, "https://work.example/report.pdf", { deadline: deadline() }).finally(() => { ({ target } = keep); });
    expect(r.kind).toBe("pdf");
    expect(methods()).toContain("Page.getFrameTree");
  });

  it("a tab whose main frame cannot be read: a PDF in any frame is stopped, and the log says why", async () => {
    const other = await tabWithoutTarget();
    backend.answer("Page.getFrameTree", () => { throw new Error("no frame tree"); });
    tab = other;
    serve({ contentType: "application/pdf", frameId: "WHATEVER" });
    const r = await navigateTab(ts, other, "https://work.example/report.pdf", { deadline: deadline() });
    expect(r.kind).toBe("pdf");
    expect(readAll(core.paths.logs)).toContain(`the main frame of tab ${other} is not known: a PDF in any of its frames is stopped`);
  });

  it("two PDF stops on one tab (two navigations at once) are two owners: both hear the stop, and removing one keeps the other on", async () => {
    const first = await pdfStop(ts.session, tab, target);
    const second = await pdfStop(ts.session, tab, target);
    backend.emit({
      kind: "cdp", tabId: tab, method: "Fetch.requestPaused",
      params: { requestId: "r9", request: { url: "https://work.example/b.pdf" }, frameId: target, resourceType: "Document", responseStatusCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/pdf" }] },
    });
    expect(first.stopped()).toBe("https://work.example/b.pdf");
    expect(second.stopped()).toBe("https://work.example/b.pdf");
    expect(methods().filter((m) => m === "Fetch.failRequest")).toHaveLength(1);
    await first.remove();
    expect(methods().filter((m) => m === "Fetch.disable")).toEqual([]);
    await second.remove();
    expect(methods().at(-1)).toBe("Fetch.disable");
  });
});

describe("navigateTab: the load", () => {
  it("a page loads: kind page, with url, title and status", async () => {
    serve({ status: 200 });
    shows = () => ({ title: "Next page", text: "Welcome", url: "https://work.example/next" });
    const r = await navigateTab(ts, tab, "https://work.example/next", { deadline: deadline() });
    expect(r).toEqual({ kind: "page", url: "https://work.example/next", title: "Next page", status: 200, challenge: "none" });
  });

  it("a load event of the page before does not end the wait; the new page's lifecycle load does", async () => {
    serve({ oldLoad: true, ends: "lifecycle" });
    const r = await navigateTab(ts, tab, "https://work.example/next", { deadline: deadline() });
    expect(r.kind).toBe("page");
    serve({ oldLoad: true, ends: "commit" });
    await expect(navigateTab(ts, tab, "https://work.example/next", { deadline: deadline() })).rejects.toMatchObject({ cause: "unreachable" });
  });

  it("a page that can be used is given over after 10 s though its load event hangs; one still being read in is waited for", async () => {
    serve({ ends: "commit" });
    shows = () => ({ title: "Map", text: "Cafe ".repeat(60), ready: true });
    const start = clock.now();
    expect(await navigateTab(ts, tab, "https://work.example/map", { deadline: deadline() })).toMatchObject({ kind: "page", title: "Map", still_loading: true });
    expect(clock.now() - start).toBeLessThan(12_000);
    expect(await navigateTab(ts, tab, "https://work.example/map", { deadline: deadline(5_000) })).toMatchObject({ still_loading: true });
    shows = () => ({ title: "Map", text: "Cafe ".repeat(60), ready: false });
    await expect(navigateTab(ts, tab, "https://work.example/map", { deadline: deadline() })).rejects.toMatchObject({ cause: "unreachable" });
  });

  it("the deadline counts the server's slow answer", async () => {
    serve({ slowMs: 25_000, ends: "commit" });
    const start = clock.now();
    const e = await navigateTab(ts, tab, "https://work.example/slow", { deadline: deadline(30_000) }).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "unreachable" });
    expect((e as Error).message).toContain("within 30 s");
    // 25 s went to the server; the load was waited for only the 5 s left.
    expect(clock.now() - start).toBeGreaterThanOrEqual(30_000);
    expect(clock.now() - start).toBeLessThan(31_000);
    expect(methods().at(-1)).toBe("Fetch.disable");
  });
});

describe("navigateTab: a dialog, an abort, the bound", () => {
  it("a dialog the page opens at load: the navigation fails blocked_by_dialog, not a page with a stale title", async () => {
    serve({ dialog: true });
    await expect(navigateTab(ts, tab, "https://work.example/next", { deadline: deadline() })).rejects.toMatchObject({ cause: "blocked_by_dialog" });
    expect(methods().at(-1)).toBe("Fetch.disable");
  });

  it("a dialog that opens while a bot check is waited for ends the wait at once with blocked_by_dialog", async () => {
    serve();
    let probes = 0;
    backend.answer("Runtime.evaluate", async () => {
      // The dialog opens while the first probe is answered: the next probe is refused at the gate.
      if (++probes === 1) await openDialog(tab);
      return { result: { type: "object", value: { title: "Just a moment...", text: "Checking your browser", length: 21, url: "https://work.example/gate" } } };
    });
    const start = clock.now();
    await expect(navigateTab(ts, tab, "https://work.example/gate", { deadline: deadline(120_000) })).rejects.toMatchObject({ cause: "blocked_by_dialog" });
    expect(clock.now() - start).toBeLessThan(2_000);
    expect(methods()).not.toContain("Page.captureScreenshot");
  });

  it("the running call's abort stops the load wait", async () => {
    serve({ ends: "commit" });
    const ac = new AbortController();
    const running = { ...stubRunning(), signal: ac.signal };
    const send = backend.send.bind(backend);
    backend.send = async (t, sid, m, p) => {
      const r = await send(t, sid, m, p);
      if (m === "Page.navigate") ac.abort(new Error("call cancelled"));
      return r;
    };
    const start = clock.now();
    await expect(navigateTab(ts, tab, "https://work.example/next", { deadline: deadline(), running })).rejects.toThrow("call cancelled");
    expect(clock.now() - start).toBeLessThan(1_000);
  });

  it("Page.navigate is bounded by the time left of the deadline", async () => {
    serve({});
    const bounds: unknown[] = [];
    const send = backend.send.bind(backend);
    (backend as Backend).send = (t: number, sid: string | undefined, m: string, p?: object, o?: SendOptions) => { if (m === "Page.navigate") bounds.push(o); return send(t, sid, m, p); };
    clock.advance(0);
    await navigateTab(ts, tab, "https://work.example/next", { deadline: deadline(12_345) });
    expect(bounds).toEqual([{ timeoutMs: 12_345 }]);
  });
});

describe("navigateTab: the bot check", () => {
  it("a bot check that clears at 12 s: challenge waited, nothing clicked (no Input.* sent)", async () => {
    serve();
    const start = clock.now();
    shows = () => (clock.now() - start < 12_000
      ? { title: "Just a moment...", text: "Checking your browser before accessing the site." }
      : { title: "Shop", text: "Welcome to the shop", url: "https://work.example/shop" });
    const running = stubRunning();
    const r = await navigateTab(ts, tab, "https://work.example/shop", { deadline: deadline(60_000), running });
    expect(r).toEqual({ kind: "page", url: "https://work.example/shop", title: "Shop", status: 200, challenge: "waited" });
    expect(running.steps).toEqual([CHALLENGE_STEP]);
    expect(CHALLENGE_STEP).toBe("waiting for the bot check to clear (up to 30 s)");
    expect(clock.now() - start).toBeGreaterThanOrEqual(12_000);
    expect(clock.now() - start).toBeLessThan(14_000);
    expect(methods().filter((m) => m.startsWith("Input."))).toEqual([]);
  });

  it("one still there at 30 s: needs_user with a screenshot", async () => {
    serve();
    shows = () => ({ title: "Just a moment...", text: "Verify you are human", url: "https://work.example/gate" });
    backend.answer("Page.getLayoutMetrics", () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 }, cssContentSize: { x: 0, y: 0, width: 800, height: 600 } }));
    backend.answer("Page.captureScreenshot", () => ({ data: Buffer.from("not really a png").toString("base64") }));
    const start = clock.now();
    const r = await navigateTab(ts, tab, "https://work.example/gate", { deadline: deadline(120_000) });
    expect(r).toMatchObject({ kind: "needs_user", url: "https://work.example/gate", next_step: `the user passes the check in the browser (browser_tabs show ${tab}), then call again` });
    if (r.kind !== "needs_user") throw new Error("not needs_user");
    expect(r.shot?.mime).toBe("image/png");
    expect(clock.now() - start).toBeGreaterThanOrEqual(CHALLENGE_WAIT_MS);
    expect(clock.now() - start).toBeLessThan(CHALLENGE_WAIT_MS + 2_000);
    expect(methods().filter((m) => m.startsWith("Input."))).toEqual([]);
  });

  it("waitForChallenge false: a bot check is needs_user at once", async () => {
    serve();
    shows = () => ({ title: "Just a moment...", text: "Verify you are human" });
    backend.answer("Page.getLayoutMetrics", () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 } }));
    backend.answer("Page.captureScreenshot", () => ({ data: Buffer.from("x").toString("base64") }));
    const start = clock.now();
    const r = await navigateTab(ts, tab, "https://work.example/gate", { deadline: deadline(), waitForChallenge: false });
    expect(r.kind).toBe("needs_user");
    expect(clock.now() - start).toBeLessThan(1_000);
  });

  it("a screenshot that fails still answers needs_user, without the image and with a note", async () => {
    serve();
    shows = () => ({ title: "Just a moment...", text: "Verify you are human" });
    backend.answer("Page.getLayoutMetrics", () => { throw new Error("the tab is busy"); });
    const r = await navigateTab(ts, tab, "https://work.example/gate", { deadline: deadline(), waitForChallenge: false });
    expect(r).toMatchObject({ kind: "needs_user", shot_note: "the screenshot failed: the tab is busy" });
    if (r.kind === "needs_user") expect(r.shot).toBeUndefined();
  });

  it("a bot check that clears into a PDF answers pdf", async () => {
    serve();
    let probes = 0;
    shows = () => {
      if (++probes === 2) {
        backend.emit({
          kind: "cdp", tabId: tab, method: "Fetch.requestPaused",
          params: { requestId: "r2", request: { url: "https://work.example/file.pdf" }, frameId: target, resourceType: "Document", responseStatusCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/pdf" }] },
        });
      }
      return { title: "Just a moment...", text: "Checking your browser" };
    };
    const r = await navigateTab(ts, tab, "https://work.example/gate", { deadline: deadline(120_000) });
    expect(r).toEqual({ kind: "pdf", url: "https://work.example/file.pdf", advice: PDF_ADVICE });
  });

  it("a bot check that clears waits for the page it went to to load", async () => {
    serve();
    const start = clock.now();
    let probes = 0;
    let loaded = false;
    shows = () => {
      // The check sends the tab on at the second probe: the new page commits at once and loads at 4 s.
      if (++probes === 2) backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: target, loaderId: "L2", url: "https://work.example/shop" }, type: "Navigation" } });
      return probes < 2 ? { title: "Just a moment...", text: "Checking your browser" } : { title: "Shop", text: "Welcome", url: "https://work.example/shop" };
    };
    const sleep = clock.sleep.bind(clock);
    clock.sleep = async (ms) => {
      await sleep(ms);
      if (probes >= 2 && !loaded && clock.now() - start >= 4_000) { loaded = true; backend.emit({ kind: "cdp", tabId: tab, method: "Page.loadEventFired", params: { timestamp: 3 } }); }
    };
    const r = await navigateTab(ts, tab, "https://work.example/gate", { deadline: deadline(120_000) });
    expect(r).toMatchObject({ kind: "page", url: "https://work.example/shop", title: "Shop", challenge: "waited" });
    expect(loaded).toBe(true);
    expect(clock.now() - start).toBeGreaterThanOrEqual(4_000);
  });
});

describe("navigateTab: an address that is a file", () => {
  it("an attachment address: kind file, once the injected waitDownload answers", async () => {
    serve({ ends: "file" });
    const done: DownloadDone = { path: "/workspace/report.bin", name: "report.bin", size: 2048, mime: "application/octet-stream" };
    const asked: { tab: number; since: number; deadline: number }[] = [];
    const start = clock.now();
    const end = deadline();
    const r = await navigateTab(ts, tab, "https://work.example/dl", {
      deadline: end,
      waitDownload: async (t, o) => { asked.push({ tab: t, ...o }); return done; },
    });
    expect(r).toEqual({ kind: "file", download: done, note: FILE_NOTE });
    expect(FILE_NOTE).toBe("the address was a file, not a page");
    expect(asked).toEqual([{ tab, since: start, deadline: end }]);
  });

  it("without waitDownload: bad_request, the address is a file", async () => {
    serve({ ends: "file" });
    await expect(navigateTab(ts, tab, "https://work.example/dl", { deadline: deadline() })).rejects.toMatchObject({ cause: "bad_request", message: "the address is a file" });
  });

  it("net::ERR_ABORTED with no download within 2 s: the page did not open", async () => {
    serve({ ends: "aborted" });
    const start = clock.now();
    await expect(navigateTab(ts, tab, "https://work.example/x", { deadline: deadline() })).rejects.toMatchObject({ cause: "bad_request", message: "the page did not open: net::ERR_ABORTED" });
    expect(clock.now() - start).toBeGreaterThanOrEqual(2_000);
    expect(clock.now() - start).toBeLessThan(3_000);
  });
});
