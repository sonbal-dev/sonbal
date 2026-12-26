import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { McpCatalog, retryWaitMs } from "../../src/mcp-ext/catalog.js";
import { testCore } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { waitFor } from "../helpers/wait.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";

const open: Core[] = [];
afterEach(async () => { for (const c of open.splice(0)) await c.close(); });
async function core(o: { config?: string; home?: ReturnType<typeof tmpHome> } = {}): Promise<Core> {
  const c = await testCore({ ...(o.config ? { config: o.config } : {}), ...(o.home ? { home: o.home } : {}) });
  open.push(c);
  return c;
}

describe("McpCatalog", () => {
  it("fetches a new server's tools, keeps them in state, and survives a restart", async () => {
    const home = tmpHome();
    const c = await core({ home });
    expect(c.registry.add("fx", fixtureDef("fx"))).toMatchObject({ ok: true });
    await waitFor(() => (c.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    expect(c.mcpCatalog.get("fx")!.tools.map((t) => t.name)).toContain("echo");
    expect(existsSync(join(home.state, "mcp-catalog.json"))).toBe(true);
    const fp = c.mcpCatalog.get("fx")!.fingerprint;
    await c.close(); open.pop();
    const c2 = await core({ home });
    expect(c2.mcpCatalog.get("fx")).toMatchObject({ fingerprint: fp });
    expect(c2.mcp.state("fx").status).toBe("stopped");   // a cached list does not start the server
  }, 40_000);

  it("a changed definition gets a new fingerprint and its tools again", async () => {
    const c = await core();
    c.registry.add("fx", fixtureDef("fx"));
    await waitFor(() => (c.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    const fp = c.mcpCatalog.get("fx")!.fingerprint;
    c.registry.add("fx", fixtureDef("fx", "timeout_s: 30\n"));
    await waitFor(() => c.mcpCatalog.get("fx")!.fingerprint !== fp && c.mcpCatalog.get("fx")!.tools.length > 0, 20_000);
  }, 40_000);

  it("under policy.extensions confirm nothing starts before confirmation", async () => {
    const c = await core({ config: "policy:\n  extensions: confirm\n" });
    c.registry.add("fx", fixtureDef("fx"));
    await waitFor(() => c.mcpCatalog.get("fx") !== undefined);
    expect(c.mcpCatalog.needsConfirm("fx")).toBe(true);
    expect(c.mcpCatalog.get("fx")).toMatchObject({ tools: [], error: expect.stringMatching(/confirmation/) });
    expect(c.mcp.state("fx").status).toBe("stopped");
    c.mcpCatalog.confirm("fx");
    expect(c.mcpCatalog.needsConfirm("fx")).toBe(false);
    await waitFor(() => (c.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    expect(readFileSync(join(c.paths.state, "mcp-confirmed.json"), "utf8")).toContain("fx");
  }, 40_000);

  it("a server that does not start keeps the connector with the error and no tools", async () => {
    const c = await core();
    expect(c.registry.add("bad", fixtureDef("bad", "env:\n  FIXTURE_MODE: fail_start\n"))).toMatchObject({ ok: true });
    await waitFor(() => c.mcpCatalog.get("bad")?.error !== undefined, 20_000);
    expect(c.mcpCatalog.get("bad")).toMatchObject({ tools: [], error: expect.stringMatching(/boom/) });
    expect(c.registry.get("bad")).toBeDefined();
  }, 40_000);

  it("every failed list is asked for again at once when the program has come up (its address was not known at the first try)", async () => {
    const c = await core();
    expect(c.registry.add("early", fixtureDef("early", "env:\n  FIXTURE_MODE: fail_start\n"))).toMatchObject({ ok: true });
    await waitFor(() => c.mcpCatalog.get("early")?.error !== undefined, 20_000);
    c.mcpCatalog.retryAll();
    await waitFor(() => c.mcpCatalog.get("early")?.failures === 2, 20_000);
  }, 40_000);

  it("a failed list is fetched again once it is five minutes old (not before), under an unchanged definition", async () => {
    const c = await core();
    const clock = c.clock as unknown as { advance(ms: number): void };
    expect(c.registry.add("flaky", fixtureDef("flaky", "env:\n  FIXTURE_MODE: fail_start\n"))).toMatchObject({ ok: true });
    await waitFor(() => c.mcpCatalog.get("flaky")?.error !== undefined, 20_000);
    const failedAt = c.mcpCatalog.get("flaky")!.fetched_at;
    c.mcpCatalog.retryFailed();   // too soon: nothing happens
    expect(c.mcpCatalog.get("flaky")!.fetched_at).toBe(failedAt);
    clock.advance(5 * 60_000);
    c.mcpCatalog.retryFailed();
    await waitFor(() => c.mcpCatalog.get("flaky")!.fetched_at > failedAt, 20_000);
    expect(c.mcpCatalog.get("flaky")).toMatchObject({ tools: [], error: expect.stringMatching(/boom/), failures: 2 });   // still failing: stored again
    // The second failure in a row waits ten minutes, not five.
    const second = c.mcpCatalog.get("flaky")!.fetched_at;
    clock.advance(5 * 60_000);
    c.mcpCatalog.retryFailed();
    expect(c.mcpCatalog.get("flaky")!.fetched_at).toBe(second);
    expect(retryWaitMs(1)).toBe(300_000);
    expect(retryWaitMs(2)).toBe(600_000);
    expect(retryWaitMs(9)).toBe(80 * 60_000);
  }, 60_000);

  it("follows the server's list_changed and tells the registry", async () => {
    const c = await core();
    c.registry.add("fx", fixtureDef("fx"));
    await waitFor(() => (c.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    let changed = 0; c.registry.on("changed", () => changed++);
    await c.mcp.call("fx", "add_tool", {}, { timeoutMs: 10_000, session: { id: "t", client: "t", route: "local", capabilities: {} } });
    await waitFor(() => c.mcpCatalog.get("fx")!.tools.some((t) => t.name === "extra"), 20_000);
    expect(changed).toBeGreaterThan(0);
  }, 40_000);

  it("the same list again is no change, and a burst of list_changed starts one fetch", async () => {
    const c = await core();
    c.registry.add("fx", fixtureDef("fx"));
    await waitFor(() => (c.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    let changed = 0; c.registry.on("changed", () => changed++);
    const entry = c.mcpCatalog.get("fx");
    await c.mcpCatalog.refresh("fx");
    expect(changed).toBe(0);
    expect(c.mcpCatalog.get("fx")).toBe(entry);

    let fetches = 0;
    const list = c.mcp.listTools.bind(c.mcp);
    c.mcp.listTools = (async (...a: Parameters<typeof list>) => { fetches++; return list(...a); }) as typeof c.mcp.listTools;
    for (let i = 0; i < 20; i++) c.mcp.emit("tools_changed", "fx");
    await c.mcpCatalog.refresh("fx");   // waits for the fetch above, then asks once more
    expect(fetches).toBe(2);
    const all = [c.mcpCatalog.refresh("fx"), ...Array.from({ length: 10 }, () => c.mcpCatalog.refresh("fx"))];
    await Promise.all(all);
    expect(fetches).toBe(4);   // the running one, and one for the ten that came during it
  }, 40_000);

  it("drops the entry of a removed connector", async () => {
    const c = await core();
    c.registry.add("fx", fixtureDef("fx"));
    await waitFor(() => (c.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    c.registry.remove("fx");
    await waitFor(() => c.mcpCatalog.get("fx") === undefined);
  }, 40_000);
});
