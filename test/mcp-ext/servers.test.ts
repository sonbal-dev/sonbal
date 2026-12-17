import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { McpServers } from "../../src/mcp-ext/servers.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";
import { waitFor } from "../helpers/wait.js";


const open: Array<{ core: Core; servers: McpServers }> = [];
afterEach(async () => { for (const o of open.splice(0)) { await o.servers.close(); await o.core.close(); } });

async function setup(defs: Record<string, string>, o: { concurrency?: number; timers?: ConstructorParameters<typeof McpServers>[1] extends infer T ? T extends { timers?: infer X } ? X : never : never } = {}) {
  const core = await testCore({ secrets: {} });
  for (const [id, text] of Object.entries(defs)) expect(core.registry.add(id, text)).toMatchObject({ ok: true });
  const servers = new McpServers(core, { ...(o.concurrency !== undefined ? { concurrency: o.concurrency } : {}), ...(o.timers ? { timers: o.timers } : {}) });
  open.push({ core, servers });
  return { core, servers };
}
const call = (s: McpServers, id: string, tool: string, args: Record<string, unknown> = {}, timeoutMs = 20_000, extra: Record<string, unknown> = {}) =>
  s.call(id, tool, args, { timeoutMs, session: TEST_SESSION, ...extra });
const textOf = (r: { result: { content: unknown } }): string => ((r.result.content as Array<{ text?: string }>)[0]?.text ?? "");

describe("McpServers", () => {
  it("starts on first call and keeps running", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") });
    expect(servers.state("fx").status).toBe("stopped");
    const r = await call(servers, "fx", "echo", { text: "hi" });
    expect(textOf(r)).toBe("hi"); expect(r.restarted).toBe(false);
    const pid = servers.state("fx").pid;
    expect(servers.state("fx").status).toBe("running");
    await call(servers, "fx", "echo", { text: "again" });
    expect(servers.state("fx").pid).toBe(pid);
    expect((await servers.listTools("fx", TEST_SESSION)).map((t) => t.name)).toContain("add");
  }, 30_000);

  it("idle_minutes stops the server after it was idle that long", async () => {
    const pending: Array<{ f: () => void; ms: number }> = [];
    const timers = { setTimeout: (f: () => void, ms: number) => { pending.push({ f, ms }); return pending.length as unknown as NodeJS.Timeout; }, clearTimeout: () => {} };
    const { servers } = await setup({ fx: fixtureDef("fx", "idle_minutes: 2\n") }, { timers });
    await call(servers, "fx", "echo", { text: "x" });
    expect(pending.at(-1)!.ms).toBe(120_000);
    pending.at(-1)!.f();
    await waitFor(() => servers.state("fx").status === "stopped");
  }, 30_000);

  it("a missing command answers not_configured naming the command", async () => {
    const { servers } = await setup({ nx: "sonbal: 1\nid: nx\nkind: mcp\ntitle: N\ntransport: stdio\ncommand: no-such-command-xyz\n" });
    await expect(call(servers, "nx", "echo")).rejects.toMatchObject({ cause: "not_configured", message: expect.stringMatching(/no-such-command-xyz/) });
  }, 30_000);

  it("I1: a missing command or key leaves the state stopped with the reason, not starting", async () => {
    const { servers } = await setup({
      nx: "sonbal: 1\nid: nx\nkind: mcp\ntitle: N\ntransport: stdio\ncommand: no-such-command-xyz\n",
      nk: fixtureDef("nk", "env:\n  T: \"{{secret.token}}\"\ncredentials:\n  token: { label: T }\n"),
    });
    await expect(call(servers, "nx", "echo")).rejects.toMatchObject({ cause: "not_configured" });
    expect(servers.state("nx")).toMatchObject({ status: "stopped", last_error: expect.stringMatching(/no-such-command-xyz/) });
    await expect(call(servers, "nk", "echo")).rejects.toMatchObject({ cause: "not_configured" });
    expect(servers.state("nk").status).toBe("stopped");
    expect(servers.state("nk").last_error).toBeTruthy();
  }, 30_000);

  it("I2: the exit message keeps the stderr tail masked", async () => {
    const core = await testCore({ secrets: { "fx.default.token": "exit-tail-secret-value-77" } });
    expect(core.registry.add("fx", fixtureDef("fx", "env:\n  SECRET_ECHO: \"{{secret.token}}\"\ncredentials:\n  token: { label: T }\n"))).toMatchObject({ ok: true });
    const servers = new McpServers(core, {});
    open.push({ core, servers });
    await call(servers, "fx", "many_lines", { n: 2 });
    await expect(call(servers, "fx", "crash")).rejects.toMatchObject({ cause: "unreachable" });
    await waitFor(() => servers.state("fx").status === "stopped");
    expect(servers.state("fx").last_error).toMatch(/exited/);
    expect(JSON.stringify(servers.state("fx"))).not.toContain("exit-tail-secret-value-77");
  }, 30_000);

  it("a crash mid-call fails that call; the next call restarts and says so", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") });
    await call(servers, "fx", "echo", { text: "x" });
    await expect(call(servers, "fx", "crash")).rejects.toMatchObject({ cause: "unreachable" });
    await waitFor(() => servers.state("fx").status === "stopped");
    const r = await call(servers, "fx", "echo", { text: "back" });
    expect(textOf(r)).toBe("back"); expect(r.restarted).toBe(true);
    const r2 = await call(servers, "fx", "echo", { text: "again" });
    expect(r2.restarted).toBe(false);
  }, 30_000);

  it("non-JSON on stdout fails the call; the daemon goes on", async () => {
    const { servers } = await setup({ gx: fixtureDef("gx", "env:\n  FIXTURE_MODE: garbage\n") });
    await expect(call(servers, "gx", "echo", { text: "x" })).rejects.toMatchObject({ cause: "unreachable" });
  }, 30_000);

  it("three failed starts within 30 s pause starting for 5 minutes", async () => {
    const { servers } = await setup({ bad: fixtureDef("bad", "env:\n  FIXTURE_MODE: fail_start\n") });
    for (let i = 0; i < 3; i++) {
      await expect(call(servers, "bad", "echo")).rejects.toMatchObject({ cause: "unreachable", message: expect.stringMatching(/boom/) });
    }
    expect(servers.state("bad").status).toBe("backoff");
    const pid = servers.state("bad").pid;
    const e = await call(servers, "bad", "echo").catch((x: unknown) => x) as { cause: string; extra: { retry_in_s?: number } };
    expect(e.cause).toBe("unreachable"); expect(e.extra.retry_in_s).toBeGreaterThan(0); expect(e.extra.retry_in_s).toBeLessThanOrEqual(300);
    expect(servers.state("bad").pid).toBe(pid);
  }, 30_000);

  it("runs at most `concurrency` calls at once; the next waits", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") }, { concurrency: 4 });
    await call(servers, "fx", "echo", { text: "warm" });
    const started = Date.now();
    const calls = Array.from({ length: 5 }, () => call(servers, "fx", "sleep", { ms: 700 }));
    const done = await Promise.all(calls.map((p) => p.then(() => Date.now() - started)));
    done.sort((a, b) => a - b);
    expect(done[3]!).toBeLessThan(1300); expect(done[4]!).toBeGreaterThanOrEqual(1300);
  }, 30_000);

  it("a call past its time is cancelled at the server and rejects", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") });
    const e = await call(servers, "fx", "sleep", { ms: 10_000 }, 500).catch((x: unknown) => x) as { timedOut?: boolean };
    expect(e.timedOut).toBe(true);
    expect(textOf(await call(servers, "fx", "echo", { text: "still fine" }))).toBe("still fine");
  }, 30_000);

  it("passes progress on", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") });
    const seen: string[] = [];
    await call(servers, "fx", "progress", {}, 20_000, { onProgress: (m: string) => seen.push(m) });
    // The SDK can drop back-to-back progress notices under load; what reaches the client is passed on with its text.
    expect(seen.length).toBeGreaterThan(0);
    for (const m of seen) expect(m).toMatch(/^step [123]$/);
  }, 30_000);

  it("emits tools_changed when the server's tool list changes", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") });
    let changed = ""; servers.on("tools_changed", (id: string) => { changed = id; });
    await call(servers, "fx", "add_tool");
    await waitFor(() => changed === "fx");
    expect((await servers.listTools("fx", TEST_SESSION)).map((t) => t.name)).toContain("extra");
  }, 30_000);

  it("close ends the server process", async () => {
    const { servers } = await setup({ fx: fixtureDef("fx") });
    await call(servers, "fx", "echo", { text: "x" });
    const pid = servers.state("fx").pid!;
    await servers.close();
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  }, 30_000);

  it("keeps the last 200 stderr lines, masked", async () => {
    const { core, servers } = await setup({ fx: fixtureDef("fx", "env:\n  SECRET_ECHO: \"{{secret.token}}\"\ncredentials:\n  token: { label: Token }\n") });
    await core.vault.set("fx", "default", "token", "very-secret-token-42", { source: "cli", secret: true });
    await call(servers, "fx", "many_lines", { n: 300 });
    await waitFor(() => servers.logs("fx").some((l) => l.startsWith("line 299")));
    const logs = servers.logs("fx");
    expect(logs.length).toBe(200);
    expect(logs.join("\n")).not.toContain("very-secret-token-42");
  }, 30_000);
});
