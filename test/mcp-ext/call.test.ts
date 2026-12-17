import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import type { Toolset } from "../../src/mcp/toolset.js";
import { VERSION } from "../../src/version.js";
import { type Connected, connect, text } from "../helpers/mcp.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";
import { waitFor } from "../helpers/wait.js";

function coreTools(toolset: Toolset, core: Core): void {
  const links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
}
const open: Connected[] = [];
afterEach(async () => { for (const c of open.splice(0)) { await c.client.close(); await c.core.close(); } });

async function fixture(extra = "", secrets: Record<string, string> = {}): Promise<Connected> {
  const c = await connect({ core: { user: { "fx.yaml": fixtureDef("fx", extra) }, secrets }, register: coreTools });
  open.push(c);
  await waitFor(() => (c.core.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
  return c;
}
const env = (r: { content: unknown }) => JSON.parse(text(r as never)) as Record<string, unknown>;
const use = (c: Connected, tool: string, args: Record<string, unknown> = {}) => c.call("use", { tool: `fx_${tool}`, args });

describe("external MCP calls", () => {
  it("text, structured content and images come back as an envelope", async () => {
    const c = await fixture();
    expect(env(await use(c, "echo", { text: "hi" }))).toMatchObject({ ok: true, source: "mcp:fx", endpoint: "echo", data: "hi" });
    expect(env(await use(c, "add", { a: 2, b: 3 }))).toMatchObject({ ok: true, data: { sum: 5 }, text: "5" });
    const img = await use(c, "image");
    expect(img.content.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
  }, 40_000);

  it("an error result is upstream_error with the server's text", async () => {
    const c = await fixture();
    expect(env(await use(c, "fail"))).toMatchObject({ ok: false, cause: "upstream_error", error: "the fixture failed on purpose" });
  }, 40_000);

  it("a key the server echoes back is masked", async () => {
    const c = await fixture("env:\n  ECHO_ME: \"{{secret.token}}\"\ncredentials:\n  token: { label: Token }\n", { "fx.default.token": "echoed-secret-value-77" });
    const out = text(await use(c, "env", { name: "ECHO_ME" }));
    expect(out).not.toContain("echoed-secret-value-77");
    const records = JSON.stringify(await c.core.audit.query({}));
    expect(records).not.toContain("echoed-secret-value-77");
  }, 40_000);

  it("a trade tool waits for approval and runs once after it", async () => {
    const c = await fixture("effects:\n  - match: { tool: add_tool }\n    effect: trade\n");
    const first = env(await use(c, "add_tool"));
    expect(first).toMatchObject({ ok: false, cause: "needs_approval" });
    const id = (first.approval as { id: string }).id;
    await new Promise((r) => setTimeout(r, 300));
    expect(c.core.mcpCatalog.get("fx")!.tools.some((t) => t.name === "extra")).toBe(false);   // not run yet
    const decided = await c.core.approvals.decide(id, "approve", "admin");
    expect(decided.status).toBe("executed");
    expect(decided.result).toMatchObject({ ok: true, data: "added" });
    await waitFor(() => c.core.mcpCatalog.get("fx")!.tools.some((t) => t.name === "extra"), 20_000);
  }, 40_000);

  it("a rejected trade never reaches the server", async () => {
    const c = await fixture("effects:\n  - match: { tool: add_tool }\n    effect: trade\n");
    const id = ((env(await use(c, "add_tool"))).approval as { id: string }).id;
    await c.core.approvals.decide(id, "reject", "admin");
    await new Promise((r) => setTimeout(r, 500));
    expect(c.core.mcpCatalog.get("fx")!.tools.some((t) => t.name === "extra")).toBe(false);
  }, 40_000);

  it("past its time a read is unreachable, a write outcome_unknown", async () => {
    const c = await fixture("timeout_s: 1\neffects:\n  - match: { tool: sleep }\n    effect: write\n");
    expect(env(await use(c, "sleep", { ms: 5000 }))).toMatchObject({ ok: false, cause: "outcome_unknown", next_steps: [expect.stringMatching(/check the state/)] });
    const c2 = await connect({ core: { user: { "rx.yaml": fixtureDef("rx", "timeout_s: 1\n") } }, register: coreTools });
    open.push(c2);
    await waitFor(() => (c2.core.mcpCatalog.get("rx")?.tools.length ?? 0) > 0, 20_000);
    expect(env(await c2.call("use", { tool: "rx_sleep", args: { ms: 5000 } }))).toMatchObject({ ok: false, cause: "unreachable", retry_in_s: 10 });
  }, 40_000);

  it("a long text answer comes in parts", async () => {
    const c = await fixture();
    const long = "x".repeat(60_000);
    const first = env(await use(c, "echo", { text: long, max_chars: 20_000 }));
    expect((first.page as { next_offset?: number }).next_offset).toBeGreaterThan(0);
  }, 40_000);

  it("under policy.extensions confirm a call says it waits for confirmation", async () => {
    const c = await connect({ core: { user: { "fx.yaml": fixtureDef("fx") }, config: "policy:\n  extensions: confirm\n" }, register: coreTools });
    open.push(c);
    await waitFor(() => c.core.mcpCatalog.get("fx") !== undefined);
    expect(text(await c.call("use", { tool: "fx_echo", args: { text: "x" } }))).toMatch(/Unknown tool|confirmation/);
    c.core.mcpCatalog.confirm("fx");
    await waitFor(() => (c.core.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
    expect(env(await c.call("use", { tool: "fx_echo", args: { text: "x" } }))).toMatchObject({ ok: true, data: "x" });
  }, 40_000);
});
