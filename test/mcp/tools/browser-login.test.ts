// browser_login (B3 Task 12): the tool around signIn and judgeOnce. The sign-in flow itself is tested in
// test/web/control/login.test.ts; here signIn, judgeOnce and the screenshot are fakes, so the tool's own parts show:
// its arguments, the sign-in context it keeps for `wait`, the polling, the answer's shape and the audit record.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SITE_NS } from "../../../src/core/site.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { browserSpec, registerBrowserTools } from "../../../src/mcp/tools/browser/index.js";
import { loginSpec, type LoginToolDeps } from "../../../src/mcp/tools/browser/login.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { LoginOutcome } from "../../../src/web/control/login.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const ORIGIN = "https://demo.example";
const ACCOUNT = "test-user";
const mcp = (route: "local" | "remote" | "attached" = "local"): Session => new Session({ id: "s1", client: "claude-code", route, capabilities: {} });
const ctx = (session: Session): ToolCtx => ({ session, requestId: 1, resent: false });
const textOf = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

const outcome = (o: Partial<LoginOutcome> = {}): LoginOutcome => ({ state: "signed_in", method: "vault", site: "demo", origin: ORIGIN, hints: [], ...o });

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;
let deps: { [K in keyof LoginToolDeps]: ReturnType<typeof vi.fn> };

beforeEach(async () => {
  clock = fakeClock();
  backend = new FakeBackend();
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  await cdpGate.listen();
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  deps = {
    signIn: vi.fn(async () => outcome()),
    judgeOnce: vi.fn(async () => "pending" as const),
    shot: vi.fn(async () => ({ mime: "image/png", base64: "FRESH", width: 1, height: 1, scale: 1, dpr: 1, bytes: 5, sha256: "x", notes: [] })),
  };
  toolset = new Toolset(core);
  toolset.register(browserSpec(loginSpec(core, deps as unknown as LoginToolDeps)));
});
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const call = async (args: Record<string, unknown>, s: Session = mcp()): Promise<{ env: Record<string, unknown>; raw: CallToolResult }> => {
  const raw = await toolset.call("browser_login", args, ctx(s)) as CallToolResult;
  return { env: textOf(raw), raw };
};
const loginRows = async () => (await core.audit.query({ limit: 50 })).filter((r) => r.tool === "browser_login");
async function openTab(): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const t = await ts.session.openTab("about:blank");
  ts.use(t.tabId);
  return { ts, tab: t.tabId };
}

describe("browser_login", () => {
  it("is listed with the other browser tools and is not read-only", () => {
    const other = new Toolset(core);
    registerBrowserTools(other, core);
    const spec = loginSpec(core);
    expect(spec.name).toBe("browser_login");
    expect(spec.readOnly).toBe(false);
    expect(Object.keys(spec.input)).toEqual(expect.arrayContaining(["url", "site", "account", "method", "submit", "save_password", "wait", "timeout_s", "session", "tab"]));
    // Registered with the rest (tools.exposure all lists the browser tools on a machine without a browser, too).
    expect(other.readOnlyOf("browser_login")).toBe(false);
    expect(other.readOnlyOf("browser_shot")).toBe(true);
  });

  it("needs_user is an ok answer: the screenshot goes to the images, the next step names wait", async () => {
    deps.signIn.mockResolvedValueOnce(outcome({ state: "needs_user", asks: "code", shown: true, hints: ["a hint"], image: { mime: "image/png", base64: "SHOT" } }));
    const { env, raw } = await call({ url: `${ORIGIN}/login`, site: "demo" });
    expect(env).toMatchObject({ ok: true, data: { state: "needs_user", asks: "code", site: "demo", origin: ORIGIN } });
    expect((env.data as Record<string, unknown>).image).toBeUndefined();
    expect(raw.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(JSON.stringify(env.next_steps)).toContain("browser_login {wait: true}");
    expect(JSON.stringify(env.next_steps)).toContain("one-time code");
    expect(env.hints).toContain("a hint");
    // With no tab, one was opened for the sign-in.
    expect(deps.signIn).toHaveBeenCalledTimes(1);
    expect(tools.get(KEY)!.current()).toBeDefined();
  });

  it("the queue turns focus emulation on for the call and off after it; no client is left wanting it (I4, spec 9.1)", async () => {
    const { ts, tab } = await openTab();
    const { env } = await call({ url: `${ORIGIN}/login`, site: "demo" });
    expect(env.ok).toBe(true);
    const focus = backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled" && s.tabId === tab && s.sessionId === undefined).map((s) => (s.params as { enabled: boolean }).enabled);
    expect(focus.at(-1)).toBe(false);
    expect(ts.session.clientWantsFocus(tab)).toBe(false);
  });

  it("the arguments reach signIn as a request", async () => {
    await call({ site: "demo", url: `${ORIGIN}/login`, method: "vault", submit: false, save_password: "dismiss", account: ACCOUNT });
    expect(deps.signIn.mock.calls[0]![2]).toMatchObject({ site: "demo", url: `${ORIGIN}/login`, method: "vault", submit: false, savePassword: "dismiss", account: ACCOUNT });
  });

  it("without url and site: the page the tab shows, as it is", async () => {
    const { ts } = await openTab();
    expect((await call({})).env).toMatchObject({ ok: false, cause: "bad_request" });
    ts.use((await ts.session.openTab(`${ORIGIN}/shop`)).tabId);
    expect((await call({})).env).toMatchObject({ ok: true, data: { state: "signed_in" } });
    expect(deps.signIn.mock.calls[0]![2]).toMatchObject({ url: `${ORIGIN}/shop`, here: true, method: "auto" });
  });

  it("a form in a pop-up: the answer and a later wait are for that tab", async () => {
    const { ts, tab } = await openTab();
    const popup = (await ts.session.openTab(`${ORIGIN}/popup`)).tabId;
    ts.use(tab);
    deps.signIn.mockResolvedValueOnce(outcome({ state: "needs_user", asks: "code", tab: popup }));
    expect((await call({ url: `${ORIGIN}/shop` })).env).toMatchObject({ data: { tab: popup, state: "needs_user" } });
    expect(ts.loginContext.has(popup)).toBe(true);
  });

  it("wait judges every 2 s until signed in", async () => {
    deps.signIn.mockResolvedValueOnce(outcome({ state: "needs_user", asks: "code", image: { mime: "image/png", base64: "SHOT" } }));
    await call({ url: `${ORIGIN}/login`, site: "demo" });
    deps.judgeOnce.mockResolvedValueOnce("pending").mockResolvedValueOnce("needs_user").mockResolvedValueOnce("signed_in");
    const before = clock.now();
    const { env } = await call({ wait: true });
    expect(deps.judgeOnce).toHaveBeenCalledTimes(3);
    expect(clock.now() - before).toBe(4_000);
    expect(env).toMatchObject({ ok: true, data: { state: "signed_in", site: "demo", origin: ORIGIN, method: "vault" } });
  });

  it("wait that runs out answers needs_user again with a fresh screenshot", async () => {
    deps.signIn.mockResolvedValueOnce(outcome({ state: "needs_user", asks: "captcha", image: { mime: "image/png", base64: "SHOT" } }));
    await call({ url: `${ORIGIN}/login`, site: "demo" });
    const { env, raw } = await call({ wait: true, timeout_s: 5 });
    expect(env).toMatchObject({ ok: true, data: { state: "needs_user", asks: "captcha" } });
    expect(deps.shot).toHaveBeenCalledTimes(1);
    expect(raw.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(JSON.stringify(env.next_steps)).toContain("browser_login {wait: true}");
  });

  it("wait sets its own limit: a 600 s wait is not cut by the 30 s command bound", async () => {
    deps.signIn.mockResolvedValueOnce(outcome({ state: "needs_user", asks: "code" }));
    await call({ url: `${ORIGIN}/login`, site: "demo" });
    // Pending for 100 s of fake time (far past the 30 s bound), then signed in.
    const from = clock.now();
    deps.judgeOnce.mockImplementation(async () => (clock.now() - from >= 100_000 ? "signed_in" : "pending"));
    const { env } = await call({ wait: true, timeout_s: 600 });
    expect(env).toMatchObject({ ok: true, data: { state: "signed_in" } });
    expect(clock.now() - from).toBeGreaterThanOrEqual(100_000);
    expect(clock.now() - from).toBeLessThan(600_000);
  });

  it("wait without a sign-in in the tab is bad_request", async () => {
    await openTab();
    const { env } = await call({ wait: true });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(env.error)).toContain("no sign-in is in progress in this tab");
    expect(deps.judgeOnce).not.toHaveBeenCalled();
  });

  it("wait with no session at all is the same bad_request, and starts nothing", async () => {
    const { env } = await call({ wait: true });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(env.error)).toContain("no sign-in is in progress");
    expect(tools.get(KEY)).toBeUndefined();
  });

  it("timeout_s above 600 (or without wait) is bad_request", async () => {
    expect(await call({ wait: true, timeout_s: 601 })).toMatchObject({ env: { ok: false, cause: "bad_request" } });
    expect(await call({ timeout_s: 30, site: "demo", url: `${ORIGIN}/login` })).toMatchObject({ env: { ok: false, cause: "bad_request" } });
    expect(deps.signIn).not.toHaveBeenCalled();
  });

  it("a bad method or save_password is bad_request before anything is opened", async () => {
    expect(await call({ site: "demo", method: "magic" })).toMatchObject({ env: { ok: false, cause: "bad_request" } });
    expect(await call({ site: "demo", save_password: "maybe" })).toMatchObject({ env: { ok: false, cause: "bad_request" } });
    expect(tools.get(KEY)).toBeUndefined();
  });

  it("the audit holds the account 0 times, only the constant, and one record", async () => {
    deps.signIn.mockImplementationOnce(async (ts: ToolSession) => {
      // Held by the session before the audit writes: a later answer or hint that echoed it would be masked.
      expect(ts.secrets.hold(ACCOUNT, "login").masked).toBe(true);
      return outcome({ hints: [`signed in as ${ACCOUNT}`] });
    });
    const { env, raw } = await call({ site: "demo", url: `${ORIGIN}/login`, account: ACCOUNT });
    expect(JSON.stringify(env)).not.toContain(ACCOUNT);
    expect(JSON.stringify(raw)).not.toContain(ACCOUNT);
    const rows = await loginRows();
    expect(rows).toHaveLength(1);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(ACCOUNT);
    expect(text).toContain("(given)");
    expect(text).toContain(ORIGIN);
    expect(text).toContain('"state":"signed_in"');
  });

  it("a sign-in that fails writes one record, the flow's own, and the answer carries its id", async () => {
    // The real flow: a vault sign-in from a remote route is refused (J16) inside its try block, so it audits the failure itself.
    await core.vault.set(SITE_NS, "demo", "password", "Pw-demo-123456", { source: "tool", secret: true });
    const real = new Toolset(core);
    real.register(browserSpec(loginSpec(core)));
    const s = mcp("remote");
    const raw = await real.call("browser_login", { site: "demo", url: `${ORIGIN}/login`, method: "vault", account: ACCOUNT }, ctx(s)) as CallToolResult;
    const env = textOf(raw);
    expect(env).toMatchObject({ ok: false });
    const rows = await loginRows();
    expect(rows).toHaveLength(1);
    expect(env.audit_id).toBe(rows[0]!.id);
    expect(JSON.stringify(rows)).not.toContain(ACCOUNT);
  });
});
