// The per-session call line (B1 Task 15, design 5 6.7 and 9.1): calls of one browser session run one at a time on C1's
// core.queue under `control|<session id>`, record the steps the gate sees, carry them (and the session's events) as
// extras, turn focus emulation on for the call, and hand an `ask` dialog back at once. The browser is a FakeBackend,
// clients are ClientConns on a fake socket and fake timers drive every wait.
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { CallQueue, type CallHandle } from "../../../src/core/calls.js";
import { SonbalError } from "../../../src/core/types.js";
import { CdpError, SERVER_ERROR } from "../../../src/web/control/cdp.js";
import { CALL_DETAIL, callDetail, SessionQueue, STEPS_MAX, type CallOutcome, type StepRecord } from "../../../src/web/control/queue.js";
import { ClientConn } from "../../../src/web/control/relay.js";
import type { ControlSession, SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { PASS_LINE } from "../../../src/web/extension/hub.js";
import type { TabInfo } from "../../../src/web/extension/protocol.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string; data?: { cause?: string } } };

class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  onMessage: (m: Msg) => void = () => {};
  send(data: string): void { this.onMessage(JSON.parse(data) as Msg); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

/** A raw CDP client of a session (an engine as the gate sees it). */
class TestClient {
  readonly ws = new FakeWs();
  readonly conn: ClientConn;
  private nextId = 1;
  private readonly pending = new Map<number, (m: Msg) => void>();
  constructor(scope: ControlSession) {
    this.ws.onMessage = (m) => {
      if (typeof m.id !== "number") return;
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.(m);
    };
    this.conn = new ClientConn(scope, this.ws as unknown as WebSocket);
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Msg> {
    const id = this.nextId++;
    const p = new Promise<Msg>((resolve) => this.pending.set(id, resolve));
    this.ws.emit("message", Buffer.from(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })), false);
    return p;
  }
  async attach(t: TabInfo): Promise<string> {
    const m = await this.call("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    if (m.error) throw new Error(m.error.message);
    return (m.result as { sessionId: string }).sessionId;
  }
  /** The socket closed (the engine went away). */
  gone(): void { this.ws.readyState = 3; this.ws.emit("close"); }
}

/** A CallHandle as the tracker makes it: what reached `step` and the last `extras` given. */
function stubCall(o: { waitMs?: number; id?: string } = {}) {
  const steps: { text: string; quiet: boolean }[] = [];
  let extras: (() => Record<string, unknown>) | undefined;
  const handle: CallHandle = {
    id: o.id ?? "call_0123456789ab", budget: { waitMs: o.waitMs ?? 20_000, answerMs: 50_000 }, startedAt: Date.now(),
    signal: new AbortController().signal, answered: false,
    step(text, quiet) { steps.push({ text, quiet: quiet === true }); },
    extras(fields) { extras = fields; },
    child() { return handle; },
    answerWith() { return false; },
  };
  return { handle, steps, extras: (): Record<string, unknown> => extras?.() ?? {} };
}

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|other-agent", name: "default" };
const clock = { now: (): number => Date.now(), sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const gate = (): { p: Promise<void>; open: () => void } => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const whats = (x: Record<string, unknown>): string[] => (x.steps_started as StepRecord[]).map((s) => s.what);
const focusSent = (b: FakeBackend): { tabId: number; enabled: unknown }[] =>
  b.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled" && s.sessionId === undefined).map((s) => ({ tabId: s.tabId, enabled: (s.params as { enabled?: unknown }).enabled }));

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let queue: CallQueue;
const unreceived = vi.fn((_key: string) => [] as { call_id: string; tool: string; ended_at: number }[]);
const lineOf = (s: ControlSession): SessionQueue => new SessionQueue(s, { queue, unreceived: (k) => unreceived(k) });

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  queue = new CallQueue();
  unreceived.mockClear();
});
afterEach(async () => {
  vi.useRealTimers();
  await sessions.close();
  await core.close();
});
const fake = (): void => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); };

describe("SessionQueue", () => {
  it("exports the steps cap", () => expect(STEPS_MAX).toBe(50));

  it("calls of one session run in order; another session's call is not delayed by a 5 s call", async () => {
    const a = lineOf(await sessions.open(KEY_A));
    const b = lineOf(await sessions.open(KEY_B));
    fake();
    const log: string[] = [];
    const first = a.run(undefined, { label: "first" }, async () => { log.push("a1+"); await clock.sleep(5_000); log.push("a1-"); return 1; });
    // Without a handle (the CLI, tests) the wait has no bound: it waits out the whole 5 s.
    const second = a.run(undefined, { label: "second" }, async () => { log.push("a2"); return 2; });
    const other = b.run(undefined, { label: "other" }, async () => { log.push("b"); return 3; });
    await tick(0);
    expect(log).toEqual(["a1+", "b"]);
    expect(await other).toMatchObject({ state: "done", value: 3 });
    await tick(4_999);
    expect(log).toEqual(["a1+", "b"]);
    await tick(1);
    expect(log).toEqual(["a1+", "b", "a1-", "a2"]);
    expect(await first).toMatchObject({ state: "done", value: 1 });
    expect(await second).toMatchObject({ state: "done", value: 2 });
    expect(queue.busy()).toEqual([]);
  });

  it("a call that waits past the wait budget is not_executed and never runs", async () => {
    const s = await sessions.open(KEY_A);
    const a = lineOf(s);
    fake();
    const g = gate();
    const holder = a.run(undefined, { label: "holder" }, () => g.p);
    const stub = stubCall({ waitMs: 20_000 });
    let ran = false;
    const late = a.run(stub.handle, { label: "late" }, async () => { ran = true; }).then(() => undefined, (e: unknown) => e);
    await tick(19_999);
    expect(queue.pending(`control|${s.id}`).waiting).toBe(1);
    await tick(1);
    const e = (await late) as SonbalError;
    expect(e).toBeInstanceOf(SonbalError);
    expect(e.cause).toBe("not_executed");
    expect(e.message).toBe("browser session default was busy for 20 s; nothing was done.");
    g.open();
    await holder;
    await tick(0);
    expect(ran).toBe(false);
  });

  it("steps the gate sees are recorded in order, capped at 50, and the text of insertText is not recorded", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    // Files that exist outside the home: the guard hands them on (Task 13a refuses a missing one).
    const upDir = tmpDir("queue-up-");
    const uploads = ["a.txt", "b.txt"].map((n) => { const f = join(upDir, n); writeFileSync(f, n); return f; });
    // A guard (Task 16) refuses one click: a refused command is never a step (F29).
    s.pipeline.add("guards", (c) => { if (c.method === "Input.dispatchMouseEvent" && c.params.x === 999) throw new CdpError(SERVER_ERROR, "refused by a guard"); });
    const stub = stubCall();
    // Before the call: not this call's.
    await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "x" }, sid);
    const out = await lineOf(s).run(stub.handle, { label: "browser" }, async () => {
      await client.call("Page.navigate", { url: "https://work.example/next" }, sid);
      await client.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 2 }, sid);
      await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10.4, y: 20, button: "left", clickCount: 1 }, sid);
      await client.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: 10.4, y: 20, button: "left", clickCount: 1 }, sid);
      expect((await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 999, y: 1 }, sid)).error?.message).toBe("refused by a guard");
      await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, sid);
      await client.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" }, sid);
      await client.call("Input.insertText", { text: "my secret text" }, sid);
      await client.call("DOM.setFileInputFiles", { files: uploads, nodeId: 4 }, sid);
      await client.call("Target.createTarget", { url: "https://work.example/new" });
      for (let i = 0; i < 50; i++) await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }, sid);
      return "ok";
    });
    expect(out.state).toBe("done");
    const x = stub.extras();
    expect(whats(x).slice(0, 7)).toEqual([
      "navigate https://work.example/next", "click 10,20", "key Enter", "insert text (14 chars)", "upload 2 file(s)", "navigate https://work.example/new", "click 5,5",
    ]);
    expect(x.steps_started).toHaveLength(50);
    expect(whats(x).slice(7)).toEqual(Array.from({ length: 43 }, () => "click 5,5"));
    expect(x.steps_more).toBe(6);
    expect((x.steps_started as StepRecord[])[0]!.at).toEqual(expect.any(Number));
    expect(JSON.stringify(x)).not.toContain("my secret text");
    expect(JSON.stringify(stub.steps)).not.toContain("my secret text");
    // Every step still went to call.step (the cap is on the list only).
    expect(stub.steps).toHaveLength(56);
  });

  it("extras give steps_started and the events since the call began; each step reaches call.step", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    s.report("popup.blocked", { tabId: tab.tabId, url: "https://ads.example/", userGesture: false });
    const stub = stubCall();
    let during: Record<string, unknown> = {};
    const out = await lineOf(s).run(stub.handle, { label: "browser" }, async (running) => {
      expect(running.id).toBe(stub.handle.id);
      for (const key of ["a", "b", "c"]) await client.call("Input.dispatchKeyEvent", { type: "keyDown", key }, sid);
      await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, sid);
      await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 2, y: 2 }, sid);
      await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "d" }, sid);
      await client.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown" }, sid);
      await client.call("Page.navigate", { url: "https://work.example/x" }, sid);
      s.report("navigation", { tabId: tab.tabId, url: "https://work.example/x" });
      running.step("step 2/3: fill @e4");
      during = stub.extras();
      return 7;
    });
    // Typed characters are one growing "type <n> chars" step: the first is sent, the rest only update it.
    expect(stub.steps).toEqual([
      { text: "type 1 chars", quiet: false }, { text: "type 2 chars", quiet: true }, { text: "type 3 chars", quiet: true },
      { text: "click 1,1", quiet: false }, { text: "click 2,2", quiet: true },
      { text: "type 1 chars", quiet: false }, { text: "key ArrowDown", quiet: false }, { text: "navigate https://work.example/x", quiet: false }, { text: "step 2/3: fill @e4", quiet: false },
    ]);
    expect(whats(during)).toEqual(["type 3 chars", "click 1,1", "click 2,2", "type 1 chars", "key ArrowDown", "navigate https://work.example/x", "step 2/3: fill @e4"]);
    expect(during.steps_more).toBeUndefined();
    expect(during.browser_events).toEqual([{ navigation: "https://work.example/x", tab: tab.tabId }]);
    expect(out).toMatchObject({ state: "done", value: 7, open_dialogs: [] });
    expect((out as Extract<CallOutcome<number>, { state: "done" }>).events.map((e) => e.kind)).toEqual(["navigation"]);
  });

  it("a password typed key by key never appears in steps, extras, progress or status", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    const a = lineOf(s);
    const stub = stubCall();
    const password = "Hunter2!pw";
    let status = "";
    await a.run(stub.handle, { label: "browser" }, async () => {
      await client.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift" }, sid);
      for (const ch of password) {
        // Playwright's keyboard.type: a keyDown with the text, then the key going up.
        await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch, code: "KeyX" }, sid);
        await client.call("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code: "KeyX" }, sid);
      }
      // A key named without its text, and a non-printable key outside the named list.
      await client.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ü" }, sid);
      await client.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "CapsLock" }, sid);
      await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r" }, sid);
      status = JSON.stringify(a.status());
    });
    const x = stub.extras();
    expect(whats(x)).toEqual(["type 11 chars", "key (other)", "key Enter"]);
    for (const text of [JSON.stringify(x), JSON.stringify(stub.steps), status]) {
      expect(text).not.toContain(password);
      expect(text).not.toMatch(/"key [^E(]/);
    }
    expect(new Set(stub.steps.map((t) => t.text))).toEqual(new Set([...Array.from({ length: 11 }, (_, i) => `type ${i + 1} chars`), "key (other)", "key Enter"]));
  });

  it("60 typed chars followed by a click keep the click within the 50 steps", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    const stub = stubCall();
    await lineOf(s).run(stub.handle, { label: "browser" }, async () => {
      for (let i = 0; i < 60; i++) await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", text: "a" }, sid);
      await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 7, y: 7 }, sid);
    });
    expect(whats(stub.extras())).toEqual(["type 60 chars", "click 7,7"]);
    expect(stub.extras().steps_more).toBeUndefined();
  });

  it("a waiting call leaves the line when the session ends", async () => {
    const s = await sessions.open(KEY_A);
    const a = lineOf(s);
    const g = gate();
    const holder = a.run(undefined, { label: "holder" }, () => g.p);
    let ran = false;
    const waiting = a.run(undefined, { label: "waiting" }, async () => { ran = true; }).then(() => undefined, (e: unknown) => e);
    const ending = s.end();
    const e = (await waiting) as SonbalError;
    expect(e.cause).toBe("unreachable");
    expect(e.message).toContain("is ending");
    g.open();
    await holder;
    await ending;
    expect(ran).toBe(false);
  });

  it("the running call's signal aborts when the call's limit passes, counted from the start of its work, not its wait (m1)", async () => {
    const s = await sessions.open(KEY_A);
    const a = lineOf(s);
    fake();
    const g = gate();
    const holder = a.run(undefined, { label: "holder" }, () => g.p);
    let signal: AbortSignal | undefined;
    const limited = a.run(stubCall().handle, { label: "limited", limitMs: 1_000 }, (running) => {
      signal = running.signal;
      return new Promise<string>((_, reject) => running.signal.addEventListener("abort", () => reject(running.signal.reason), { once: true }));
    }).then(() => undefined, (x: unknown) => x);
    // 5 s in the line: the limit has not started yet.
    await tick(5_000);
    expect(signal).toBeUndefined();
    g.open();
    await holder;
    await tick(0);
    expect(signal?.aborted).toBe(false);
    await tick(999);
    expect(signal?.aborted).toBe(false);
    await tick(1);
    expect(signal?.aborted).toBe(true);
    const e = await limited;
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "unreachable", message: expect.stringContaining("time limit of 1 s") });
    // A call without a limit is bound only by its own signal and the session's end; a call that ended clears its timer.
    let free: AbortSignal | undefined;
    await a.run(undefined, { label: "free" }, async (running) => { free = running.signal; return 1; });
    const quick = await a.run(undefined, { label: "quick", limitMs: 50 }, async (running) => running.signal);
    await tick(10_000);
    expect(free?.aborted).toBe(false);
    expect(quick).toMatchObject({ state: "done" });
    expect((quick as { value: AbortSignal }).value.aborted).toBe(false);
  });

  it("a call that fails rejects with its own error, which carries its steps and events (callDetail)", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    const err = new SonbalError("upstream_error", "the engine stopped");
    const e = await lineOf(s).run(stubCall().handle, { label: "browser" }, async () => {
      await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 3, y: 4 }, sid);
      s.report("navigation", { tabId: tab.tabId, url: "https://work.example/after" });
      throw err;
    }).then(() => undefined, (x: unknown) => x);
    expect(e).toBe(err);
    expect(callDetail(e)).toEqual({
      steps_started: [{ at: expect.any(Number), what: "click 3,4" }],
      browser_events: [{ navigation: "https://work.example/after", tab: tab.tabId }],
    });
    expect(callDetail(new Error("other"))).toBeUndefined();
  });

  it("callDetail reads the detail off the rejected error; a thrown string is wrapped engine_failed and keeps its detail", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    const err = new SonbalError("upstream_error", "the engine stopped");
    const e = await lineOf(s).run(stubCall().handle, { label: "browser" }, async () => { throw err; }).then(() => undefined, (x: unknown) => x);
    expect(e).toBe(err);
    // A symbol property, not enumerable: spreading or serializing the error never carries it.
    expect(Object.getOwnPropertyDescriptor(err, CALL_DETAIL)).toMatchObject({ enumerable: false });
    expect(callDetail(e)).toBe((err as unknown as Record<symbol, unknown>)[CALL_DETAIL]);
    const thrown = await lineOf(s).run(stubCall().handle, { label: "browser" }, async () => {
      await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6 }, sid);
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw "the engine said no";
    }).then(() => undefined, (x: unknown) => x);
    expect(thrown).toBeInstanceOf(SonbalError);
    expect(thrown).toMatchObject({ cause: "engine_failed", message: "the engine said no" });
    expect(callDetail(thrown)).toEqual({ steps_started: [{ at: expect.any(Number), what: "click 5,6" }], browser_events: [] });
    expect(callDetail("the engine said no")).toBeUndefined();
  });

  it("a session's line does not wait for a read of the same host in the user's browser (another key), nor for PASS_LINE", async () => {
    const s = await sessions.open(KEY_A);
    fake();
    const g = gate();
    void queue.run("extension|fake-browser|work.example", { label: "read" }, () => g.p);
    void queue.run("local|work.example", { label: "read" }, () => g.p);
    void queue.run(PASS_LINE, { label: "pass" }, () => g.p);
    const stub = stubCall({ waitMs: 1 });
    await expect(lineOf(s).run(stub.handle, { label: "browser" }, async () => "ran")).resolves.toMatchObject({ state: "done", value: "ran" });
    expect(queue.busy("control|")).toEqual([]);
    g.open();
  });

  it("focus emulation is on during the call and off after it, except where a client turned it on", async () => {
    const s = await sessions.open(KEY_A);
    const t1 = await s.openTab("https://work.example/one");
    const t2 = await s.openTab("https://work.example/two");
    const client = new TestClient(s);
    const sid1 = await client.attach(t1);
    const sid2 = await client.attach(t2);
    // An engine (Playwright) turns it on for its page when it starts.
    await client.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sid2);
    backend.sent = [];
    const a = lineOf(s);
    let atStart: unknown;
    await a.run(undefined, { label: "browser" }, async () => { atStart = focusSent(backend); });
    expect(atStart).toEqual([{ tabId: t1.tabId, enabled: true }, { tabId: t2.tabId, enabled: true }]);
    expect(focusSent(backend)).toEqual([{ tabId: t1.tabId, enabled: true }, { tabId: t2.tabId, enabled: true }, { tabId: t1.tabId, enabled: false }]);

    // The engine turned it off again: the gate turns it off on both after its next call.
    await client.call("Emulation.setFocusEmulationEnabled", { enabled: false }, sid2);
    backend.sent = [];
    await a.run(undefined, { label: "browser" }, async () => {});
    expect(focusSent(backend).filter((f) => f.enabled === false).map((f) => f.tabId).sort()).toEqual([t1.tabId, t2.tabId].sort());

    // A client that turned it on and went away wants nothing any more.
    await client.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sid1);
    client.gone();
    backend.sent = [];
    await a.run(undefined, { label: "browser" }, async () => {});
    expect(focusSent(backend).filter((f) => f.enabled === false).map((f) => f.tabId).sort()).toEqual([t1.tabId, t2.tabId].sort());
    // The user's tab is never touched.
    expect(focusSent(backend).some((f) => f.tabId === 5)).toBe(false);
  });

  it("a tab that joins the session during the call gets focus emulation, and loses it after the call", async () => {
    const s = await sessions.open(KEY_A);
    const t1 = await s.openTab("https://work.example/one");
    const client = new TestClient(s);
    const sid1 = await client.attach(t1);
    backend.sent = [];
    let during: unknown;
    let joined!: TabInfo;
    let popup = 0;
    await lineOf(s).run(undefined, { label: "browser" }, async () => {
      joined = await s.openTab("https://work.example/two");
      // A pop-up of a session tab joins as well.
      popup = 900;
      backend.tabList.push(tabOf(popup, { windowId: t1.windowId, url: "https://work.example/pop", openerTabId: t1.tabId }));
      backend.emit({ kind: "tab", what: "created", tab: tabOf(popup, { windowId: t1.windowId, url: "https://work.example/pop", openerTabId: t1.tabId }), armed: { targetId: "T900", armed: true } });
      await vi.waitFor(() => expect(s.owns(popup)).toBe(true));
      await vi.waitFor(() => expect(focusSent(backend).filter((f) => f.enabled === true)).toHaveLength(3));
      during = focusSent(backend);
      void sid1;
    });
    expect(during).toEqual([{ tabId: t1.tabId, enabled: true }, { tabId: joined.tabId, enabled: true }, { tabId: popup, enabled: true }]);
    expect(focusSent(backend).filter((f) => f.enabled === false).map((f) => f.tabId).sort()).toEqual([t1.tabId, joined.tabId, popup].sort());
  });

  it("a client that turns focus emulation on during the call keeps it on after the call", async () => {
    const s = await sessions.open(KEY_A);
    const t1 = await s.openTab("https://work.example/one");
    const client = new TestClient(s);
    const sid1 = await client.attach(t1);
    backend.sent = [];
    await lineOf(s).run(undefined, { label: "browser" }, async () => {
      await client.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sid1);
    });
    expect(focusSent(backend)).toEqual([{ tabId: t1.tabId, enabled: true }, { tabId: t1.tabId, enabled: true }]);
  });

  it("a tab a dialog blocks gets no focus emulation, on or off", async () => {
    const s = await sessions.open(KEY_A);
    const ok = await s.openTab("https://work.example/one");
    // The user's tab 5 is taken while a dialog stands open in it: its attach comes back blocked.
    backend.attachAnswer = (tabId) => ({ targetId: `T${tabId}`, blocked: { dialog: { type: "alert", message: "Hi", frameUrl: "https://user.example/" } } });
    await s.take(5);
    backend.attachAnswer = (tabId) => ({ targetId: `T${tabId}`, armed: true });
    expect(s.dialogs.blockFor(5)).toBeDefined();
    backend.sent = [];
    await lineOf(s).run(undefined, { label: "browser" }, async () => {});
    expect(focusSent(backend)).toEqual([{ tabId: ok.tabId, enabled: true }, { tabId: ok.tabId, enabled: false }]);
  });

  it("ask: a dialog during the call returns needs_decision within one tick; pending resolves after the answer", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const a = lineOf(s);
    fake();
    const answered = gate();
    let outcome: CallOutcome<string> | undefined;
    const p = a.run(undefined, { label: "browser_run", onDialog: "ask" }, async () => {
      backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: "Pay now?", type: "confirm", hasBrowserHandler: false, defaultPrompt: "" } });
      await answered.p;
      return "paid";
    });
    void p.then((o) => { outcome = o; });
    await tick(0);
    expect(outcome).toMatchObject({ state: "needs_decision", dialog: { tab: tab.tabId, type: "confirm", message: "Pay now?" } });
    const nd = outcome as Extract<CallOutcome<string>, { state: "needs_decision" }>;
    expect(nd.events.map((e) => e.kind)).toEqual(["dialog.opened"]);
    // The call goes on in the line: a second call waits behind it, and status still shows it running.
    const next = a.run(undefined, { label: "next" }, async () => "next");
    expect(a.status().running).toMatchObject({ label: "browser_run" });
    await s.dialogs.answer(nd.dialog.id, { accept: true });
    answered.open();
    await expect(nd.pending).resolves.toBe("paid");
    await expect(next).resolves.toMatchObject({ state: "done", value: "next" });
  });

  it("a call that fails after needs_decision leaves no unhandled rejection; the failure is in the events (F30)", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    s.dialogs.setSessionPolicy({ alert: "ask" });
    const a = lineOf(s);
    fake();
    const fail = gate();
    const out = await new Promise<CallOutcome<never>>((resolve, reject) => {
      a.run(undefined, { label: "browser_run" }, async () => {
        backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: "Hi", type: "alert", hasBrowserHandler: false, defaultPrompt: "" } });
        await fail.p;
        throw new SonbalError("upstream_error", "the engine stopped");
      }).then(resolve, reject);
    });
    expect(out.state).toBe("needs_decision");
    fail.open();
    // Nobody reads `pending` here: it must not reject unhandled (vitest fails the run if it does).
    await tick(0);
    await tick(0);
    expect(s.events.since(0).filter((e) => e.kind === "call.failed")).toMatchObject([{ label: "browser_run", error: "the engine stopped" }]);
    expect(queue.busy()).toEqual([]);
  });

  it("status answers while a call runs, with its label, step and start", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const client = new TestClient(s);
    const sid = await client.attach(tab);
    const a = lineOf(s);
    unreceived.mockReturnValue([{ call_id: "call_aaaaaaaaaaaa", tool: "browser", ended_at: 5 }]);
    expect(a.status()).toEqual({
      backend: "Chrome 157 (your browser)", queued: [], unreceived: [{ call_id: "call_aaaaaaaaaaaa", tool: "browser", ended_at: 5 }],
      tabs: [{ tab: tab.tabId, url: "https://work.example/", how: "opened" }],
    });
    expect(unreceived).toHaveBeenCalledWith("local|claude-code");
    fake();
    const g = gate();
    const started = Date.now();
    const p = a.run(stubCall().handle, { label: "browser_run", limitMs: 60_000 }, async () => {
      await client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, sid);
      await g.p;
    });
    await tick(1_000);
    const waiting = a.run(undefined, { label: "browser" }, async () => {});
    await tick(500);
    const st = a.status();
    expect(st.running).toEqual({ label: "browser_run", started, step: "key Enter", limit_ms: 60_000 });
    expect(st.queued).toEqual([{ label: "browser", since: started + 1_000 }]);
    g.open();
    await p;
    await waiting;
    expect(a.status().running).toBeUndefined();
    expect(a.status().queued).toEqual([]);
  });

  it("status shows a pop-up as a pop-up of its opener, a taken tab's pop-up too (m4)", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    await s.take(5);
    const pop = (id: number, opener: number): void => {
      const t = tabOf(id, { url: "https://work.example/pop", openerTabId: opener });
      backend.tabList.push(t);
      backend.emit({ kind: "tab", what: "created", tab: t, armed: { targetId: `T${id}`, armed: true } });
    };
    pop(300, tab.tabId);
    pop(301, 5);
    await vi.waitFor(() => expect(s.owns(301)).toBe(true));
    expect(lineOf(s).status().tabs).toEqual([
      { tab: tab.tabId, url: "https://work.example/", how: "opened" },
      { tab: 5, url: "https://user.example/", how: "taken" },
      { tab: 300, url: "https://work.example/pop", how: "popup", popup: true, opener: tab.tabId },
      { tab: 301, url: "https://work.example/pop", how: "taken", popup: true, opener: 5 },
    ]);
  });
});
