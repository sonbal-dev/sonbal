import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { ExtensionBackend, type ExtensionHubLike } from "../../../src/web/control/ext-backend.js";
import { CommandTimeoutError, type Backend, type BackendEvent } from "../../../src/web/control/types.js";
import { ExtensionFailure, NoAnswerError, type Connection } from "../../../src/web/extension/hub.js";
import { CONTROL_TIMEOUT_MS, PASS_REQUEST_MS, type DialogAnswers } from "../../../src/web/extension/protocol.js";
import { VERSION } from "../../../src/version.js";
import { fakeClock } from "../../helpers/clock.js";
import { closeFakeExtensions, pairExtension, sendAnswer, sendEvent, serveHub, type FakeExtension } from "../../helpers/fake-extension.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any
type Core = Awaited<ReturnType<typeof testCore>>;

const UA = "Mozilla/5.0 (Test) Chrome/157.0.0.0 Safari/537.36";
let core: Core;
let end: Awaited<ReturnType<typeof serveHub>>;
let ext: FakeExtension;
/** Every message the extension got, in order. */
let got: Msg[];
/** How the fake extension answers a control op (default: `{}`); it may send an error or stay silent. */
let reply: (m: Msg) => void;

async function start(o: { userAgent?: string } = {}): Promise<{ backend: ExtensionBackend; conn: ReturnType<Core["extension"]["connected"]>[number] }> {
  core = await testCore({ clock: fakeClock() });
  end = await serveHub(core.extension);
  ext = await pairExtension(end, { build: VERSION, ...(o.userAgent !== undefined ? { userAgent: o.userAgent } : {}) });
  got = [];
  reply = (m) => sendAnswer(ext, m.id, {});
  ext.ws.on("message", (data) => {
    const m = JSON.parse(String(data)) as Msg;
    if (m.op === "welcome" || m.op === "challenge") return;
    got.push(m);
    if (typeof m.id === "string" && m.op !== "cancel" && m.op !== "reload") reply(m);
  });
  const conn = core.extension.connected()[0]!;
  return { backend: new ExtensionBackend(core.extension, conn), conn };
}

const fail = (m: Msg, cause: string, message: string): void => ext.send({ id: m.id, ok: false, error: { cause, message } });
/** A short pause, only before checking that something did NOT happen (a wait for what must happen uses until). */
const settle = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Waits for `check` to pass: what crosses the socket takes as long as a loaded machine needs, never a fixed pause. */
const until = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 10_000, interval: 5 });

beforeEach(() => { got = []; });
afterEach(async () => {
  closeFakeExtensions();
  await end?.stop();
  await core?.close();
});

describe("ExtensionBackend clipboard", () => {
  const osFake = (): { os: NonNullable<ConstructorParameters<typeof ExtensionBackend>[2]>["os"]; writes: { text: string; o: unknown }[]; reads: number } => {
    const out = { writes: [] as { text: string; o: unknown }[], reads: 0, os: undefined as unknown as NonNullable<ConstructorParameters<typeof ExtensionBackend>[2]>["os"] };
    out.os = { write: async (text, o) => { out.writes.push({ text, o }); }, read: async () => { out.reads++; return { kind: "text", text: "from the OS" }; } };
    return out;
  };

  it("writeClipboard asks clipboard.write with the text and sends nothing to the OS", async () => {
    const { conn } = await start();
    const fake = osFake();
    const backend = new ExtensionBackend(core.extension, conn, { os: fake.os });
    await backend.writeClipboard("hello", { timeoutMs: 4_000 });
    expect(got.filter((m) => m.op === "clipboard.write")).toMatchObject([{ op: "clipboard.write", text: "hello" }]);
    expect(fake.writes).toEqual([]);
  });

  it("a write the extension cannot do falls back to the OS writer", async () => {
    const { conn } = await start();
    const fake = osFake();
    reply = (m) => fail(m, "upstream_error", "offscreen failed");
    const backend = new ExtensionBackend(core.extension, conn, { os: fake.os });
    await backend.writeClipboard("plain", { timeoutMs: 4_000 });
    expect(fake.writes).toEqual([{ text: "plain", o: { timeoutMs: 4_000 } }]);
  });

  it("a write the extension did not answer in time fails: no OS fallback (the extension may still write late)", async () => {
    const { conn } = await start();
    const fake = osFake();
    reply = () => { /* silent */ };
    const backend = new ExtensionBackend(core.extension, conn, { os: fake.os });
    await expect(backend.writeClipboard("late", { timeoutMs: 60 })).rejects.toBeInstanceOf(NoAnswerError);
    expect(fake.writes).toEqual([]);
  });

  it("a secret goes by the OS writer only (it keeps the entry out of the history)", async () => {
    const { conn } = await start();
    const fake = osFake();
    const backend = new ExtensionBackend(core.extension, conn, { os: fake.os });
    await backend.writeClipboard("the secret", { timeoutMs: 4_000, secret: true });
    expect(got.filter((m) => m.op === "clipboard.write")).toEqual([]);
    expect(fake.writes).toEqual([{ text: "the secret", o: { timeoutMs: 4_000, secret: true } }]);
  });

  it("readClipboard reads by the OS, not by the extension (no clipboardRead permission)", async () => {
    const { conn } = await start();
    const fake = osFake();
    const backend = new ExtensionBackend(core.extension, conn, { os: fake.os });
    expect(await backend.readClipboard({ timeoutMs: 4_000 })).toEqual({ kind: "text", text: "from the OS" });
    expect(fake.reads).toBe(1);
    expect(got.filter((m) => String(m.op).startsWith("clipboard"))).toEqual([]);
  });
});

describe("ExtensionBackend requests", () => {
  it("dbg.send's onAnswer runs as its answer frame is read, before an event frame read after it is heard, and once (Task 27)", async () => {
    const { backend } = await start();
    const order: string[] = [];
    backend.on((e) => { if (e.kind === "cdp") order.push(`event ${e.method}`); });
    reply = (m) => {
      if (m.op !== "dbg.send") { sendAnswer(ext, m.id, {}); return; }
      if (m.method === "DOM.getDocument") { fail(m, "upstream_error", "nope"); return; }
      // The extension's order: the answer, then an event of the tab, back to back.
      sendAnswer(ext, m.id, { frameTree: { frame: { id: "F" } } });
      sendEvent(ext, { kind: "cdp", tabId: 7, method: "Runtime.executionContextCreated", params: { context: { id: 1 } } });
    };
    await backend.send(7, undefined, "Page.getFrameTree", {}, { onAnswer: () => order.push("answer") });
    await vi.waitFor(() => expect(order).toContain("event Runtime.executionContextCreated"));
    expect(order).toEqual(["answer", "event Runtime.executionContextCreated"]);
    let errs = 0;
    await backend.send(7, undefined, "DOM.getDocument", {}, { onAnswer: () => { errs++; } }).catch(() => undefined);
    expect(errs).toBe(1);
  });

  it("createTab asks for no debugger only when attach is false (the quiet-mode comparison)", async () => {
    const { backend } = await start();
    reply = (m) => sendAnswer(ext, m.id, { tabId: 9, windowId: 1, url: "https://c.example.test/", title: "", muted: false, active: false, attachable: true });
    await backend.createTab({ url: "https://c.example.test/", newWindow: { focused: false } });
    await backend.createTab({ url: "https://c.example.test/", attach: false });
    expect(got.filter((m) => m.op === "tabs.create").map((m) => m.attach)).toEqual([undefined, false]);
  });

  it("sends each op with its payload and returns the answer", async () => {
    const { backend } = await start();
    const tab = { tabId: 7, windowId: 1, url: "https://a.example.test/", title: "A", muted: false, active: false, attachable: true };
    const armed = { targetId: "T7", armed: true };
    const answers: Record<string, unknown> = {
      "dbg.attach": armed, "tabs.list": [tab], "tabs.create": { ...tab, armed }, "tabs.update": tab, "windows.get": { windowId: 1, left: 0, top: 0, width: 800, height: 600, state: "normal", focused: false },
      "perms.get": { notifications: "ask" }, "windows.update": { windowId: 1, left: 5, top: 0, width: 800, height: 600, state: "normal", focused: true }, "dbg.send": { result: 1 },
    };
    reply = (m) => sendAnswer(ext, m.id, answers[m.op] ?? {});

    expect(await backend.attach(7)).toEqual(armed);
    await backend.detach(7);
    expect(await backend.send(7, "S1", "Page.enable", { a: 1 })).toEqual({ result: 1 });
    await backend.send(7, undefined, "Page.reload");
    expect(await backend.tabs({ all: true })).toEqual([tab]);
    await backend.tabs();
    expect(await backend.createTab({ url: "https://a.example.test/", windowId: 3, newWindow: { focused: false } })).toEqual({ ...tab, armed });
    expect(await backend.updateTab(7, { url: "https://b.example.test/", muted: true })).toEqual(tab);
    await backend.closeTab(7);
    await backend.reloadTab(7);
    expect((await backend.window(1))?.windowId).toBe(1);
    expect((await backend.updateWindow(1, { left: 5, focused: true, state: "normal" })).left).toBe(5);
    await backend.allowPopups(["https://a.example.test/*"]);
    await backend.clearPopups(["https://a.example.test/*"]);
    await backend.clearPopups([], { all: true });
    await backend.setPermissions("https://a.example.test", ["notifications"], "block");
    expect(await backend.getPermissions("https://a.example.test", ["notifications"])).toEqual({ notifications: "ask" });
    await backend.hookSites(["a.example.test"]);

    const sent = got.map(({ id: _id, ...rest }) => rest);
    expect(sent).toEqual([
      { op: "dbg.attach", tabId: 7 }, { op: "dbg.detach", tabId: 7 },
      { op: "dbg.send", tabId: 7, sessionId: "S1", method: "Page.enable", params: { a: 1 } }, { op: "dbg.send", tabId: 7, method: "Page.reload" },
      { op: "tabs.list", all: true }, { op: "tabs.list" },
      { op: "tabs.create", url: "https://a.example.test/", windowId: 3, newWindow: { focused: false } },
      { op: "tabs.update", tabId: 7, url: "https://b.example.test/", muted: true }, { op: "tabs.close", tabId: 7 }, { op: "tabs.reload", tabId: 7 },
      { op: "windows.get", windowId: 1 }, { op: "windows.update", windowId: 1, left: 5, focused: true, state: "normal" },
      { op: "popups.allow", patterns: ["https://a.example.test/*"] }, { op: "popups.clear", patterns: ["https://a.example.test/*"] },
      { op: "popups.clear", patterns: [], all: true },
      { op: "perms.set", origin: "https://a.example.test", permissions: ["notifications"], setting: "block" },
      { op: "perms.get", origin: "https://a.example.test", permissions: ["notifications"] }, { op: "hook.sites", sites: ["a.example.test"] },
    ]);
  });

  it("browserId is the pairing's id (a reconnect of the same browser is the same browser)", async () => {
    const { backend, conn } = await start();
    expect(backend.browserId).toBe(conn.pairing.id);
  });

  it("window() is undefined when the window is gone", async () => {
    const { backend } = await start();
    reply = (m) => ext.send({ id: m.id, ok: true, result: null });
    expect(await backend.window(9)).toBeUndefined();
  });

  it("pushSessions sends control.sessions with the session ids, labels and the dialog answers", async () => {
    const { backend } = await start();
    const answers: DialogAnswers = { alert: "accept", confirm: "dismiss", beforeunload: "accept", prompt: "default" };
    backend.pushSessions([{ sessionId: "0123456789ab", label: "client / default", tabs: [1, 2] }], answers);
    backend.pushSessions([]);
    await until(() => expect(got).toHaveLength(2));
    expect(got.map(({ id: _id, ...rest }) => rest)).toEqual([
      { op: "control.sessions", sessions: [{ sessionId: "0123456789ab", label: "client / default", tabs: [1, 2] }], answers },
      { op: "control.sessions", sessions: [] },
    ]);
  });

  it("a request that is not answered in 10 s is unreachable with the hub's own text", async () => {
    const { backend } = await start();
    reply = () => undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = backend.attach(5).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(CONTROL_TIMEOUT_MS);
      const err = await pending;
      expect(err).toBeInstanceOf(SonbalError);
      expect(err).toMatchObject({ cause: "unreachable", message: "the browser did not answer dbg.attach within 10 s (tab 5)" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a dbg.attach the extension did not answer in time is detached, so the extension keeps no tab the daemon counts as failed (GF round 1)", async () => {
    const { backend } = await start();
    const ops: { op: string; tabId?: unknown }[] = [];
    reply = (m) => { ops.push({ op: m.op as string, tabId: (m as { tabId?: unknown }).tabId }); if (m.op === "dbg.detach") sendAnswer(ext, m.id, {}); };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = backend.attach(5).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(CONTROL_TIMEOUT_MS);
      expect(await pending).toMatchObject({ cause: "unreachable" });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(ops).toEqual([{ op: "dbg.attach", tabId: 5 }, { op: "dbg.detach", tabId: 5 }]));
  });

  it("an extension that is gone is unreachable", async () => {
    const { backend } = await start();
    const seen: BackendEvent[] = [];
    backend.on((e) => seen.push(e));
    ext.ws.close();
    // The hub has dropped the connection once it tells the link went down.
    await until(() => expect(seen).toContainEqual({ kind: "link", up: false }));
    expect(backend.connected()).toBe(false);
    await expect(backend.tabs()).rejects.toMatchObject({ cause: "unreachable" });
  });
});

describe("ExtensionBackend failures", () => {
  it("an attach cancelled by a detach (extension cause detached) is unattachable, with the extension's message", async () => {
    const { backend } = await start();
    reply = (m) => fail(m, "detached", "the tab was detached while it was being attached");
    await expect(backend.attach(4)).rejects.toMatchObject({ cause: "unattachable", message: "the tab was detached while it was being attached" });
  });

  it("a refusal with paused_by_user keeps that cause; unattachable stays; another op's detached is not changed", async () => {
    const { backend } = await start();
    reply = (m) => fail(m, "paused_by_user", "the user paused this session's control of the tab");
    await expect(backend.attach(4)).rejects.toMatchObject({ cause: "paused_by_user", message: "the user paused this session's control of the tab" });
    reply = (m) => fail(m, "unattachable", "Chrome lists no debugging target for this tab");
    await expect(backend.attach(4)).rejects.toMatchObject({ cause: "unattachable" });
    reply = (m) => fail(m, "detached", "gone");
    await expect(backend.send(4, undefined, "Page.enable")).rejects.toMatchObject({ cause: "upstream_error", message: "gone" });
  });

  it("an older extension (does not know the request) is extension_outdated, and is told to reload once per connection", async () => {
    const { backend } = await start();
    reply = (m) => fail(m, "bad_request", `the extension does not know the request ${m.op}`);
    const a = await backend.tabs().catch((e: unknown) => e);
    const b = await backend.closeTab(3).catch((e: unknown) => e);
    for (const e of [a, b]) expect(e).toMatchObject({ cause: "extension_outdated", message: expect.stringContaining("told to reload") });
    await settle();
    expect(got.filter((m) => m.op === "reload")).toHaveLength(1);
    expect(got.map((m) => m.op)).toEqual(["tabs.list", "reload", "tabs.close"]);
  });

  it("the extension's own cause stays out of the failure's extra, which reaches the agent (it is a field of the error)", async () => {
    const { backend } = await start();
    reply = (m) => fail(m, "detached", "gone");
    const err = await backend.send(4, undefined, "Page.enable").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionFailure);
    expect((err as ExtensionFailure).extensionCause).toBe("detached");
    expect(JSON.stringify((err as SonbalError).extra)).not.toContain("detached");
    expect(Object.keys((err as SonbalError).extra)).not.toContain("ext_cause");
  });

  it("the hub's reload and the backend's never both reach one connection", async () => {
    const { backend, conn } = await start();
    expect(core.extension.sendReload(conn)).toBe(true);
    expect(core.extension.sendReload(conn)).toBe(false);
    reply = (m) => fail(m, "bad_request", `the extension does not know the request ${m.op}`);
    await backend.tabs().catch(() => undefined);
    await settle();
    expect(got.filter((m) => m.op === "reload")).toHaveLength(1);
  });

  it("a bad_request that is not about an unknown op stays a bad_request and sends no reload", async () => {
    const { backend } = await start();
    reply = (m) => fail(m, "bad_request", "tabs.close needs a tabId");
    await expect(backend.closeTab(3)).rejects.toMatchObject({ cause: "bad_request" });
    await settle();
    expect(got.some((m) => m.op === "reload")).toBe(false);
  });
});

describe("ExtensionBackend send with its own bound (P20)", () => {
  it("timeoutMs is the request's limit; past it the command fails with CommandTimeoutError (not NoAnswerError) and the extension is told to cancel", async () => {
    const { backend } = await start();
    const request = vi.spyOn(core.extension, "request");
    reply = () => {};
    const e = await backend.send(7, undefined, "Page.captureScreenshot", { format: "png" }, { timeoutMs: 60 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CommandTimeoutError);
    expect(e).not.toBeInstanceOf(NoAnswerError);
    expect(e).toMatchObject({ cause: "unreachable", message: "the browser did not answer Page.captureScreenshot within 60 ms (tab 7)" });
    expect(request.mock.lastCall![3]).toMatchObject({ timeoutMs: 60 });
    await vi.waitFor(() => expect(got.some((m) => m.op === "cancel")).toBe(true));
    // Without a bound: CONTROL_TIMEOUT_MS, and a late answer is the hub's own NoAnswerError (it marks the tab).
    reply = (m) => sendAnswer(ext, m.id, { ok: 1 });
    expect(await backend.send(7, undefined, "Runtime.evaluate", {})).toEqual({ ok: 1 });
    expect(request.mock.lastCall![3]).toMatchObject({ timeoutMs: CONTROL_TIMEOUT_MS });
  });
});

describe("ExtensionBackend identity and events", () => {
  it("label, caps and kind", async () => {
    const { backend } = await start();
    expect(backend.kind).toBe("extension");
    expect(backend.label).toBe("Chrome 157 (your browser)");
    expect(backend.caps).toEqual({ mute: true, popups: "per_site", pageHook: true, userTabs: true });
    expect(backend.connected()).toBe(true);
    expect(typeof (backend as Backend).passWarning).toBe("function");
  });

  it("passWarning sends pass.start {tabId, kind, host} with PASS_REQUEST_MS, the one exception to CONTROL_TIMEOUT_MS, and answers what the extension said", async () => {
    const { backend } = await start();
    const request = vi.spyOn(core.extension, "request");
    reply = (m) => sendAnswer(ext, m.id, m.op === "pass.start" ? { passed: false, why: "the user was using the computer", pressed: true } : {});
    expect(await backend.passWarning(7, "https_first", "plain.example")).toEqual({ passed: false, why: "the user was using the computer", pressed: true });
    expect(got.find((m) => m.op === "pass.start")).toMatchObject({ op: "pass.start", tabId: 7, kind: "https_first", host: "plain.example" });
    expect(request.mock.calls.find((c) => c[1] === "pass.start")![3]).toMatchObject({ timeoutMs: PASS_REQUEST_MS });
    expect(PASS_REQUEST_MS).toBe(30_000);
    await backend.tabs();
    expect(request.mock.calls.find((c) => c[1] === "tabs.list")![3]).toMatchObject({ timeoutMs: CONTROL_TIMEOUT_MS });
    reply = (m) => sendAnswer(ext, m.id, { passed: true });
    expect(await backend.passWarning(7, "certificate", "old.example")).toEqual({ passed: true });
  });

  it("an extension that answers its control passes are off is remembered for the connection (passesOff)", async () => {
    const { backend } = await start();
    expect(backend.passesOff()).toBeUndefined();
    reply = (m) => sendAnswer(ext, m.id, { passed: false, why: "not yet enabled for control tabs", off: true });
    expect(await backend.passWarning(7, "https_first", "plain.example")).toEqual({ passed: false, why: "not yet enabled for control tabs" });
    expect(backend.passesOff()).toBe("not yet enabled for control tabs");
  });

  it("version() comes from the hello with no round trip; an older extension has an empty user agent", async () => {
    const { backend } = await start({ userAgent: UA });
    expect(backend.version()).toEqual({ product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: UA });
    await settle();
    expect(got).toEqual([]);
    await closeFakeExtensions();
    await end.stop();
    await core.close();
    const old = await start();
    expect(old.backend.version().userAgent).toBe("");
  });

  it("events of this connection reach on() without their op; link changes become {kind: link}; unsubscribing stops them", async () => {
    const { backend } = await start();
    const seen: BackendEvent[] = [];
    const off = backend.on((e) => seen.push(e));
    // A listener that stays subscribed: once it has an event, every listener subscribed then has it too (one dispatch).
    const kept: BackendEvent[] = [];
    backend.on((e) => kept.push(e));
    sendEvent(ext, { kind: "detached", tabId: 2, reason: "target_closed" });
    sendEvent(ext, { kind: "paused", sessionId: "0123456789ab", label: "client / default" });
    await until(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([{ kind: "detached", tabId: 2, reason: "target_closed" }, { kind: "paused", sessionId: "0123456789ab", label: "client / default" }]);
    off();
    sendEvent(ext, { kind: "detached", tabId: 3, reason: "x" });
    await until(() => expect(kept).toHaveLength(3));
    expect(seen).toHaveLength(2);
    ext.ws.close();
    await until(() => expect(kept.at(-1)).toEqual({ kind: "link", up: false }));
    expect(seen).toHaveLength(2);
  });
});

/** A hub of scripted answers, for what the real hub cannot do (a link that comes back, a request that fails once). */
function scriptedHub(conn: Connection) {
  const state = { requests: [] as { op: string; payload: Record<string, unknown> }[], fail: undefined as Error | undefined, status: undefined as ((e: { type: "connected" | "disconnected"; connection: Connection }) => void) | undefined };
  const hub = {
    request: async (_c: Connection, op: string, payload: Record<string, unknown>) => {
      state.requests.push({ op, payload });
      if (state.fail) throw state.fail;
      return {};
    },
    onEvent: () => () => undefined,
    onStatus: (l: (e: { type: "connected" | "disconnected"; connection: Connection }) => void) => { state.status = l; return () => { state.status = undefined; }; },
    connected: () => [conn],
    sendReload: () => true,
  } as unknown as ExtensionHubLike;
  return { hub, state };
}

describe("ExtensionBackend session pushes", () => {
  const conn = { pairing: { id: "p1", name: "chrome" }, browser: { name: "chrome", version: "157.0.7000.12" }, build: VERSION, since: 0, lastSignal: 0 } as unknown as Connection;
  const LIST = [{ sessionId: "0123456789ab", label: "client / default", tabs: [1] }];
  const ANSWERS: DialogAnswers = { alert: "accept", confirm: "accept", beforeunload: "accept", prompt: "default" };

  it("a failed push is logged, not retried, and the last list is sent again when the link comes up", async () => {
    const { hub, state } = scriptedHub(conn);
    const warnings: string[] = [];
    const backend = new ExtensionBackend(hub, conn, { log: { warn: (m) => warnings.push(m) } });
    state.fail = new SonbalError("unreachable", "the browser did not answer control.sessions within 10 s");
    backend.pushSessions(LIST, ANSWERS);
    await settle();
    expect(state.requests).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("did not answer control.sessions");

    state.fail = undefined;
    const link: BackendEvent[] = [];
    backend.on((e) => link.push(e));
    state.status!({ type: "connected", connection: conn });
    await settle();
    expect(link).toEqual([{ kind: "link", up: true }]);
    expect(state.requests).toHaveLength(2);
    expect(state.requests[1]).toEqual({ op: "control.sessions", payload: { sessions: LIST, answers: ANSWERS } });
    backend.close();
  });

  it("with replayOnLinkUp: false the last list is not sent again on link-up (its owner pushes after checking its tabs)", async () => {
    const { hub, state } = scriptedHub(conn);
    const backend = new ExtensionBackend(hub, conn, { replayOnLinkUp: false });
    backend.pushSessions(LIST, ANSWERS);
    await settle();
    expect(state.requests).toHaveLength(1);
    const link: BackendEvent[] = [];
    backend.on((e) => link.push(e));
    state.status!({ type: "connected", connection: conn });
    await settle();
    expect(link).toEqual([{ kind: "link", up: true }]);
    expect(state.requests).toHaveLength(1);
    backend.close();
  });

  it("the paused ids in the answer to a push are told as paused events (a daemon restart learns the user's pauses)", async () => {
    const { hub, state } = scriptedHub(conn);
    (hub as { request: unknown }).request = async (_c: Connection, op: string, payload: Record<string, unknown>) => {
      state.requests.push({ op, payload });
      return { paused: ["0123456789ab", "ffffffffffff", 7] };
    };
    const backend = new ExtensionBackend(hub, conn);
    const seen: BackendEvent[] = [];
    backend.on((e) => seen.push(e));
    backend.pushSessions([...LIST, { sessionId: "aaaaaaaaaaaa", label: "client / other", tabs: [] }], ANSWERS);
    await settle();
    // Only a listed session is named (with its label); an id the list does not name, or no id at all, is not. A listed
    // session the answer does not name is resumed (a resume told while the daemon was away never sticks).
    expect(seen).toEqual([
      { kind: "paused", sessionId: "0123456789ab", label: "client / default" },
      { kind: "resumed", sessionId: "aaaaaaaaaaaa", label: "client / other" },
    ]);
    backend.close();
  });

  it("an answer without a paused array tells nothing", async () => {
    const { hub } = scriptedHub(conn);
    const backend = new ExtensionBackend(hub, conn);
    const seen: BackendEvent[] = [];
    backend.on((e) => seen.push(e));
    backend.pushSessions(LIST, ANSWERS);
    await settle();
    expect(seen).toEqual([]);
    backend.close();
  });

  it("nothing is pushed on link-up when nothing was pushed; the newest list wins; a new connection of the pairing is followed", async () => {
    const { hub, state } = scriptedHub(conn);
    const backend = new ExtensionBackend(hub, conn);
    state.status!({ type: "connected", connection: conn });
    await settle();
    expect(state.requests).toEqual([]);
    backend.pushSessions(LIST);
    backend.pushSessions([]);
    const again = { ...conn, since: 5 } as Connection;
    const seen: BackendEvent[] = [];
    backend.on((e) => seen.push(e));
    state.status!({ type: "disconnected", connection: conn });
    state.status!({ type: "connected", connection: again });
    await settle();
    expect(seen).toEqual([{ kind: "link", up: false }, { kind: "link", up: true }]);
    expect(state.requests.at(-1)).toEqual({ op: "control.sessions", payload: { sessions: [] } });
    // A stale disconnect of the old connection, arriving late, is no news.
    state.status!({ type: "disconnected", connection: conn });
    expect(seen).toHaveLength(2);
    backend.close();
  });
});

describe("ExtensionBackend uploads (F5): direct with file access on, in the page when Chrome says Not allowed", () => {
  const NOT_ALLOWED = JSON.stringify({ code: -32000, message: "Not allowed" });
  const sends = (): Msg[] => got.filter((m) => m.op === "dbg.send");
  const calls = (): Msg[] => sends().filter((m) => m.method === "Runtime.callFunctionOn");

  /** The extension refuses DOM.setFileInputFiles as Chrome does with file access off, and answers the in-page path's commands. */
  const refuseDirect = (o: { resolveError?: string } = {}): void => {
    reply = (m) => {
      if (m.op !== "dbg.send") return sendAnswer(ext, m.id, {});
      switch (m.method) {
        case "DOM.setFileInputFiles": return fail(m, "cdp_error", NOT_ALLOWED);
        case "Page.getFrameTree": return sendAnswer(ext, m.id, { frameTree: { frame: { id: "FRAME1" } } });
        case "Page.createIsolatedWorld": return sendAnswer(ext, m.id, { executionContextId: 91 });
        case "DOM.describeNode": return sendAnswer(ext, m.id, { node: { backendNodeId: 33 } });
        case "DOM.resolveNode": return o.resolveError !== undefined ? fail(m, "cdp_error", o.resolveError) : sendAnswer(ext, m.id, { object: { objectId: "OBJ1" } });
        default: return sendAnswer(ext, m.id, { result: { type: "undefined" } });
      }
    };
  };

  it("with file access on, DOM.setFileInputFiles goes through unchanged and nothing else is sent", async () => {
    const { backend } = await start();
    const params = { files: ["C:\\up\\a.txt"], backendNodeId: 3 };
    expect(await backend.send(7, "S1", "DOM.setFileInputFiles", params)).toEqual({});
    expect(got.map((m) => [m.op, m.method, m.params, m.sessionId])).toEqual([["dbg.send", "DOM.setFileInputFiles", params, "S1"]]);
  });

  it("Not allowed turns into the in-page upload: the bytes in 1 MB base64 pieces in an isolated world, then one input and one change event; the answer is {}", async () => {
    const { backend } = await start();
    const dir = tmpDir("ext-upload-");
    const big = join(dir, "big.bin");
    const bytes = Buffer.alloc(2_000_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 256;
    writeFileSync(big, bytes);
    const small = join(dir, "note.txt");
    writeFileSync(small, "hello");
    refuseDirect();
    expect(await backend.send(7, "S1", "DOM.setFileInputFiles", { files: [big, small], backendNodeId: 3 })).toEqual({});
    const methods = sends().map((m) => m.method);
    expect(methods.slice(0, 4)).toEqual(["DOM.setFileInputFiles", "Page.getFrameTree", "Page.createIsolatedWorld", "DOM.resolveNode"]);
    expect(sends().every((m) => m.sessionId === "S1" && m.tabId === 7)).toBe(true);
    expect(sends().find((m) => m.method === "Page.createIsolatedWorld")!.params).toMatchObject({ frameId: "FRAME1" });
    expect(sends().find((m) => m.method === "DOM.resolveNode")!.params).toEqual({ backendNodeId: 3, executionContextId: 91 });
    const all = calls();
    expect(all.every((m) => m.params.objectId === "OBJ1")).toBe(true);
    const pieces = all.slice(0, -1).map((m) => m.params.arguments[1].value as string);
    expect(pieces.every((p) => p.length <= 1024 * 1024)).toBe(true);
    // big.bin is 2 000 000 bytes: three pieces; note.txt one.
    expect(pieces).toHaveLength(4);
    expect(Buffer.concat(pieces.slice(0, 3).map((p) => Buffer.from(p, "base64")))).toEqual(bytes);
    expect(Buffer.from(pieces[3]!, "base64").toString()).toBe("hello");
    const last = all.at(-1)!.params;
    expect(last.arguments[1].value).toEqual([
      expect.objectContaining({ name: "big.bin", pieces: 3, size: 2_000_000 }),
      expect.objectContaining({ name: "note.txt", type: "text/plain", pieces: 1, size: 5 }),
    ]);
    const fn = last.functionDeclaration as string;
    expect(fn.match(/new Event\("change"/g)).toHaveLength(1);
    expect(fn.match(/new Event\("input"/g)).toHaveLength(1);
    expect(fn).toContain("DataTransfer");
  });

  it("a node given by objectId is found by its backend node id in the isolated world", async () => {
    const { backend } = await start();
    const f = join(tmpDir("ext-upload-"), "a.txt");
    writeFileSync(f, "a");
    refuseDirect();
    expect(await backend.send(7, undefined, "DOM.setFileInputFiles", { files: [f], objectId: "PAGE-OBJ" })).toEqual({});
    expect(sends().find((m) => m.method === "DOM.describeNode")!.params).toEqual({ objectId: "PAGE-OBJ" });
    expect(sends().find((m) => m.method === "DOM.resolveNode")!.params).toEqual({ backendNodeId: 33, executionContextId: 91 });
  });

  it("over 50 MB in all is refused with both ways out, before any byte is sent; another error passes through unchanged", async () => {
    const { backend } = await start();
    const dir = tmpDir("ext-upload-");
    const a = join(dir, "a.bin");
    const b = join(dir, "b.bin");
    writeFileSync(a, Buffer.alloc(26 * 1024 * 1024));
    writeFileSync(b, Buffer.alloc(26 * 1024 * 1024));
    refuseDirect();
    const e = await backend.send(7, undefined, "DOM.setFileInputFiles", { files: [a, b], nodeId: 4 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect((e as Error).message).toBe("files over 50 MB cannot be uploaded while the extension's \"Allow access to file URLs\" is off; turn it on in chrome://extensions, or use the dedicated window for this site (web.browser.use: dedicated), which has no such limit");
    expect(calls()).toEqual([]);
    // A refusal that is not Chrome's "Not allowed" is the browser's answer, as it was.
    got.length = 0;
    reply = (m) => fail(m, "cdp_error", JSON.stringify({ code: -32000, message: "Node is not a file input element" }));
    await expect(backend.send(7, undefined, "DOM.setFileInputFiles", { files: [a], nodeId: 4 })).rejects.toMatchObject({ cause: "upstream_error", message: expect.stringContaining("Node is not a file input element") });
    expect(sends()).toHaveLength(1);
  });
});
