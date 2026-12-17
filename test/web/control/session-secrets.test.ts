// Values a browser session holds (B3 Task 2): masked while the session lives, released at every end, and masked in the
// session's event log and gate trace. The browser is a FakeBackend; the values are test values.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { SESSION_IDLE_MS, type SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { SessionSecrets } from "../../../src/web/control/session-secrets.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const V = "Pw-4f9a7c-test";

let clock: ReturnType<typeof fakeClock>;
let core: Awaited<ReturnType<typeof testCore>>;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;

beforeEach(async () => {
  clock = fakeClock();
  const backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock, config: "browser:\n  trace: true\n" });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("session-held values", () => {
  it("end releases: after the tool session closes, size is 0 and the value is unmasked", async () => {
    const ts = await tools.open(KEY);
    expect(ts.secrets.hold(V, "entered")).toEqual({ masked: true });
    expect(ts.secrets.size).toBe(1);
    expect(core.redactor.redact(`x ${V}`)).toBe("x ***");
    await ts.session.end();
    expect(ts.secrets.size).toBe(0);
    expect(core.redactor.redact(`x ${V}`)).toBe(`x ${V}`);
  });

  it("a call still running at the end keeps the values masked until it lets go (B3 M6)", async () => {
    const ts = await tools.open(KEY);
    ts.secrets.hold(V, "entered");
    const unpin = ts.secrets.pin();
    const other = ts.secrets.pin();
    await ts.session.end();
    expect(core.redactor.redact(`x ${V}`)).toBe("x ***");
    unpin();
    unpin();   // a second let-go of the same pin counts once
    expect(core.redactor.redact(`x ${V}`)).toBe("x ***");
    other();
    expect(core.redactor.redact(`x ${V}`)).toBe(`x ${V}`);
    expect(ts.secrets.size).toBe(0);
  });

  it("idle end releases: the 30-minute sweep does the same", async () => {
    const ts = await tools.open(KEY);
    ts.secrets.hold(V, "autofill");
    clock.advance(SESSION_IDLE_MS);
    await sessions.sweep();
    expect(ts.closed).toBe(true);
    expect(ts.secrets.size).toBe(0);
    expect(core.redactor.redact(V)).toBe(V);
  });

  it("a short value is not held", async () => {
    const ts = await tools.open(KEY);
    expect(ts.secrets.hold("12345", "login")).toEqual({ masked: false });
    expect(ts.secrets.size).toBe(0);
  });

  it("a value the vault also holds stays masked after the session ends", async () => {
    const ts = await tools.open(KEY);
    core.redactor.register(V);
    ts.secrets.hold(V, "login");
    await ts.session.end();
    expect(core.redactor.redact(V)).toBe("***");
  });

  it("events and trace mask a held value", async () => {
    const ts = await tools.open(KEY);
    ts.secrets.hold(V, "entered");
    ts.session.report("navigation", { url: `https://work.example/?p=${V}` });
    const events = JSON.stringify(ts.session.events.since(0));
    expect(events).not.toContain(V);
    expect(events).toContain("***");
    const c = await CdpClient.connect(gate.endpoint(ts.session.secret).ws);
    try { await c.send("Browser.getVersion", { note: V }); } finally { c.close(); }
    const dir = join(core.paths.logs, "browser-trace");
    const text = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    expect(text).toContain("Browser.getVersion");
    expect(text.split(V).length - 1).toBe(0);
  });

  it("race: releasing an old instance with the same session id leaves the new one's value masked", () => {
    const old = new SessionSecrets(core.redactor, "same-id");
    const fresh = new SessionSecrets(core.redactor, "same-id");
    fresh.hold(V, "entered");
    old.release();
    expect(core.redactor.redact(V)).toBe("***");
    expect(fresh.size).toBe(1);
  });

  it("a hold after release is refused", () => {
    const s = new SessionSecrets(core.redactor, "late");
    s.release();
    expect(s.hold(V, "entered")).toEqual({ masked: false });
    expect(s.size).toBe(0);
    expect(core.redactor.redact(V)).toBe(V);
  });
});
