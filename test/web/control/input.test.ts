// B4 Task 3: mouse and key dispatch. The browser is a FakeBackend that records every Input.* with the fake clock's time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { SonbalError } from "../../../src/core/types.js";
import { KEYS_MAX, sendKeys, sendMouse } from "../../../src/web/control/input.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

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
interface Seen { method: string; t: number; p: Record<string, unknown> }
let seen: Seen[];

beforeEach(async () => {
  clock = fakeClock();
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { url: "https://demo.example/page" }));
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://demo.example/page")).tabId;
  seen = [];
  const rec = (method: string) => (_t: number, _s: string | undefined, p: object | undefined): unknown => { seen.push({ method, t: clock.now(), p: p as Record<string, unknown> }); return {}; };
  backend.answer("Input.dispatchMouseEvent", rec("Input.dispatchMouseEvent"));
  backend.answer("Input.dispatchKeyEvent", rec("Input.dispatchKeyEvent"));
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

const o = (extra: { signal?: AbortSignal; deadline?: number } = {}): { signal?: AbortSignal; deadline: number } => ({ deadline: clock.now() + 600_000, ...extra });
const mouse = (): Seen[] => seen.filter((s) => s.method === "Input.dispatchMouseEvent");
const keys = (): Seen[] => seen.filter((s) => s.method === "Input.dispatchKeyEvent");
const brief = (s: Seen[]): string[] => s.map((e) => `${e.p.type} ${e.p.code ?? e.p.key ?? ""}${e.p.modifiers ? ` m${e.p.modifiers}` : ""}`.trim());

describe("sendMouse", () => {
  it("click holds 120 ms", async () => {
    const t0 = clock.now();
    const r = await sendMouse(ts, tab, { x: 10, y: 20, action: "click" }, o());
    expect(mouse().map((e) => e.p.type)).toEqual(["mousePressed", "mouseReleased"]);
    expect(mouse()[0]!.p).toMatchObject({ x: 10, y: 20, button: "left", clickCount: 1 });
    expect(mouse()[0]!.t).toBe(t0);
    expect(mouse()[1]!.t - mouse()[0]!.t).toBe(120);
    expect(r.events).toBe(2);
    expect(ts.session.events.since(0).filter((e) => e.kind === "input.sent")).toMatchObject([{ tab, device: "mouse", events: 2 }]);
  });

  it("hold_ms 0 releases at once", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "click", hold_ms: 0 }, o());
    expect(mouse()[1]!.t - mouse()[0]!.t).toBe(0);
  });

  it("a double click counts its clicks", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "click", clicks: 2, hold_ms: 0, button: "right" }, o());
    expect(mouse().map((e) => `${e.p.type}:${e.p.clickCount}:${e.p.button}`)).toEqual(["mousePressed:1:right", "mouseReleased:1:right", "mousePressed:2:right", "mouseReleased:2:right"]);
  });

  it("drag presses, moves in steps with the button down, and releases at the target", async () => {
    await sendMouse(ts, tab, { x: 0, y: 0, action: "drag", to: { x: 100, y: 50 }, hold_ms: 10 }, o());
    const ev = mouse();
    expect(ev[0]!.p).toMatchObject({ type: "mousePressed", x: 0, y: 0 });
    expect(ev[1]!.p).toMatchObject({ type: "mouseMoved", buttons: 1 });
    expect(ev[1]!.t - ev[0]!.t).toBe(10);
    const moves = ev.filter((e) => e.p.type === "mouseMoved");
    expect(moves).toHaveLength(10);
    expect(moves[1]!.t - moves[0]!.t).toBe(16);
    expect(moves[9]!.p).toMatchObject({ x: 100, y: 50, buttons: 1 });
    expect(ev[ev.length - 1]!.p).toMatchObject({ type: "mouseReleased", x: 100, y: 50, buttons: 0 });
  });

  it("wheel sends one mouseWheel", async () => {
    await sendMouse(ts, tab, { x: 5, y: 6, action: "wheel", dx: 3, dy: -120 }, o());
    expect(mouse()).toHaveLength(1);
    expect(mouse()[0]!.p).toMatchObject({ type: "mouseWheel", x: 5, y: 6, deltaX: 3, deltaY: -120 });
  });

  it("down stays pressed after a good call; up releases", async () => {
    await sendMouse(ts, tab, { x: 5, y: 6, action: "down" }, o());
    expect(mouse().map((e) => e.p.type)).toEqual(["mousePressed"]);
    await sendMouse(ts, tab, { x: 9, y: 9, action: "up" }, o());
    expect(mouse().map((e) => e.p.type)).toEqual(["mousePressed", "mouseReleased"]);
  });

  it("a drag without a target is refused before anything is sent", async () => {
    await expect(sendMouse(ts, tab, { x: 0, y: 0, action: "drag" }, o())).rejects.toMatchObject({ cause: "bad_request" });
    expect(mouse()).toEqual([]);
  });

  it("released on abort: one mouseReleased is still sent and the call fails with the abort", async () => {
    const ac = new AbortController();
    backend.answer("Input.dispatchMouseEvent", (_t, _s, p) => {
      seen.push({ method: "Input.dispatchMouseEvent", t: clock.now(), p: p as Record<string, unknown> });
      if ((p as { type: string }).type === "mousePressed") ac.abort(new Error("stopped"));
      return {};
    });
    await expect(sendMouse(ts, tab, { x: 1, y: 2, action: "click" }, o({ signal: ac.signal }))).rejects.toThrow("stopped");
    expect(mouse().map((e) => e.p.type)).toEqual(["mousePressed", "mouseReleased"]);
  });

  it("released when the guards refuse the next command (Q1): the release goes to the backend directly", async () => {
    const real = ts.session.command.bind(ts.session);
    let n = 0;
    vi.spyOn(ts.session, "command").mockImplementation((...a) => (++n >= 2 ? Promise.reject(new SonbalError("bad_request", "a dialog is open")) : real(...a)));
    await expect(sendMouse(ts, tab, { x: 1, y: 2, action: "drag", to: { x: 9, y: 9 } }, o())).rejects.toMatchObject({ message: "a dialog is open" });
    expect(mouse().map((e) => e.p.type)).toEqual(["mousePressed", "mouseReleased"]);
    expect(mouse()[1]!.p).toMatchObject({ x: 9, y: 9, buttons: 0 });
    expect(backend.sent.filter((s) => s.method === "Input.dispatchMouseEvent")).toHaveLength(2);
  });
});

describe("sendKeys", () => {
  const phys = { mode: "physical" } as const;

  it("physical Shift: A is Shift down, KeyA with modifiers 8, up, Shift up; nothing carries text", async () => {
    await sendKeys(ts, tab, { text: "A", ...phys }, o());
    expect(brief(keys())).toEqual(["rawKeyDown ShiftLeft", "rawKeyDown KeyA m8", "keyUp KeyA m8", "keyUp ShiftLeft"]);
    expect(keys().every((e) => e.p.text === undefined)).toBe(true);
    expect(keys()[1]!.p).toMatchObject({ key: "A", windowsVirtualKeyCode: 65 });
  });

  it("physical keys wait delay_ms between units (default 10)", async () => {
    await sendKeys(ts, tab, { text: "ab", ...phys }, o());
    expect(keys()[2]!.t - keys()[0]!.t).toBe(10);
  });

  it("combo Ctrl+Shift+V", async () => {
    await sendKeys(ts, tab, { combo: "Ctrl+Shift+V", ...phys }, o());
    expect(brief(keys())).toEqual(["rawKeyDown ControlLeft", "rawKeyDown ShiftLeft", "rawKeyDown KeyV m10", "keyUp KeyV m10", "keyUp ShiftLeft", "keyUp ControlLeft"]);
  });

  it("combo list presses each in turn", async () => {
    await sendKeys(ts, tab, { combo: ["Ctrl+A", "Delete"], mode: "text" }, o());
    expect(brief(keys())).toEqual(["rawKeyDown ControlLeft", "rawKeyDown KeyA m2", "keyUp KeyA m2", "keyUp ControlLeft", "rawKeyDown Delete", "keyUp Delete"]);
  });

  it("text mode: a combo of Enter carries its text, a Ctrl combo does not", async () => {
    await sendKeys(ts, tab, { combo: ["Enter", "Ctrl+C"], mode: "text" }, o());
    expect(keys()[0]!.p).toMatchObject({ type: "keyDown", key: "Enter", text: "\r" });
    expect(keys().filter((e) => e.p.code === "KeyC").every((e) => e.p.text === undefined)).toBe(true);
  });

  it("text mode: letters, Enter and Tab are keyDown with text", async () => {
    await sendKeys(ts, tab, { text: "A\n\t", mode: "text" }, o());
    expect(keys().map((e) => `${e.p.type}:${e.p.key}:${JSON.stringify(e.p.text)}`)).toEqual([
      "keyDown:A:\"A\"", "keyUp:A:undefined", "keyDown:Enter:\"\\r\"", "keyUp:Enter:undefined", "keyDown:Tab:\"\\t\"", "keyUp:Tab:undefined",
    ]);
  });

  it("text mode Hangul: one keyDown and one keyUp for the character", async () => {
    await sendKeys(ts, tab, { text: "한", mode: "text" }, o());
    expect(keys()).toHaveLength(2);
    expect(keys()[0]!.p).toMatchObject({ type: "keyDown", key: "한", text: "한", code: "" });
    expect(keys()[1]!.p).toMatchObject({ type: "keyUp", key: "한" });
  });

  it("korean physical: Lang1, the keys of the two-set layout, Lang1 again; no text anywhere", async () => {
    const r = await sendKeys(ts, tab, { text: "한", mode: "physical", korean: "2beolsik" }, o());
    expect(brief(keys()).filter((s) => s.startsWith("rawKeyDown"))).toEqual(["rawKeyDown Lang1", "rawKeyDown KeyG", "rawKeyDown KeyK", "rawKeyDown KeyS", "rawKeyDown Lang1"]);
    expect(keys().every((e) => e.p.text === undefined)).toBe(true);
    expect(r.typed).toBe(5);
  });

  it("physical Hangul without korean is refused before anything is sent", async () => {
    await expect(sendKeys(ts, tab, { text: "한", ...phys }, o())).rejects.toMatchObject({ cause: "bad_request" });
    expect(keys()).toEqual([]);
  });

  it("exactly one of text and combo", async () => {
    await expect(sendKeys(ts, tab, { mode: "text" }, o())).rejects.toMatchObject({ cause: "bad_request" });
    await expect(sendKeys(ts, tab, { text: "a", combo: "b", mode: "text" }, o())).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("text with a secret placeholder is refused here", async () => {
    await expect(sendKeys(ts, tab, { text: "{{secret:demo.password}}", mode: "text" }, o())).rejects.toMatchObject({ cause: "bad_request" });
    expect(keys()).toEqual([]);
  });

  it("released on abort after a combo's modifier is down", async () => {
    const ac = new AbortController();
    backend.answer("Input.dispatchKeyEvent", (_t, _s, p) => {
      seen.push({ method: "Input.dispatchKeyEvent", t: clock.now(), p: p as Record<string, unknown> });
      if ((p as { key: string }).key === "Control") ac.abort(new Error("stopped"));
      return {};
    });
    await expect(sendKeys(ts, tab, { combo: "Ctrl+A", mode: "text" }, o({ signal: ac.signal }))).rejects.toThrow("stopped");
    expect(brief(keys())).toEqual(["rawKeyDown ControlLeft", "keyUp ControlLeft"]);
  });

  it("released when the guards refuse the next key (Q1)", async () => {
    const real = ts.session.command.bind(ts.session);
    let n = 0;
    vi.spyOn(ts.session, "command").mockImplementation((...a) => (++n >= 2 ? Promise.reject(new SonbalError("bad_request", "a dialog is open")) : real(...a)));
    await expect(sendKeys(ts, tab, { combo: "Ctrl+A", mode: "text" }, o())).rejects.toMatchObject({ message: "a dialog is open" });
    expect(brief(keys())).toEqual(["rawKeyDown ControlLeft", "keyUp ControlLeft"]);
  });

  it("long text: 6,000 characters name paste", async () => {
    expect(KEYS_MAX).toBe(5_000);
    await expect(sendKeys(ts, tab, { text: "a".repeat(6_000), mode: "text" }, o())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("paste") });
    expect(keys()).toEqual([]);
  });

  it("the deadline passing after 300 characters: the failure carries typed 300", async () => {
    const e = await sendKeys(ts, tab, { text: "a".repeat(400), mode: "text", delay_ms: 10 }, o({ deadline: clock.now() + 3_000 })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect((e as SonbalError).cause).toBe("unreachable");
    expect((e as SonbalError).extra.typed).toBe(300);
    expect(keys()).toHaveLength(600);
  });

  it("one input.sent event per call, with no text in it", async () => {
    await sendKeys(ts, tab, { text: "hunter2-secret-ish", mode: "text" }, o());
    const ev = ts.session.events.since(0).filter((e) => e.kind === "input.sent");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ tab, device: "keys", events: 36 });
    expect(JSON.stringify(ev)).not.toContain("hunter2");
  });
});

describe("a button left down (fix round 1)", () => {
  const released = (): number => mouse().filter((e) => e.p.type === "mouseReleased").length;

  it("is let go of when the session ends", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, o());
    expect(released()).toBe(0);
    await ts.close();
    expect(released()).toBe(1);
  });

  it("is let go of when a dialog opens in the tab", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, o());
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { type: "alert", message: "x", url: "https://demo.example/page" } });
    await vi.waitFor(() => expect(released()).toBe(1));
  });

  it("is let go of when a later input call is aborted", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, o());
    const ac = new AbortController();
    ac.abort(new Error("stopped"));
    await expect(sendMouse(ts, tab, { x: 3, y: 4, action: "move" }, o({ signal: ac.signal }))).rejects.toThrow("stopped");
    expect(released()).toBe(1);
  });

  it("is let go of when the tab goes away", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, o());
    (ts.session as unknown as { drop(t: number): void }).drop(tab);
    await vi.waitFor(() => expect(released()).toBe(1));
    await ts.close();
    expect(released()).toBe(1);
  });

  it("a second down of another button keeps the first: both are let go of at the session's end (final review I6)", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down", button: "left" }, o());
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down", button: "right" }, o());
    await ts.close();
    expect(mouse().filter((e) => e.p.type === "mouseReleased").map((e) => e.p.button).sort()).toEqual(["left", "right"]);
  });

  it("an up of one button forgets only that button (final review I6)", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down", button: "left" }, o());
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down", button: "right" }, o());
    await sendMouse(ts, tab, { x: 1, y: 2, action: "up", button: "right" }, o());
    await ts.close();
    expect(mouse().filter((e) => e.p.type === "mouseReleased").map((e) => e.p.button)).toEqual(["right", "left"]);
  });

  it("an up is not repeated at the session's end", async () => {
    await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, o());
    await sendMouse(ts, tab, { x: 1, y: 2, action: "up" }, o());
    await ts.close();
    expect(released()).toBe(1);
  });

  it("an abort keeps the typed count, and a release that failed twice is not counted", async () => {
    const ac = new AbortController();
    backend.answer("Input.dispatchKeyEvent", (_t, _s, p) => { seen.push({ method: "Input.dispatchKeyEvent", t: clock.now(), p: p as Record<string, unknown> }); if ((p as { type: string; key: string }).type === "keyUp" && (p as { key: string }).key === "b") ac.abort(new Error("stopped")); return {}; });
    const e = await sendKeys(ts, tab, { text: "abcd", mode: "text" }, o({ signal: ac.signal })).catch((x: unknown) => x as Error & { typed?: number });
    expect((e as { typed?: number }).typed).toBe(2);
  });

  it("a release that failed both ways is not counted", async () => {
    const real = ts.session.command.bind(ts.session);
    let n = 0;
    vi.spyOn(ts.session, "command").mockImplementation((...a) => (++n >= 2 ? Promise.reject(new SonbalError("bad_request", "refused")) : real(...a)));
    backend.answer("Input.dispatchMouseEvent", (_t, _s, p) => { if ((p as { type: string }).type === "mouseReleased") throw new Error("gone"); return {}; });
    const ac = new AbortController();
    // The drag's first move is refused; its release is refused and the backend fails too: 1 event (the press) was sent.
    const events: number[] = [];
    await sendMouse(ts, tab, { x: 1, y: 2, action: "drag", to: { x: 5, y: 5 }, steps: 1, hold_ms: 0 }, o({ signal: ac.signal })).catch(() => undefined);
    for (const e of ts.session.events.since(0)) if (e.kind === "input.sent") events.push(e.events as number);
    expect(events).toEqual([1]);
  });
});
