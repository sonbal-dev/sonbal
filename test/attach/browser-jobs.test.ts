import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserJobHandlers } from "../../src/attach/browser-jobs.js";
import { auditSession } from "../../src/core/audit.js";
import { SonbalError, type Envelope } from "../../src/core/types.js";
import { CallQueue } from "../../src/core/calls.js";
import { CONTROL_WAIT_MS } from "../../src/node-link.js";
import { callLimitMs, LiveUse, sessionKeyOf } from "../../src/mcp/tools/browser/common.js";
import { Session } from "../../src/mcp/session.js";
import { refuseSiteOffDevice } from "../../src/web/control/secret-input.js";
import type { ToolCtx } from "../../src/mcp/toolset.js";
import type { Core } from "../../src/core/index.js";
import { testCore } from "../helpers/test-core.js";

const cores: Core[] = [];
afterEach(async () => { for (const c of cores.splice(0)) await c.close(); });

async function setup(reply: (name: string, args: Record<string, unknown>, t: ToolCtx) => Envelope | Promise<Envelope> = () => ({ ok: true, data: "fine" })) {
  const core = await testCore();
  cores.push(core);
  const runs: { name: string; args: Record<string, unknown>; t: ToolCtx }[] = [];
  const toolset = { run: async (name: string, args: Record<string, unknown>, t: ToolCtx) => { runs.push({ name, args, t }); return await reply(name, args, t); } };
  return { core, runs, h: createBrowserJobHandlers(core, toolset) };
}
const job = (over: Record<string, unknown> = {}) => ({
  tool: "browser_tabs", args: { action: "status" }, session: { client: "claude.ai", name: "default" }, wait_ms: CONTROL_WAIT_MS, limit_ms: 30_000, ...over,
});

describe("browser.control", () => {
  it("runs the tool under the hub key, as a local session that came from the hub", async () => {
    const { runs, h } = await setup();
    const out = await h["browser.control"](job());
    expect(out).toEqual({ ok: true, data: "fine" });
    expect(runs).toHaveLength(1);
    const { t, name } = runs[0]!;
    expect(name).toBe("browser_tabs");
    expect(t.browserKey).toEqual({ client: "hub:claude.ai", name: "default" });
    expect(t.session.info.route).toBe("local");
    expect(t.session.info.via).toBe("hub");
    expect(t.session.info.client).toBe("claude.ai (from the hub)");
    expect(auditSession(t.session.info)).toMatchObject({ route: "local", via: "hub" });
  });

  it("hub keys apart: a PC-local default and a hub default are different sessions, whatever the call's session argument", () => {
    const local = sessionKeyOf(new Session({ id: "s1", client: "claude.ai", route: "local", capabilities: {} }), undefined, undefined, new LiveUse()).key;
    const hub = { client: "hub:claude.ai", name: "default" };
    const forced = sessionKeyOf(new Session({ id: "s2", client: "x", route: "local", capabilities: {} }), "other", undefined, new LiveUse(), Date.now(), hub);
    expect(forced).toEqual({ key: hub });
    expect(forced.key).not.toEqual(local);
    expect(forced.hint).toBeUndefined();
  });

  it("two hub clients with one session name are two PC sessions", async () => {
    const { runs, h } = await setup();
    await h["browser.control"](job());
    await h["browser.control"](job({ session: { client: "other-app", name: "default" } }));
    expect(runs[0]!.t.browserKey).not.toEqual(runs[1]!.t.browserKey);
  });

  it("a tool failure comes back as ok:false with steps_started and browser_events", async () => {
    const { h } = await setup(() => ({
      ok: false, cause: "engine_failed", error: "it broke", steps_started: ["click #a"], browser_events: [{ kind: "console" }], browser: "Chrome 157 on e2e-pc (your browser)", hints: ["h"],
    }));
    const out = await h["browser.control"](job());
    expect(out).toMatchObject({ ok: false, cause: "engine_failed", error: "it broke", steps_started: ["click #a"], browser_events: [{ kind: "console" }], hints: ["h"] });
  });

  it("masks every text and carries images as base64", async () => {
    const { core, h } = await setup(() => ({ ok: true, data: { text: "the key is hunter2-secret-value" }, _images: [{ mime: "image/png", base64: "aGk=" }] }));
    core.redactor.register("hunter2-secret-value");
    const out = await h["browser.control"](job()) as { data: { text: string }; images: unknown[] };
    expect(JSON.stringify(out)).not.toContain("hunter2-secret-value");
    expect(out.images).toEqual([{ mime: "image/png", base64: "aGk=" }]);
    expect(out).not.toHaveProperty("_images");
  });

  it("a job that runs past the PC budget resolves with the final envelope; no answerNow is offered", async () => {
    const { runs, h } = await setup(async () => { await new Promise((r) => setTimeout(r, 60)); return { ok: true, data: "late but whole" }; });
    const out = await h["browser.control"](job({ limit_ms: 20 }));
    expect(out).toEqual({ ok: true, data: "late but whole" });
    const t = runs[0]!.t;
    expect(t.answerNow).toBeUndefined();
    expect(t.call?.answerWith({ content: [] })).toBe(false);
    expect(t.call?.answered).toBe(false);
  });

  it("the line wait beyond wait_ms answers not_executed", async () => {
    const { core, h } = await setup(async (_n, _a, t) => {
      try {
        await core.queue.run("control|busy", { ...(t.call ? { call: t.call } : {}), label: "x" }, async () => ({ ok: true }));
        return { ok: true };
      } catch (e) {
        return { ok: false, cause: (e as SonbalError).cause, error: (e as Error).message };
      }
    });
    expect(core.queue).toBeInstanceOf(CallQueue);
    let release!: () => void;
    const held = core.queue.run("control|busy", { label: "holder" }, () => new Promise<void>((r) => { release = r; }));
    const started = Date.now();
    const out = await h["browser.control"](job({ wait_ms: 80 })) as { ok: boolean; cause: string };
    release();
    await held;
    expect(out).toMatchObject({ ok: false, cause: "not_executed" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("the line wait is capped at CONTROL_WAIT_MS whatever the job asks", async () => {
    const { runs, h } = await setup();
    await h["browser.control"](job({ wait_ms: 999_999 }));
    expect(runs[0]!.t.call?.budget.waitMs).toBe(CONTROL_WAIT_MS);
  });

  it("the call must start within CONTROL_WAIT_MS of the job's arrival: the session's open counts (startBy, B5 M4)", async () => {
    const { runs, h } = await setup();
    const before = Date.now();
    await h["browser.control"](job());
    const t = runs[0]!.t;
    expect(t.startBy).toBe(t.call!.startedAt + CONTROL_WAIT_MS);
    expect(t.startBy!).toBeGreaterThanOrEqual(before + CONTROL_WAIT_MS);
  });

  it("hub.browser_control: false refuses every browser.control job with its cause; nothing runs (M9)", async () => {
    const { core, runs, h } = await setup();
    writeFileSync(core.paths.config, "hub:\n  browser_control: false\n");
    core.config.reload();
    await expect(h["browser.control"](job())).rejects.toMatchObject({ cause: "blocked_by_policy", message: expect.stringContaining("hub.browser_control is false") });
    expect(runs).toHaveLength(0);
    expect(core.config.get().hub.browser_control).toBe(false);
  });

  it("an unknown tool is refused as bad_request", async () => {
    const { runs, h } = await setup();
    await expect(h["browser.control"](job({ tool: "read_url" }))).rejects.toMatchObject({ cause: "bad_request" });
    await expect(h["browser.control"](job({ tool: "browser_tabs", args: "no" }))).rejects.toMatchObject({ cause: "bad_request" });
    await expect(h["browser.control"](job({ session: { client: "c", name: "bad name!" } }))).rejects.toMatchObject({ cause: "bad_request" });
    await expect(h["browser.control"]("nope")).rejects.toMatchObject({ cause: "bad_request" });
    expect(runs).toHaveLength(0);
  });

  it("a site placeholder from a hub job resolves from the PC vault: route local passes the off-device check", async () => {
    const { runs, h } = await setup();
    await h["browser.control"](job({ tool: "browser_input", args: { text: "{{secret:site.demo.password}}" } }));
    const route = runs[0]!.t.session.info.route;
    expect(() => refuseSiteOffDevice(route, "{{secret:site.demo.password}}")).not.toThrow();
    expect(() => refuseSiteOffDevice("attached", "{{secret:site.demo.password}}")).toThrow(/J16/);
  });
});

describe("callLimitMs", () => {
  it("follows each tool's own limit", () => {
    expect(callLimitMs("browser_tabs", {})).toBe(30_000);
    expect(callLimitMs("browser_shot", { timeout_ms: 5_000 })).toBe(5_000);
    expect(callLimitMs("browser", { cmds: ["a", "b", "c"], timeout_ms: 10_000 })).toBe(30_000);
    expect(callLimitMs("browser", { cmd: "open x" })).toBe(30_000);
    expect(callLimitMs("browser_run", { timeout_s: 70 })).toBeGreaterThan(70_000);
    expect(callLimitMs("browser_run", {})).toBeGreaterThan(60_000);
    expect(callLimitMs("browser_login", { wait: true, timeout_s: 100 })).toBe(115_000);
    expect(callLimitMs("browser_login", {})).toBe(120_000);
    expect(callLimitMs("browser_tabs", { timeout_ms: "x" })).toBe(30_000);
  });

  it("a browser_login timeout_ms out of range falls back to the sign-in's own limit", () => {
    expect(callLimitMs("browser_login", { timeout_ms: 20_000 })).toBe(20_000);
    expect(callLimitMs("browser_login", { timeout_ms: -5 })).toBe(120_000);
    expect(callLimitMs("browser_login", { timeout_ms: 1e12 })).toBe(120_000);
    expect(callLimitMs("browser_login", { timeout_ms: 1.5 })).toBe(120_000);
  });
});

describe("site.request", () => {
  const links = { secretUrl: (c: string, p?: string, _f?: string[], o?: { full?: boolean; prefill?: Record<string, string> }) => `http://127.0.0.1:1/secret?c=${c}&p=${p ?? ""}&f=${(_f ?? []).join(",")}&full=${o?.full === true}&origins=${o?.prefill?.origins ?? ""}`, open: async () => true };

  it("opens the PC entry page and names the PC; nothing is written to the vault", async () => {
    const core = await testCore();
    cores.push(core);
    const opened: string[] = [];
    const h = createBrowserJobHandlers(core, { run: async () => ({ ok: true }) }, { links, open: async (u) => { opened.push(u.href); return "extension"; }, pcName: "e2e-pc" });
    const before = core.vault.list().length;
    const out = await h["site.request"]({ site: "demo", url: "https://demo.example.test/login?token=x" });
    expect(out).toEqual({ opened_on: "e2e-pc", where: "extension" });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("c=site");
    expect(opened[0]).toContain("p=demo");
    expect(opened[0]).toContain("full=true");
    expect(opened[0]).toContain("origins=https://demo.example.test");
    expect(opened[0]).not.toContain("token");
    expect(core.vault.list().length).toBe(before);
  });

  it("the default opener never shows the admin page in the dedicated window: the system browser opens it when no extension is paired", async () => {
    const core = await testCore();
    cores.push(core);
    const sent: string[] = [];
    const h = createBrowserJobHandlers(core, { run: async () => ({ ok: true }) }, { links: { ...links, open: async (u: string) => { sent.push(u); return true; } }, pcName: "e2e-pc" });
    const out = await h["site.request"]({ site: "demo" });
    expect(out).toEqual({ opened_on: "e2e-pc", where: "system" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("p=demo");
  });

  it("asks only for the fields the hub named, and refuses a field a site sign-in does not have", async () => {
    const core = await testCore();
    cores.push(core);
    const opened: string[] = [];
    const h = createBrowserJobHandlers(core, { run: async () => ({ ok: true }) }, { links, open: async (u) => { opened.push(u.href); return "extension"; }, pcName: "e2e-pc" });
    await h["site.request"]({ site: "demo", fields: ["password"] });
    expect(opened[0]).toContain("f=password");
    await expect(h["site.request"]({ site: "demo", fields: ["pin"] })).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("refuses a bad site name or url as bad_request", async () => {
    const core = await testCore();
    cores.push(core);
    const h = createBrowserJobHandlers(core, { run: async () => ({ ok: true }) }, { links, open: async () => "system", pcName: "e2e-pc" });
    await expect(h["site.request"]({ site: "bad name" })).rejects.toMatchObject({ cause: "bad_request" });
    await expect(h["site.request"]({ site: "demo", url: "ftp://x" })).rejects.toMatchObject({ cause: "bad_request" });
    await expect(h["site.request"]({})).rejects.toMatchObject({ cause: "bad_request" });
  });
});
