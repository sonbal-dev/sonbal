import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { mcpEffect, mcpToolName } from "../../src/mcp-ext/module.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import type { Toolset } from "../../src/mcp/toolset.js";
import { VERSION } from "../../src/version.js";
import { type Connected, connect, data, text } from "../helpers/mcp.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";
import { waitFor } from "../helpers/wait.js";

function coreTools(toolset: Toolset, core: Core): void {
  const links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
}

const open: Connected[] = [];
afterEach(async () => { for (const c of open.splice(0)) { await c.client.close(); await c.core.close(); } });

async function withFixture(extra = "list: [echo]\nexclude: [crash]\n"): Promise<Connected> {
  const c = await connect({ core: { user: { "fx.yaml": fixtureDef("fx", extra) } }, register: coreTools });
  open.push(c);
  await waitFor(() => (c.core.mcpCatalog.get("fx")?.tools.length ?? 0) > 0, 20_000);
  return c;
}

describe("external MCP tools: exposure, find, describe, use", () => {
  it("lists only the tools the definition lists; use reaches the rest", async () => {
    const c = await withFixture();
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("fx_echo"); expect(names).not.toContain("fx_add");
    const echo = (await c.client.listTools()).tools.find((t) => t.name === "fx_echo")!;
    expect(echo.inputSchema.properties).toHaveProperty("text");
    expect(echo.annotations?.readOnlyHint).toBe(true);
    expect(data(await c.call("fx_echo", { text: "hello" }))).toBe("hello");
    expect(data(await c.call("use", { tool: "fx_add", args: { a: 1, b: 2 } }))).toEqual({ sum: 3 });
  }, 40_000);

  it("checks arguments against the server's schema before calling it", async () => {
    const c = await withFixture();
    const r = await c.call("use", { tool: "fx_add", args: { a: "x", b: 2 } });
    expect(text(r)).toMatch(/bad_request/); expect(text(r)).toMatch(/a must be number/);
    expect(c.core.mcp.state("fx").status).not.toBe("starting");
    const r2 = await c.call("use", { tool: "fx_add", args: { a: 1 } });
    expect(text(r2)).toMatch(/b is required/);
  }, 40_000);

  it("a search in describe tells what a server's tool takes, and so does its list for one not in the tool list", async () => {
    const c = await withFixture(), seen = data(await c.call("describe", { connector: "fx", search: "add" })) as { tools: Array<Record<string, unknown>> };
    const add = seen.tools.find((t) => t.name === "fx_add")!; expect(add).not.toHaveProperty("input"); expect(add.takes).toBe("a (required, number), b (required, number)"); expect(add.input_schema).toContain('describe("fx", "fx_add")');
    const all = (data(await c.call("describe", { connector: "fx" })) as { tools: Array<Record<string, unknown>> }).tools;
    expect(all.find((t) => t.name === "fx_add")).toMatchObject({ takes: expect.stringContaining("a (required") }); expect(all.find((t) => t.name === "fx_echo")).not.toHaveProperty("takes");
    expect(text(await c.call("use", { tool: "fx_add", args: { a: 1 } }))).toContain('describe(\\"fx\\", \\"fx_add\\") shows what each of its inputs means');
  }, 40_000);

  it("a name the tool does not have is told before the server drops it", async () => {
    const c = await withFixture(), r = text(await c.call("use", { tool: "fx_echo", args: { text: "hi", loud: true } }));
    expect(r).toMatch(/bad_request/); expect(r).toMatch(/loud is not among its inputs; it takes text/);
    const near = await c.call("use", { tool: "fx_echo", args: { text_name: "hi" } }); expect(data(near)).toBe("hi"); expect(text(near)).toContain("taken as: text_name as text");
  }, 40_000);

  it("an excluded tool is not offered, and use says why", async () => {
    const c = await withFixture();
    const found = data(await c.call("find", { query: "crash" })) as Array<{ id: string }>;
    expect(found.map((f) => f.id)).not.toContain("fx_crash");
    expect(text(await c.call("use", { tool: "fx_crash", args: {} }))).toMatch(/excluded by fx's definition/);
  }, 40_000);

  it("find marks listed and unlisted tools and says how to run an unlisted one", async () => {
    const c = await withFixture();
    const found = data(await c.call("find", { query: "echo add numbers", kind: "tool" })) as Array<{ id: string; listed?: boolean; how?: string }>;
    expect(found.find((f) => f.id === "fx_echo")).toMatchObject({ listed: true });
    expect(found.find((f) => f.id === "fx_add")).toMatchObject({ listed: false, how: expect.stringMatching(/use\("fx_add"/) });
  }, 40_000);

  it("describe shows the server state and tools; with a tool, its schema", async () => {
    const c = await withFixture();
    const d = data(await c.call("describe", { connector: "fx" })) as { server: { status: string }; tools: Array<{ name: string; effect: string; listed: boolean }> };
    expect(d.tools.find((t) => t.name === "fx_echo")).toMatchObject({ effect: "read", listed: true });
    expect(d.tools.find((t) => t.name === "fx_add")).toMatchObject({ effect: "write", listed: false });
    const one = data(await c.call("describe", { connector: "fx", tool: "fx_add" })) as { tool: { input_schema: { properties: object }; effect: string } };
    expect(Object.keys(one.tool.input_schema.properties)).toEqual(["a", "b"]);
  }, 40_000);

  it("names: unsafe characters become _, long names are cut with a hash", () => {
    expect(mcpToolName("fx", "get.thing/now")).toBe("fx_get_thing_now");
    const long = mcpToolName("fx", "a".repeat(100));
    expect(long.length).toBe(64); expect(long).toMatch(/^fx_a+_[0-9a-f]{8}$/);
    expect(mcpToolName("fx", "a".repeat(100))).toBe(long);
    expect(mcpToolName("fx", "b".repeat(100))).not.toBe(long);
  });

  it("effects: readOnlyHint is a read, none a write, an effects rule wins", async () => {
    const { parseConnector } = await import("../../src/connectors/schema.js");
    const def = parseConnector(fixtureDef("fx", "effects:\n  - match: { tool: \"order_*\" }\n    effect: trade\n"), "fx").def!;
    expect(mcpEffect(def, { name: "echo", annotations: { readOnlyHint: true } })).toBe("read");
    expect(mcpEffect(def, { name: "add" })).toBe("write");
    expect(mcpEffect(def, { name: "order_buy", annotations: { readOnlyHint: true } })).toBe("trade");
  });

  it("the tool list changes when the server's list does", async () => {
    const c = await withFixture("list: [echo, extra]\n");
    const before = c.notifications.filter((n) => n === "notifications/tools/list_changed").length;
    await c.call("use", { tool: "fx_add_tool", args: {} });
    await waitFor(() => c.notifications.filter((n) => n === "notifications/tools/list_changed").length > before, 20_000);
    await waitFor(async () => (await c.client.listTools()).tools.some((t) => t.name === "fx_extra"), 20_000);
  }, 40_000);
});

describe("final review fixes (exposure)", () => {
  it("I4: list and exclude take wildcards like effects", async () => {
    const { toolMatches } = await import("../../src/mcp-ext/module.js");
    expect(toolMatches(["*_delete*", "echo"], "notes_delete_all")).toBe(true);
    expect(toolMatches(["*_delete*"], "search")).toBe(false);
    expect(toolMatches(["ad*"], "add")).toBe(true);
    expect(toolMatches(undefined, "add")).toBe(false);
  });
});
