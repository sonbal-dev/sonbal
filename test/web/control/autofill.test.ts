// Autofilled passwords (B3 Task 9): the probe reads the values of autofilled password fields on the root and on every child
// session, holds them for the session, and a client's mouse press schedules another probe 150 ms later (F2: the value is
// readable only after a real click). The browser is a FakeBackend; the values are test values.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { AUTOFILL_PROBE, INPUT_VERBS, ONE_PASSWORD_PROBE, isInputStep } from "../../../src/web/control/autofill.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const ONE = "Pw-autofill-1";
const TWO = "Pw-autofill-2";

let core: Awaited<ReturnType<typeof testCore>>;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let onePassword = true;
let answers: { root: string[]; c1: string[] };

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock: fakeClock() });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
  answers = { root: [], c1: [] };
  backend.answer("Runtime.evaluate", (_t, sid, p) => {
    if ((p as { expression: string }).expression === ONE_PASSWORD_PROBE) return { result: { value: onePassword } };
    if ((p as { expression: string }).expression !== AUTOFILL_PROBE) return { result: { value: null } };
    return { result: { value: sid === "c1" ? answers.c1 : answers.root } };
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("autofill watch", () => {
  it("holds the values of the root and of a child session; the second probe adds none", async () => {
    const ts = await tools.open(KEY);
    const tab = (await ts.session.openTab("https://demo.example/login")).tabId;
    vi.spyOn(ts.session, "frames").mockReturnValue([{}, { child: "c1" }]);
    const seenChild: (string | undefined)[] = [];
    const orig = ts.session.command.bind(ts.session);
    vi.spyOn(ts.session, "command").mockImplementation(async (t, m, p, o) => {
      if (m === "Runtime.evaluate") seenChild.push(o?.child);
      return o?.child === "c1" && m === "Runtime.evaluate"
        ? { result: { value: answers.c1 } }
        : orig(t, m, p, o);
    });
    answers.root = [ONE];
    answers.c1 = [TWO];
    expect(await ts.autofill.probe(tab)).toBe(2);
    expect(seenChild).toEqual([undefined, "c1"]);
    expect(ts.secrets.size).toBe(2);
    expect(core.redactor.redact(`${ONE} ${TWO}`)).toBe("*** ***");
    expect(await ts.autofill.probe(tab)).toBe(0);
    expect(ts.autofill.seen(tab)).toBe(true);
  });

  it("an empty answer holds nothing and sees no autofill", async () => {
    const ts = await tools.open(KEY);
    const tab = (await ts.session.openTab("https://demo.example/login")).tabId;
    expect(await ts.autofill.probe(tab)).toBe(0);
    expect(ts.secrets.size).toBe(0);
    expect(ts.autofill.seen(tab)).toBe(false);
  });

  it("a field whose value is still hidden counts as seen but holds nothing", async () => {
    const ts = await tools.open(KEY);
    const tab = (await ts.session.openTab("https://demo.example/login")).tabId;
    answers.root = [""];
    expect(await ts.autofill.probe(tab)).toBe(0);
    expect(ts.autofill.seen(tab)).toBe(true);
  });

  it("a sign-in form Chrome filled is said once for a tab and a site, and not on a page with several password fields", async () => {
    const ts = await tools.open(KEY);
    const tab = (await ts.session.openTab("https://demo.example/login")).tabId;
    expect(await ts.autofill.signInWaits(tab, "demo.example")).toBe(false);
    answers.root = [""];
    await ts.autofill.probe(tab);
    onePassword = false;
    expect(await ts.autofill.signInWaits(tab, "demo.example")).toBe(false);
    onePassword = true;
    expect([await ts.autofill.signInWaits(tab, "demo.example"), await ts.autofill.signInWaits(tab, "demo.example")]).toEqual([true, false]);
    // The page moved on: nothing is filled there.
    answers.root = [];
    await ts.autofill.probe(tab);
    expect(ts.autofill.seen(tab)).toBe(false);
  });

  it("a probe failure is logged and never thrown", async () => {
    const ts = await tools.open(KEY);
    const tab = (await ts.session.openTab("https://demo.example/login")).tabId;
    backend.answer("Runtime.evaluate", () => { throw new Error("page gone"); });
    await expect(ts.autofill.probe(tab)).resolves.toBe(0);
  });

  it("a client's mousePressed schedules one probe 150 ms later; a burst is debounced", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab("https://demo.example/login");
    const c = await CdpClient.connect(gate.endpoint(ts.session.secret).ws);
    try {
      const { sessionId } = (await c.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true })) as { sessionId: string };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const probes = (): number => backend.sent.filter((s) => s.method === "Runtime.evaluate" && (s.params as { expression?: string }).expression === AUTOFILL_PROBE).length;
      answers.root = [ONE];
      const press = { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 };
      await c.send("Input.dispatchMouseEvent", press, sessionId);
      await c.send("Input.dispatchMouseEvent", press, sessionId);
      expect(probes()).toBe(0);
      await vi.advanceTimersByTimeAsync(149);
      expect(probes()).toBe(0);
      await vi.advanceTimersByTimeAsync(2);
      expect(ts.secrets.size).toBe(1);
      expect(probes()).toBe(1);
      expect(core.redactor.redact(ONE)).toBe("***");
    } finally { c.close(); }
  });

  it("INPUT_VERBS names the verbs that can reveal an autofilled value", () => {
    for (const v of ["click", "dblclick", "fill", "type", "press", "keyboard", "focus", "check", "uncheck", "select", "tap", "drag"]) expect(INPUT_VERBS.has(v)).toBe(true);
    expect(INPUT_VERBS.has("get")).toBe(false);
  });
  it("counts only the values actually masked (6 characters or more), and a session end forgets them", async () => {
    const ts = await tools.open(KEY);
    const tab = (await ts.session.openTab("https://demo.example/login")).tabId;
    answers.root = ["abc12", ONE];
    expect(await ts.autofill.probe(tab)).toBe(1);
    ts.autofill.close();
    expect(ts.autofill.seen(tab)).toBe(false);
  });

  it("isInputStep is a list of step names, not a prefix", () => {
    for (const w of ["click #p", "fill #p (3 chars)", "keyboard.press Enter", "selectOption #s", "dragAndDrop a b", "pressSequentially #p (2 chars)"]) expect(isInputStep(w)).toBe(true);
    for (const w of ["sonbal.fill #p", "clickable x", "goto https://x", "inputValue #p", "typeof"]) expect(isInputStep(w)).toBe(false);
  });
});
