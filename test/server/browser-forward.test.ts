import { PhaseRecorder, withPhases } from "../../src/core/phases.js";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../src/core/index.js";
import { SonbalError, type Envelope, type SessionInfo } from "../../src/core/types.js";
import { Session } from "../../src/mcp/session.js";
import { clientKey } from "../../src/mcp/calls/tracker.js";
import type { ToolCtx } from "../../src/mcp/toolset.js";
import { BROWSER_CONTROL, CONTROL_WAIT_MS } from "../../src/node-link.js";
import { forwardBrowserCall, hubBrowserCall, siteOfMissing } from "../../src/server/browser-forward.js";
import { HubBrowsers } from "../../src/server/browser-route.js";
import { UserSteps } from "../../src/server/user-steps.js";
import { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";
import { testCore } from "../helpers/test-core.js";

class FakeRes extends EventEmitter {
  destroyed = false; writableEnded = false;
  writeHead(): this { return this; }
  write(): boolean { return true; }
  end(): void { this.writableEnded = true; this.emit("close"); }
}
const node = (id: string, caps: string[] = [BROWSER_CONTROL, "browser.own"]): NodeRecord => ({
  id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, capabilities: caps, version: "0.1.0",
});
const remote: SessionInfo = { id: "s1", client: "claude-ai", route: "remote", capabilities: {} };

const cores: Core[] = [];
afterEach(async () => { for (const c of cores.splice(0)) await c.close(); vi.restoreAllMocks(); });

type Reply = unknown | ((nodeId: string, kind: string, args: Record<string, unknown>, deadline: number) => unknown);
async function setup(nodes: NodeRecord[], reply: Reply = { ok: true, data: "ok" }, info: SessionInfo = remote) {
  const core = await testCore();
  cores.push(core);
  const jobs = new JobHub({ clock: core.clock });
  const streams = new Map<string, FakeRes>();
  for (const n of nodes) { const r = new FakeRes(); streams.set(n.id, r); jobs.connect(n, r as unknown as ServerResponse); }
  core.nodeJobs = jobs;
  core.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => false, clock: core.clock });
  const sent: { nodeId: string; kind: string; args: Record<string, unknown>; deadline: number }[] = [];
  vi.spyOn(jobs, "send").mockImplementation(async (nodeId, kind, args, deadline) => {
    sent.push({ nodeId, kind, args: args as Record<string, unknown>, deadline });
    const out = typeof reply === "function" ? (reply as (...a: unknown[]) => unknown)(nodeId, kind, args, deadline) : reply;
    if (out instanceof Error) throw out;
    return out;
  });
  const steps: string[] = [];
  const t: ToolCtx = { session: new Session(info), requestId: 1, resent: false, call: { step: (s: string) => { steps.push(s); } } as never };
  return { core, jobs, streams, sent, t, steps };
}
const ref = (id: string) => ({ kind: "node" as const, nodeId: id, name: `pc-${id}` });

describe("forwardBrowserCall", () => {
  it("forwards with deadline timeout + 15 s and the hub key", async () => {
    const s = await setup([node("a")]);
    const env = await forwardBrowserCall(s.core, s.t, "browser_tabs", { action: "list", timeout_ms: 20_000, session: "w1" }, ref("a"));
    expect(env.ok).toBe(true);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({
      nodeId: "a", kind: BROWSER_CONTROL, deadline: 35_000,
      args: { tool: "browser_tabs", args: { action: "list", timeout_ms: 20_000, session: "w1" }, session: { client: clientKey(remote), name: "w1" }, wait_ms: CONTROL_WAIT_MS, limit_ms: 20_000 },
    });
    expect(s.steps).toContain("running on pc-a");
  });

  it("sends a call again while the PC's browser is still starting, at most twice, and never after another answer", async () => {
    const starting = { ok: false, cause: "not_executed", error: "the browser on this PC was still starting after 10 s, so the call did not start; nothing was done." };
    let n = 0;
    const s = await setup([node("a")], () => (++n < 3 ? starting : { ok: true, data: "ok" }));
    const env = await forwardBrowserCall(s.core, s.t, "browser_tabs", { action: "list", session: "w1" }, ref("a"));
    expect(env).toMatchObject({ ok: true, data: "ok" });
    expect(s.sent).toHaveLength(3);
    const s2 = await setup([node("a")], starting);
    expect(await forwardBrowserCall(s2.core, s2.t, "browser_tabs", { action: "list", session: "w1" }, ref("a"))).toMatchObject({ ok: false, cause: "not_executed" });
    expect(s2.sent).toHaveLength(3);
    const s3 = await setup([node("a")], { ok: false, cause: "not_executed", error: "browser session w1 was busy for 10 s; nothing was done." });
    await forwardBrowserCall(s3.core, s3.t, "browser_tabs", { action: "list", session: "w1" }, ref("a"));
    expect(s3.sent).toHaveLength(1);
  });

  it("takes the PC's phases as they are and counts the rest of the round trip as relay", async () => {
    const s = await setup([node("a")], { ok: true, data: "ok", phases: { session_wait: 40, code: 10 } });
    const rec = new PhaseRecorder();
    await withPhases(rec, () => forwardBrowserCall(s.core, s.t, "browser_run", { code: "1" }, ref("a")));
    const got = rec.snapshot()!;
    expect(got).toMatchObject({ session_wait: 40, code: 10 });
    expect(got.relay).toBeGreaterThanOrEqual(0);
  });

  it("merges events, steps_started, images and the browser label", async () => {
    const ok = { ok: true, data: { tabs: [] }, browser: "Chrome 157 (your browser)", browser_events: [{ type: "x" }], images: [{ mime: "image/png", base64: "aGk=" }], audit_id: "pc-audit-1", hints: ["h"] };
    const s = await setup([node("a")], ok);
    const env = await forwardBrowserCall(s.core, s.t, "browser_shot", {}, ref("a"));
    expect(env).toMatchObject({ ok: true, browser: "Chrome 157 (your browser) on pc-a", browser_events: [{ type: "x" }], pc_audit_id: "pc-audit-1", hints: ["h"], _images: [{ mime: "image/png", base64: "aGk=" }] });
    expect(env).not.toHaveProperty("audit_id");
    expect(env).not.toHaveProperty("images");
    const failed = { ok: false, cause: "engine_failed", error: "boom", steps_started: [{ n: 1 }], browser_events: [{ type: "y" }], retry: true };
    const f = await setup([node("a")], failed);
    expect(await forwardBrowserCall(f.core, f.t, "browser", { cmd: "x" }, ref("a"))).toMatchObject({ ok: false, cause: "engine_failed", steps_started: [{ n: 1 }], browser_events: [{ type: "y" }], retry: true });
  });

  it("carries a needs_decision answer's dialog and ask_timeout_s", async () => {
    const asked = { ok: false, cause: "needs_decision", error: "a confirm dialog waits", dialog: { dialog_id: "d1", tab: 1, type: "confirm", message: "Sure?" }, ask_timeout_s: 120, next_steps: ["browser_dialog answer {dialog_id, accept}"] };
    const s = await setup([node("a")], asked);
    expect(await forwardBrowserCall(s.core, s.t, "browser", { cmd: "click" }, ref("a"))).toMatchObject({ ok: false, cause: "needs_decision", dialog: asked.dialog, ask_timeout_s: 120 });
  });

  it("masks again with the hub redactor", async () => {
    const s = await setup([node("a")], { ok: true, data: "token hub-only-value-123456 here", hints: ["x hub-only-value-123456"], browser: "Chrome" });
    s.core.redactor.register("hub-only-value-123456");
    const env = await forwardBrowserCall(s.core, s.t, "browser_read", {}, ref("a"));
    expect(JSON.stringify(env)).not.toContain("hub-only-value-123456");
  });

  it("a forwarded browser_login audits the account as given, as the local tool does; the PC still gets it", async () => {
    const s = await setup([node("a")], { ok: true, data: "signed in" });
    const account = "someone.private@example.com";
    const env = await forwardBrowserCall(s.core, s.t, "browser_login", { site: "demo", account, url: "https://example.com" }, ref("a"));
    const sym = Object.getOwnPropertySymbols(env).find((x) => x.description === "auditDetail")!;
    const detail = (env as unknown as Record<symbol, unknown>)[sym];
    expect(JSON.stringify(detail)).not.toContain(account);
    expect(detail).toMatchObject({ sent: { site: "demo", account: "(given)" } });
    expect((s.sent[0]!.args as { args: Record<string, unknown> }).args.account).toBe(account);
  });

  it("malformed answer is upstream_error", async () => {
    const s = await setup([node("a")], { ok: "yes" });
    expect(await forwardBrowserCall(s.core, s.t, "browser_tabs", { action: "list" }, ref("a"))).toMatchObject({ ok: false, cause: "upstream_error", error: "the PC could not do it: malformed answer" });
  });

  it("a refusal by the PC keeps its cause", async () => {
    const s = await setup([node("a")], new SonbalError("bad_request", "the PC could not do it: browser.control: session must name a client"));
    expect(await forwardBrowserCall(s.core, s.t, "browser_tabs", { action: "list" }, ref("a"))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a PC that does not answer is node_unavailable with its last signal and the three next steps", async () => {
    const s = await setup([node("a")], new SonbalError("unreachable", "the PC did not answer (last signal 40 s ago)"));
    const env = await forwardBrowserCall(s.core, s.t, "browser_run", { code: "1" }, ref("a"));
    expect(env).toMatchObject({ ok: false, cause: "node_unavailable" });
    expect(String(env.error)).toContain("last signal 40 s ago");
    expect(String(env.error)).toContain("the call may have run on the PC");
    const steps = (env.next_steps as string[]).join("\n");
    expect(steps).toContain("browser_tabs status");
    expect(steps).toContain("turn the PC on");
    expect(steps).toContain("browser_tabs use_node");
  });

  it("a secret_not_found for a site stored on the hub carries the hub-vault hint", async () => {
    const miss = { ok: false, cause: "secret_not_found", error: "No stored value for demo.password.", next_steps: ['secret_request("site:demo")'] };
    const s = await setup([node("a")], miss);
    await s.core.vault.set("site", "demo", "password", "hub-held-secret", { source: "tool", secret: true });
    const env = await forwardBrowserCall(s.core, s.t, "browser", { cmd: "fill" }, ref("a"));
    expect(env.cause).toBe("secret_not_found");
    expect(String(env.error)).toContain('stored on the hub, which only the hub\'s own browser uses; save it on pc-a with `secret_request("site:demo")`');
    const none = await setup([node("a")], miss);
    expect(String((await forwardBrowserCall(none.core, none.t, "browser", { cmd: "fill" }, ref("a"))).error)).not.toContain("stored on the hub");
  });

  it("the PC's secret_ref decides the kind of entry, not the message's shape; an old PC's message still works (B5 M5)", () => {
    // A connector field the PC named: no site, whatever the message looks like.
    expect(siteOfMissing({ error: "No stored value for binance.api_key.", secret_ref: { kind: "connector" } })).toBeUndefined();
    expect(siteOfMissing({ error: "anything", secret_ref: { kind: "site", site: "demo" } })).toBe("demo");
    // Older PCs: the message only.
    expect(siteOfMissing({ error: "No stored value for demo.password." })).toBe("demo");
    expect(siteOfMissing({ error: "No stored value for site.demo.password." })).toBe("demo");
    expect(siteOfMissing({ error: "No stored value for binance.main.api_key." })).toBeUndefined();
  });

  it("a connector secret_not_found gets no hub-vault hint even when a site of that name is on the hub (B5 M5)", async () => {
    const miss = { ok: false, cause: "secret_not_found", error: "No stored value for binance.api_key.", secret_ref: { kind: "connector" } };
    const s = await setup([node("a")], miss);
    await s.core.vault.set("site", "binance", "api_key", "hub-held-secret", { source: "tool", secret: true });
    const env = await forwardBrowserCall(s.core, s.t, "browser", { cmd: "fill" }, ref("a"));
    expect(env.cause).toBe("secret_not_found");
    expect(String(env.error)).not.toContain("stored on the hub");
  });
});

describe("hubBrowserCall", () => {
  const local = vi.fn(async (): Promise<Envelope> => ({ ok: true, data: "local" }));

  it("drop mid-call: node_unavailable, the binding is kept, and the next call reaches the same PC session", async () => {
    let drop = true;
    const s = await setup([node("a"), node("b")], () => (drop ? new SonbalError("unreachable", "the PC did not answer (last signal 50 s ago)") : { ok: true, data: "back" }));
    const first = await hubBrowserCall(s.core, s.t, "browser_run", { code: "1" }, local);
    expect(first).toMatchObject({ ok: false, cause: "node_unavailable" });
    expect(s.core.hubBrowsers!.bound({ client: clientKey(remote), name: "default" })).toMatchObject({ nodeId: expect.stringMatching(/^[ab]$/) });
    const pinned = s.sent[0]!.nodeId;
    drop = false;
    const second = await hubBrowserCall(s.core, s.t, "browser_run", { code: "1" }, local);
    expect(second).toMatchObject({ ok: true, data: "back" });
    expect(s.sent[1]!.nodeId).toBe(pinned);
    expect(s.sent[1]!.args.session).toEqual(s.sent[0]!.args.session);
    expect(local).not.toHaveBeenCalled();
  });

  it("a call for a PC that is not connected says that nothing ran", async () => {
    const s = await setup([node("a")], new SonbalError("unreachable", "the PC did not answer (last signal 20 s ago): it is not connected, so nothing was sent", { not_sent: true }));
    const env = await hubBrowserCall(s.core, s.t, "browser_run", { code: "1" }, local);
    expect(env).toMatchObject({ ok: false, cause: "node_unavailable", error: expect.stringContaining("nothing ran") });
    expect(String(env.error)).not.toContain("may have run");
  });

  it("an attached session no longer gets no_browser: it goes to its own PC", async () => {
    const info: SessionInfo = { id: "s2", client: "claude-code via pc-a", route: "attached", node: "a", capabilities: {} };
    const s = await setup([node("a"), node("b")], { ok: true, data: "fine" }, info);
    expect(await hubBrowserCall(s.core, s.t, "browser_tabs", { action: "list" }, local)).toMatchObject({ ok: true, data: "fine" });
    expect(s.sent[0]!.nodeId).toBe("a");
    const bare = await setup([node("a", ["notify"]), node("b")], { ok: true }, info);
    expect(await hubBrowserCall(bare.core, bare.t, "browser_tabs", { action: "list" }, local)).toMatchObject({ ok: false, cause: "no_browser", error: expect.stringContaining("your PC has no browser") });
  });

  it("no backend answers no_browser with next steps", async () => {
    const s = await setup([]);
    const env = await hubBrowserCall(s.core, s.t, "browser_shot", {}, local);
    expect(env).toMatchObject({ ok: false, cause: "no_browser" });
    expect((env.next_steps as string[]).length).toBeGreaterThan(0);
  });

  it("two hub sessions of one client are two PC sessions; a bad session name is bad_request", async () => {
    const s = await setup([node("a")]);
    await hubBrowserCall(s.core, s.t, "browser_tabs", { action: "list", session: "one" }, local);
    await hubBrowserCall(s.core, s.t, "browser_tabs", { action: "list", session: "two" }, local);
    expect((s.sent[0]!.args.session as { name: string }).name).toBe("one");
    expect((s.sent[1]!.args.session as { name: string }).name).toBe("two");
    expect(await hubBrowserCall(s.core, s.t, "browser_tabs", { action: "list", session: "bad name!" }, local)).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("the hub's own browser runs the local handler", async () => {
    const s = await setup([]);
    s.core.hubBrowsers = new HubBrowsers(s.jobs, { hubBrowser: () => true, clock: s.core.clock });
    expect(await hubBrowserCall(s.core, s.t, "browser_shot", {}, local)).toMatchObject({ ok: true, data: "local" });
    expect(local).toHaveBeenCalledTimes(1);
  });
});

describe("a sign-in handed to the user", () => {
  const caps = [BROWSER_CONTROL, "browser.own", "browser.user_step"];
  const waits = (asks: string) => ({ ok: true, data: { state: "needs_user", tab: 7, site: "shop.example", asks }, next_steps: ["old"] });
  const login = async (o: { caps?: string[]; asks?: string; base?: boolean; off?: boolean }) => {
    const s = await setup([node("a", o.caps ?? caps)], waits(o.asks ?? "captcha"));
    if (o.base !== false) s.core.userSteps = new UserSteps(s.core.clock, "https://hub.example/");
    if (o.off) s.core.config.get().browser.user_page = false;
    const env = await hubBrowserCall(s.core, s.t, "browser_login", { url: "https://shop.example/login" }, async () => ({ ok: true }));
    return { s, env, page: (env.data as { user_page?: string }).user_page };
  };
  it("gets a link of the hub's own, which names the tab only on the hub", async () => {
    const { s, env, page } = await login({});
    expect(page).toMatch(/^https:\/\/hub\.example\/step\/[\w-]{22}$/);
    expect(String((env.next_steps as string[])[0])).toContain(page!);
    expect((env.next_steps as string[])[0]).toMatch(/do not type a CAPTCHA for them/);
    expect(s.core.userSteps!.get(page!.split("/").at(-1)!)).toMatchObject({ nodeId: "a", tab: 7, site: "shop.example" });
  });
  it("gets none for a passkey, with the switch off, from an older PC or without a public address", async () => {
    for (const o of [{ asks: "passkey" }, { off: true }, { caps: [BROWSER_CONTROL, "browser.own"] }, { base: false }]) expect((await login(o)).page, JSON.stringify(o)).toBeUndefined();
  });
});
