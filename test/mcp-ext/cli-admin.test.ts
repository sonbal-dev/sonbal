import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { cliCommands } from "../../src/daemon/cli-commands.js";
import { Session } from "../../src/mcp/session.js";
import { inboxPage } from "../../src/admin/ui/inbox.js";
import { frameOf, nothing } from "../helpers/frame.js";
import { mcpSummary } from "../../src/mcp-ext/summary.js";
import { testCore } from "../helpers/test-core.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";
import { waitFor } from "../helpers/wait.js";

const links = { secretUrl: () => "", open: async () => true, adminUrl: () => "", approvalUrl: () => "" };
const open: Core[] = [];
afterEach(async () => { for (const c of open.splice(0)) await c.close(); });
const run = (core: Core) => {
  const cli = cliCommands(core, links as never);
  return (command: string, args: Record<string, unknown> = {}) =>
    cli({ sonbal: "cli", id: "1", command, args } as never, new Session({ id: "cli", client: "sonbal", route: "cli", capabilities: {} }));
};

describe("mcp CLI commands and the admin page", () => {
  it("mcp list shows each server's state, tools and listed count; logs come masked", async () => {
    const core = await testCore({ user: { "fx.yaml": fixtureDef("fx", "list: [echo]\nenv:\n  LOG_ME: \"{{secret.token}}\"\ncredentials:\n  token: { label: Token }\n") }, secrets: { "fx.default.token": "stderr-secret-value-31" } });
    open.push(core);
    await waitFor(() => (core.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    const list = await run(core)("mcp-list");
    expect(list.ok).toBe(true);
    const row = (list.result as { servers: Array<{ id: string; tools: number; listed: number; state: string }> }).servers[0]!;
    expect(row).toMatchObject({ id: "fx", listed: 1 });
    expect(row.tools).toBeGreaterThan(5);
    const logs = await run(core)("mcp-logs", { id: "fx" });
    expect(JSON.stringify(logs)).not.toContain("stderr-secret-value-31");
    expect((await run(core)("mcp-logs", { id: "nope" })).ok).toBe(false);
    const restarted = await run(core)("mcp-restart", { id: "fx" });
    expect(restarted.ok).toBe(true);
  }, 40_000);

  it("the To do page has a confirm button for an MCP server while it waits", async () => {
    const core = await testCore({ user: { "fx.yaml": fixtureDef("fx") }, config: "policy:\n  extensions: confirm\n" });
    open.push(core);
    await waitFor(() => core.mcpCatalog.get("fx") !== undefined);
    const s = mcpSummary(core)[0]!;
    expect(s.waits_confirmation).toBe(true);
    const page = inboxPage(frameOf("en"), { ...nothing, rows: [{ id: "fx", title: "Fixture", usable: true, hasKeys: false, needsKeys: false, mcp: { state: s.state, tools: s.tools, waits: true } }] });
    expect(page).toContain('data-mcp="fx"');
    expect(page).toContain("/api/mcp/confirm");
    core.mcpCatalog.confirm("fx");
    await waitFor(() => (core.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    expect(mcpSummary(core)[0]!.waits_confirmation).toBeUndefined();
  }, 40_000);
});
