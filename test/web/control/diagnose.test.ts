// Layered diagnosis, per-tab recovery, the gate's status and `restart` (B1 Task 18, design 5 6.7 and 6.8). A session on a
// FakeBackend with raw CDP clients on the real gate.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { diagnose, gateStatus, makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate, type Control } from "../../../src/web/control/gate.js";
import { KV_NS, type ControlSession, type SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { popupsKey } from "../../../src/web/control/popups.js";
import { NoAnswerError, PASS_LINE } from "../../../src/web/extension/hub.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Raw = { id?: number; result?: unknown; error?: { code: number; message: string; data?: string; sonbal?: { cause?: string } } };

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|claude-code", name: "helper" };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let control: Control;
const clients: (CdpClient & { raw: Raw[] })[] = [];

async function start(config?: string): Promise<void> {
  core = await testCore(config !== undefined ? { config } : {});
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  control = makeControl(core, gate, sessions);
}

async function connect(s: ControlSession): Promise<CdpClient & { raw: Raw[] }> {
  const c = await CdpClient.connect(gate.endpoint(s.secret).ws);
  const raw: Raw[] = [];
  c.ws.on("message", (d) => raw.push(JSON.parse(String(d)) as Raw));
  clients.push(Object.assign(c, { raw }));
  return clients.at(-1)!;
}
let nextId = 1000;
async function rawCall(c: CdpClient & { raw: Raw[] }, method: string, params: object, sessionId?: string): Promise<Raw> {
  const id = nextId++;
  c.ws.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
  return vi.waitFor(() => { const m = c.raw.find((x) => x.id === id); if (!m) throw new Error("no answer yet"); return m; });
}
async function root(c: CdpClient & { raw: Raw[] }, targetId: string): Promise<string> {
  const r = await rawCall(c, "Target.attachToTarget", { targetId, flatten: true });
  return (r.result as { sessionId: string }).sessionId;
}

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "user" }), tabOf(6, { windowId: 7, url: "https://other.example/" }));
  await start();
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

const visible = (): void => { backend.answer("Runtime.evaluate", () => ({ result: { type: "string", value: "visible" } })); };

describe("per-tab recovery", () => {
  it("a command with no answer in 10 s fails for that tab only with the hub's own text; the tab is unresponsive until its next answer", async () => {
    const a = await sessions.open(KEY_A);
    const t1 = await a.openTab("https://one.example/");
    const t2 = await a.openTab("https://two.example/");
    const c = await connect(a);
    const s1 = await root(c, t1.targetId!);
    const s2 = await root(c, t2.targetId!);
    let silent = true;
    backend.answer("Runtime.evaluate", (tabId) => {
      if (tabId === t1.tabId && silent) throw new NoAnswerError("dbg.send", tabId, 10_000);
      return { result: { type: "string", value: "visible" } };
    });
    const bad = await rawCall(c, "Runtime.evaluate", { expression: "1" }, s1);
    expect(bad.error).toEqual({ code: -32000, message: `the browser did not answer dbg.send within 10 s (tab ${t1.tabId})`, data: "unreachable", sonbal: { cause: "unreachable" } });
    // The other tab's command goes through, and the link is not touched.
    expect((await rawCall(c, "Runtime.evaluate", { expression: "1" }, s2)).error).toBeUndefined();
    expect(backend.connected()).toBe(true);
    const d = await diagnose(a, { probeMs: 50 });
    expect(d.tabs.find((t) => t.tab === t1.tabId)).toMatchObject({ state: "unresponsive", cause: expect.stringContaining("did not answer dbg.send within 10 s") });
    expect(d.tabs.find((t) => t.tab === t2.tabId)!.state).toBe("ok");
    // The next answer clears it.
    silent = false;
    expect((await rawCall(c, "Runtime.evaluate", { expression: "1" }, s1)).error).toBeUndefined();
    expect((await diagnose(a, { probeMs: 50 })).tabs.find((t) => t.tab === t1.tabId)!.state).toBe("ok");
  });

  it("while the link is down every command fails unreachable at once, nothing is sent, and on link up the session's tabs are checked and attached again (F27)", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const c = await connect(a);
    const r = await root(c, tab.targetId!);
    backend.link(false);
    backend.sent.length = 0;
    const bad = await rawCall(c, "Runtime.evaluate", { expression: "1" }, r);
    expect(bad.error).toEqual({ code: -32000, message: "the browser extension is disconnected", data: "unreachable", sonbal: { cause: "unreachable" } });
    expect(backend.sent).toEqual([]);
    const d = await diagnose(a, { probeMs: 50 });
    expect(d.extension).toMatchObject({ connected: false });
    expect(d.tabs).toMatchObject([{ tab: tab.tabId, state: "unresponsive", cause: expect.stringContaining("the browser extension is disconnected") }]);
    expect(d.next_steps.join("\n")).toMatch(/browser status/);
    backend.calls.length = 0;
    backend.link(true);
    await vi.waitFor(() => expect(backend.calls).toContain(`attach(${tab.tabId})`));
    await vi.waitFor(() => expect(a.verifying).toBe(false));
    expect(a.owns(tab.tabId)).toBe(true);
    visible();
    expect((await rawCall(c, "Runtime.evaluate", { expression: "1" }, r)).error).toBeUndefined();
  });
});

describe("diagnose", () => {
  it("an answering, visible tab is ok; the extension layer is reported", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    visible();
    const d = await diagnose(a);
    expect(d.tabs).toEqual([{ tab: tab.tabId, url: "https://work.example/", state: "ok" }]);
    expect(d.extension).toMatchObject({ connected: true, browser: "Chrome 157 (your browser)" });
    expect(typeof d.extension!.last_signal).toBe("number");
    expect(d.engines).toEqual([]);
    expect(d.next_steps).toEqual([]);
    expect(backend.sent.at(-1)).toMatchObject({ method: "Runtime.evaluate", params: expect.objectContaining({ expression: "document.visibilityState" }) });
  });

  it("a hidden tab says why and the next step is browser_tabs show", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.answer("Runtime.evaluate", () => ({ result: { type: "string", value: "hidden" } }));
    const d = await diagnose(a);
    expect(d.tabs).toEqual([{ tab: tab.tabId, url: "https://work.example/", state: "hidden", cause: "visibilityState: hidden (the window is covered or minimized)" }]);
    expect(d.next_steps.some((s) => s.includes("browser_tabs show"))).toBe(true);
  });

  it("a tab that does not answer the probe within the limit is unresponsive", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.answer("Runtime.evaluate", () => new Promise(() => {}));
    const started = Date.now();
    const d = await diagnose(a, { probeMs: 60 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(d.tabs[0]).toMatchObject({ tab: tab.tabId, state: "unresponsive", cause: expect.stringMatching(/did not answer/) });
    expect(d.next_steps.some((s) => /browser_tabs reload/.test(s))).toBe(true);
  });

  it("a dialog that opened before the attach: blocked_by_dialog, a restart does not clear it, the probe is not sent", async () => {
    const a = await sessions.open(KEY_A);
    backend.attachAnswer = (id) => ({ targetId: `T${id}`, blocked: {} });
    await a.take(5);
    backend.sent.length = 0;
    const d = await diagnose(a);
    expect(d.tabs).toMatchObject([{ tab: 5, state: "blocked_by_dialog" }]);
    expect(d.tabs[0]!.cause).toBe("tab 5 is blocked by a dialog that opened before the attach; a restart does not clear it; the user closes it, or browser_tabs reload");
    expect(d.next_steps.some((s) => s.includes("browser_tabs reload"))).toBe(true);
    expect(backend.sent).toEqual([]);
  });

  it("a dialog loop is dialog_loop with its own cause", async () => {
    await sessions.close();
    await gate.close();
    await core.close();
    await start("browser:\n  dialogs:\n    loop: report\n");
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    for (let i = 0; i < 5; i++) {
      backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: `again ${i}`, type: "alert", hasBrowserHandler: false, defaultPrompt: "" } });
    }
    const d = await diagnose(a);
    expect(d.tabs).toMatchObject([{ tab: tab.tabId, state: "dialog_loop" }]);
    expect(d.tabs[0]!.cause).toMatch(/5 dialogs opened within 5 s/);
    expect(d.next_steps.some((s) => s.includes("browser_tabs reload"))).toBe(true);
  });

  it("a warning page is interstitial with the guard's cause and next steps", async () => {
    await sessions.close();
    await gate.close();
    await core.close();
    await start("browser:\n  interstitial: report\n");
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.tabList.find((t) => t.tabId === tab.tabId)!.title = "Privacy error";
    backend.emit({ kind: "nav_error", tabId: tab.tabId, frameId: 0, url: "https://old.example/", error: "net::ERR_CERT_DATE_INVALID" });
    // The guard decides asynchronously.
    await vi.waitFor(() => expect(a.guardError(tab.tabId)).toBeDefined());
    const d = await diagnose(a);
    expect(d.tabs).toMatchObject([{ tab: tab.tabId, state: "interstitial", cause: expect.stringContaining("certificate warning") }]);
    expect(d.next_steps.join("\n")).toMatch(/pass the warning in the browser themselves/);
  });

  it("the engine layer comes from what was registered on the control (not a module global)", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    visible();
    expect((await diagnose(a, { engines: (s) => control.engineStatus(s) })).engines).toEqual([]);
    const off = control.registerEngineStatus((s) => [{ name: `agent-browser ${s.key.name}`, alive: true, last_answer: 5 }]);
    expect((await diagnose(a, { engines: (s) => control.engineStatus(s) })).engines).toEqual([{ name: "agent-browser default", alive: true, last_answer: 5 }]);
    // A second control does not see it.
    const other = makeControl(core, gate, sessions);
    expect(other.engineStatus(a)).toEqual([]);
    off();
    expect(control.engineStatus(a)).toEqual([]);
  });
});

describe("diagnose: guard states (fix round 1)", () => {
  it("a blocked local file is local_file_blocked with the guard's next steps", async () => {
    await sessions.close(); await gate.close(); await core.close();
    await start("browser:\n  file_urls: deny\n");
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: "F", loaderId: "L", url: "file:///some/where.txt" }, type: "Navigation" } });
    await vi.waitFor(() => expect(a.guardError(tab.tabId)).toBeDefined());
    const d = await diagnose(a);
    expect(d.tabs).toMatchObject([{ tab: tab.tabId, state: "local_file_blocked", cause: expect.stringContaining("local file") }]);
    expect(d.next_steps.join("\n")).toMatch(/Use another file or address/);
  });

  it("a page no extension may attach to is unattachable", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const t = backend.tabList.find((x) => x.tabId === tab.tabId)!;
    t.url = "chrome://extensions/"; t.attachable = false;
    backend.emit({ kind: "detached", tabId: tab.tabId, reason: "target_closed" });
    await vi.waitFor(() => expect(a.guardError(tab.tabId)).toBeDefined());
    const d = await diagnose(a);
    expect(d.tabs).toMatchObject([{ tab: tab.tabId, state: "unattachable", cause: expect.stringContaining("no extension may control") }]);
    expect(d.next_steps.length).toBeGreaterThan(0);
  });

  it("a paused session is paused_by_user on every tab, with the resume step", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.emit({ kind: "paused", sessionId: a.id, label: a.label });
    const d = await diagnose(a);
    expect(d.tabs).toMatchObject([{ tab: tab.tabId, state: "paused_by_user", cause: expect.stringContaining("paused") }]);
    expect(d.next_steps.length).toBeGreaterThan(0);
  });

  it("a down link stays unresponsive and the extension layer says disconnected", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    backend.link(false);
    const d = await diagnose(a);
    expect(d.tabs[0]!.state).toBe("unresponsive");
    expect(d.extension).toMatchObject({ connected: false });
  });

  it("a no-answer that arrives after the probe limit still marks the tab unresponsive", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.answer("Runtime.evaluate", () => new Promise((_r, rej) => setTimeout(() => rej(new NoAnswerError("dbg.send", tab.tabId, 10_000)), 120)));
    await diagnose(a, { probeMs: 30 });
    await vi.waitFor(() => expect(a.unresponsiveCause(tab.tabId)).toContain("did not answer dbg.send"));
  });
});

describe("gateStatus", () => {
  it("has the port, the sessions with their tabs and running call, the lines, unemulated counts and the pop-up list, and no secret", async () => {
    await core.kv.set(KV_NS, popupsKey(backend.browserId), JSON.stringify({ sites: [{ site: "example.net" }] }));
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    await a.openTab("https://work.example/");
    await a.openTab("https://two.example/");
    const c = await connect(a);
    await expect(c.send("Tracing.start")).rejects.toThrow(/-32601/);
    // A page session's reach past its own tabs is refused and counted apart (final review C2).
    const root = ((await c.send("Target.attachToTarget", { targetId: a.owned()[0]!.targetId, flatten: true })) as { sessionId: string }).sessionId;
    await expect(c.send("Target.getTargets", {}, root)).rejects.toThrow(/-32000/);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const running = core.queue.run(`control|${a.id}`, { label: "call_abc123" }, () => held);
    const passing = core.queue.run(PASS_LINE, { label: "pass.example" }, () => held);
    const st = gateStatus(control);
    expect(st.port).toBe(gate.port);
    expect(st.backend).toBe("Chrome 157 (your browser)");
    expect(st.sessions).toMatchObject([
      { name: "default", client: "local|claude-code", tabs: 2, running: { label: "call_abc123" }, unemulated: { "Tracing.start": 1 }, refused: { "Target.getTargets": 1 } },
      { name: "helper", client: "local|claude-code", tabs: 0 },
    ]);
    expect(st.sessions[1]!.running).toBeUndefined();
    expect(st.lines).toMatchObject([{ session: a.id, running: { label: "call_abc123" }, waiting: 0 }]);
    expect(st.passes).toMatchObject({ running: "pass.example", waiting: [] });
    expect(st.unemulated).toEqual({ "Tracing.start": 1 });
    expect(st.refused).toEqual({ "Target.getTargets": 1 });
    expect(st.popups).toEqual({ [backend.browserId]: ["example.net"] });
    const text = JSON.stringify(st);
    for (const s of [a.secret, b.secret]) expect(text).not.toContain(s);
    release();
    await Promise.all([running, passing]);
  });

  it("notes the extension's file-URL access (an unpacked extension's default) when the extension reports it on, and not otherwise", async () => {
    const hub = core.extension as unknown as { connected(): unknown[] };
    const real = hub.connected.bind(hub);
    expect(gateStatus(control).notes).toEqual([]);
    hub.connected = () => [{ pairing: { id: "p1", name: "Work Chrome" }, fileAccess: true }];
    try {
      const st = gateStatus(control);
      expect(st.warnings).toEqual([]);
      expect(st.notes).toHaveLength(1);
      expect(st.notes[0]).toContain("Allow access to file URLs");
      expect(st.notes[0]).toContain("Work Chrome");
    } finally { hub.connected = real; }
  });
});

describe("restart", () => {
  const running = async (s: ControlSession): Promise<() => void> => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    void core.queue.run(`control|${s.id}`, { label: "call_busy" }, () => held);
    await vi.waitFor(() => expect(core.queue.pending(`control|${s.id}`).running).toBeDefined());
    return release;
  };

  it("--relay closes every gate client and keeps the sessions, secrets and tabs; the same address works again", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const secret = a.secret;
    const c = await connect(a);
    const r = await sessions.restart({ relay: true });
    expect(r).toMatchObject({ relay: { clients: 1 } });
    await vi.waitFor(() => expect(c.ws.readyState).toBe(3));
    expect(sessions.get(KEY_A)).toBe(a);
    expect(a.secret).toBe(secret);
    expect(a.owns(tab.tabId)).toBe(true);
    const again = await connect(a);
    expect(((await again.send("Target.getTargets")) as { targetInfos: unknown[] }).targetInfos).toHaveLength(1);
  });

  it("refuses while a session's call runs, naming the session and the step, and works with force", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    const c = await connect(a);
    const release = await running(a);
    const e = await sessions.restart({ relay: true }).catch((x: unknown) => x) as SonbalError;
    expect(e).toBeInstanceOf(SonbalError);
    expect(e.cause).toBe("bad_request");
    expect(e.message).toBe("session default has a call running (call_busy); use --force");
    expect(c.ws.readyState).toBe(1);
    expect(backend.reloaded).toBe(0);
    expect(await sessions.restart({ extension: true }).catch((x: unknown) => x)).toMatchObject({ cause: "bad_request" });
    expect(backend.reloaded).toBe(0);
    const r = await sessions.restart({ relay: true, force: true });
    expect(r.relay).toEqual({ clients: 1 });
    await vi.waitFor(() => expect(c.ws.readyState).toBe(3));
    release();
  });

  it("--extension sends reload, waits for the link to come back, and the session's tabs are owned and attached again", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    await a.take(5);
    backend.calls.length = 0;
    const r = await sessions.restart({ extension: true });
    expect(backend.reloaded).toBe(1);
    expect(r.extension).toEqual({ told: 1, reconnected: 1 });
    expect(backend.calls.filter((x) => x.startsWith("attach("))).toEqual([`attach(${tab.tabId})`, "attach(5)"]);
    expect(a.owns(tab.tabId) && a.owns(5)).toBe(true);
    expect(a.verifying).toBe(false);
  });

  it("--extension counts as told only the browsers whose extension could be told", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    backend.reloadExtension = () => false;
    expect((await sessions.restart({ extension: true, waitMs: 30 })).extension).toEqual({ told: 0, reconnected: 0 });
  });

  it("--extension that does not come back in time says so", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    backend.reloadAnswers = false;
    const r = await sessions.restart({ extension: true, waitMs: 30 });
    expect(r.extension).toEqual({ told: 1, reconnected: 0 });
  });
});
