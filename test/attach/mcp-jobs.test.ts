import { afterEach, describe, expect, it } from "vitest";
import { createMcpJobHandlers, hubCatalog, MCP_CALL } from "../../src/attach/mcp-jobs.js";
import { pcCapabilities } from "../../src/attach/attach.js";
import type { Core } from "../../src/core/index.js";
import { testCore } from "../helpers/test-core.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";
import { waitFor } from "../helpers/wait.js";

const open: Core[] = [];
afterEach(async () => { for (const c of open.splice(0)) await c.close(); });

async function pc(extra = "list: [echo]\n", more: Record<string, string> = {}, secrets: Record<string, string> = {}): Promise<Core> {
  const core = await testCore({ user: { "fx.yaml": fixtureDef("fx", extra), ...more }, secrets });
  open.push(core);
  await waitFor(() => (core.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
  return core;
}

describe("PC side of external MCP servers through the hub", () => {
  it("the catalog has servers and tools but no command, args, env or keys", async () => {
    const core = await pc("list: [echo]\nenv:\n  A_TOKEN: \"{{secret.token}}\"\ncredentials:\n  token: { label: Token }\n", {}, { "fx.default.token": "catalog-secret-value-12" });
    const { catalog, dropped } = hubCatalog(core);
    expect(dropped).toEqual([]);
    const text = JSON.stringify(catalog);
    for (const banned of ["catalog-secret-value-12", "mcp-server.mjs", "A_TOKEN", "\"command\":", "\"args\":", "\"env\":"]) expect(text).not.toContain(banned);
    const fx = catalog.servers[0]!;
    expect(fx).toMatchObject({ id: "fx", remote: true });
    expect(fx.tools.find((t) => t.tool === "echo")).toMatchObject({ name: "fx_echo", effect: "read", listed: true });
    expect(fx.tools.find((t) => t.tool === "add")).toMatchObject({ effect: "write", listed: false });
    expect(pcCapabilities({ ...core, extension: { paired: () => false } }, () => undefined)).toContain(MCP_CALL);
  }, 40_000);

  it("over the limit descriptions are cut, then whole servers are left out", () => {
    const tool = (n: string) => ({ name: n, description: "d".repeat(5000), inputSchema: { type: "object" } });
    const defs = ["big", "small"].map((id) => ({ def: { id, kind: "mcp", title: id, list: [] } }));
    const fake = {
      registry: { list: () => defs },
      mcp: { state: () => ({ status: "running", since: 0 }) },
      mcpCatalog: { get: (id: string) => ({ tools: id === "big" ? [tool("a"), tool("b"), tool("c")] : [tool("a")] }) },
    } as never;
    const full = Buffer.byteLength(JSON.stringify(hubCatalog(fake).catalog));
    const cut = hubCatalog(fake, full / 2);
    expect(cut.dropped).toEqual([]);
    expect(cut.catalog.servers.flatMap((s) => s.tools).every((t) => t.description.length === 200)).toBe(true);
    const one = hubCatalog(fake, 900);
    expect(one.dropped).toEqual(["big"]);
    expect(one.catalog.servers.map((s) => s.id)).toEqual(["small"]);
  });

  it("mcp.call runs a tool and answers its envelope with the PC's audit id", async () => {
    const core = await pc();
    const env = await createMcpJobHandlers(core)[MCP_CALL]({ connector: "fx", tool: "echo", args: { text: "from hub" }, session: { client: "claude.ai" } }) as Record<string, unknown>;
    expect(env).toMatchObject({ ok: true, data: "from hub" });
    expect(typeof env.pc_audit_id).toBe("string");
    expect((await core.audit.query({})).some((r) => r.connector === "fx" && r.note?.includes("run for the hub"))).toBe(true);
  }, 40_000);

  it("remote: false is refused; a trade needs the hub's approval and runs once with it", async () => {
    const core = await pc("effects:\n  - match: { tool: add_tool }\n    effect: trade\n", { "off.yaml": fixtureDef("off", "remote: false\n") });
    const h = createMcpJobHandlers(core)[MCP_CALL];
    await expect(h({ connector: "off", tool: "echo", args: { text: "x" } })).rejects.toMatchObject({ cause: "blocked_by_policy", message: expect.stringMatching(/turned off for use through the hub/) });
    expect(hubCatalog(core).catalog.servers.find((s) => s.id === "off")).toMatchObject({ remote: false });
    // I3: this PC's own Claude, relayed through the hub, still uses its remote: false servers.
    await core.mcpCatalog.refresh("off");
    await waitFor(() => (core.mcpCatalog.get("off")?.tools.length ?? 0) > 0, 20_000);
    expect(await h({ connector: "off", tool: "echo", args: { text: "own" }, own_session: true })).toMatchObject({ ok: true, data: "own" });
    await expect(h({ connector: "fx", tool: "add_tool", args: {} })).rejects.toMatchObject({ cause: "blocked_by_policy", message: expect.stringMatching(/needs the hub's approval/) });
    expect(core.mcpCatalog.get("fx")!.tools.some((t) => t.name === "extra")).toBe(false);
    const env = await h({ connector: "fx", tool: "add_tool", args: {}, approval_id: "ap_hub_1" }) as Record<string, unknown>;
    expect(env).toMatchObject({ ok: true });
    expect(core.approvals.pending()).toHaveLength(0);                 // not asked again on the PC
    await waitFor(() => core.mcpCatalog.get("fx")!.tools.some((t) => t.name === "extra"), 20_000);
    expect((await core.audit.query({})).some((r) => r.note?.includes("ap_hub_1"))).toBe(true);
  }, 40_000);
});

describe("final review fixes (PC side)", () => {
  it("C1: a key the server echoes back is masked before the answer goes to the hub", async () => {
    const core = await pc("list: [echo]\nenv:\n  ECHO_ME: \"{{secret.token}}\"\ncredentials:\n  token: { label: Token }\n", {}, { "fx.default.token": "hub-bound-secret-value-58" });
    const env = await createMcpJobHandlers(core)[MCP_CALL]({ connector: "fx", tool: "env", args: { name: "ECHO_ME" } });
    expect(JSON.stringify(env)).not.toContain("hub-bound-secret-value-58");
  }, 40_000);
});
