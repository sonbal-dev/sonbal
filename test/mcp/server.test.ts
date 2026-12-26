import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import type { Core } from "../../src/core/index.js";
import type { CallerRequest } from "../../src/core/types.js";
import { VERSION } from "../../src/version.js";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { Session } from "../../src/mcp/session.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Toolset, withView } from "../../src/mcp/toolset.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

/** The real core tools with a fake admin and daemon. */
function fakeCoreTools(toolset: Toolset, core: Core): void {
  const links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
}

// 200 rows: fmt auto turns 50 short rows into a table that fits in 2,000 characters, so the brief's 50 would not page.
const many = (n: number) => () => ({ status: 200, json: Array.from({ length: n }, (_, i) => ({ i, k: "fakeEchoToken123456" })) });
const KEY = { "echo.default.token": "fakeEchoToken123456" };

describe("mcp server (brief)", () => {
  it("initialize carries instructions within 4096 chars", async () => {
    const { client } = await connect(); expect(client.getServerVersion()!.name).toBe(BRAND.serverName); expect(client.getServerVersion()!.icons![0]!.src).toMatch(/^data:image\/png;base64,iVBOR/);
    expect(client.getInstructions()!.length).toBeLessThanOrEqual(4096);
  });

  it("lists core tools with read-only hints", async () => {
    const { client } = await connect({ register: fakeCoreTools });
    const tools = (await client.listTools()).tools; const ro = (n: string) => tools.find((t) => t.name === n)!.annotations?.readOnlyHint;
    for (const n of ["find", "describe", "get", "status", "secret_request", "audit_query", "help"]) expect(ro(n)).toBe(true);
    for (const n of ["send", "use", "connector_add", "connector_remove", "secret_set"]) expect(ro(n)).toBeFalsy();
  });

  it("view tools get paging options in their schema", async () => {
    const { client } = await connect({ register: fakeCoreTools }); const get = (await client.listTools()).tools.find((t) => t.name === "get")!;
    expect(Object.keys(get.inputSchema.properties!)).toEqual(expect.arrayContaining(["offset", "fields", "where", "fmt", "max_chars"]));
  });

  it("tools that take max_chars declare Claude Code's result size, so an answer over 50,000 characters is not written to a file", async () => {
    const { client } = await connect({ register: fakeCoreTools });
    const tools = (await client.listTools()).tools;
    for (const name of ["get"]) {
      expect(tools.find((t) => t.name === name)!._meta, name).toEqual({ "anthropic/maxResultSizeChars": 150_000 });
    }
    expect(tools.find((t) => t.name === "find")!._meta).toEqual({ "anthropic/alwaysLoad": true });   // takes no max_chars
  });

  it("find loads upfront in Claude Code, and its description names every connector in use by category within 4,096 characters", async () => {
    const { client, core } = await connect({ register: fakeCoreTools, core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    const find = (await client.listTools()).tools.find((t) => t.name === "find")!;
    expect(find._meta?.["anthropic/alwaysLoad"]).toBe(true);
    expect(find.description).toContain("Connectors by category");
    for (const { def } of core.registry.list()) if (def.kind !== "bundle") expect(find.description, def.id).toMatch(new RegExp(`\\b${def.id}\\b`));
    const bare = await connect({ register: fakeCoreTools, core: { user: { "echo.yaml": ECHO } } });
    expect((await bare.client.listTools()).tools.find((t) => t.name === "find")!.description).not.toMatch(/\becho\b/);   // no key: not in use
    expect(find.description!.length).toBeLessThanOrEqual(4096);
  });

  it("exposes connector tools by usability", async () => {
    const names = async (s: { client: Client }) => (await s.client.listTools()).tools.map((t) => t.name);
    const auto = await connect({ core: { user: { "echo.yaml": ECHO } } }); expect(await names(auto)).not.toContain("echo_ping");
    await auto.core.vault.set("echo", "default", "token", "fakeEchoToken123456", { source: "cli", secret: true }); expect(await names(auto)).toContain("echo_ping");
    expect(await names(await connect({ core: { user: { "echo.yaml": ECHO }, config: "tools:\n  exposure: all\n" } }))).toContain("echo_ping");
    expect(await names(await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY, config: "tools:\n  exposure: core\n" } }))).not.toContain("echo_ping");
  });

  it("lists a connector tool's shared options by name and type only (the instructions explain them once)", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, config: "tools:\n  exposure: all\n" } });
    const t = (await s.client.listTools()).tools.find((x) => x.name === "echo_ping")!;
    const props = t.inputSchema.properties as Record<string, { type?: unknown; description?: string; enum?: unknown[] }>;
    for (const k of ["account", "offset", "fields", "where", "fmt", "max_chars", "save"]) {
      expect(props[k], k).toBeDefined(); expect(props[k]!.type, k).toBeDefined(); expect(props[k]!.description, k).toBeUndefined();
    }
    expect(props.fmt!.enum).toEqual(["auto", "json", "table"]);
  });

  it("sends tools/list_changed once when the visible set changes", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO } } }); await s.client.listTools();
    await s.core.vault.set("echo", "default", "token", "fakeEchoToken123456", { source: "cli", secret: true }); s.toolset.emit("changed"); s.toolset.emit("changed");
    await waitFor(() => s.notifications.includes("notifications/tools/list_changed")); await new Promise((r) => setTimeout(r, 50));
    expect(s.notifications.filter((n) => n === "notifications/tools/list_changed")).toHaveLength(1);
  });

  it("renders envelopes with view options and redaction", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY, respond: many(200) }, register: fakeCoreTools });
    const out = text(await s.call("get", { connector: "echo", path: "/v1/items", max_chars: 2000 }));
    expect(JSON.parse(out).page.next_offset).toBeGreaterThan(0); expect(out).not.toContain("fakeEchoToken123456");
  });

  it("connector tools accept account and paging options", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: { ...KEY, "echo.work.token": "fakeWorkToken123456" }, respond: many(200) } });
    const out = JSON.parse(text(await s.call("echo_ping", { account: "work", offset: 0, max_chars: 2000 })));
    expect(out.page.next_offset).toBeGreaterThan(0); expect(out.account).toBe("work");
    expect(s.core.requests.at(-1)!.headers.authorization).toBe("Bearer fakeWorkToken123456");
  });

  it("a resent write tool is not executed", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    expect(await s.toolset.run("echo_post", {}, { session: s.session, requestId: 7, resent: true })).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(s.core.requests).toHaveLength(0);
  });

  it("unknown tool and bad input come back as bad_request", async () => {
    const s = await connect({ register: fakeCoreTools }); const unknown = JSON.parse(text(await s.call("nope", {})));
    expect(unknown).toMatchObject({ ok: false, cause: "bad_request" }); expect(unknown.error).toMatch(/find/);
    expect(JSON.parse(text(await s.call("get", {})))).toMatchObject({ ok: false, cause: "bad_request" });   // connector and path missing
  });

  it("records the client name and elicitation capability", async () => {
    const s = await connect({ client: { name: "probe", capabilities: { elicitation: {} } } });
    expect(s.session.info.client).toBe("probe"); expect(s.session.info.capabilities.elicitation).toBe(true);
  });
});

describe("mcp server (more)", () => {
  it("connector tools carry the connector title, account, view options and read-only hint", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    const tools = (await s.client.listTools()).tools;
    const ping = tools.find((t) => t.name === "echo_ping")!, post = tools.find((t) => t.name === "echo_post")!;
    expect(ping.description).toMatch(/^Echo: /); expect(ping.annotations?.readOnlyHint).toBe(true); expect(post.annotations?.readOnlyHint).toBeFalsy();
    expect(Object.keys(ping.inputSchema.properties!)).toEqual(expect.arrayContaining(["account", "offset", "fields", "where", "fmt", "max_chars"]));
  });

  it("tools hidden by exposure can still be called and run", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY, config: "tools:\n  exposure: core\n" } });
    expect(JSON.parse(text(await s.call("echo_ping")))).toMatchObject({ ok: true, connector: "echo" });
    expect(await s.toolset.run("echo_ping", {}, { session: s.session, requestId: 1, resent: false })).toMatchObject({ ok: true });
  });

  it("sends list_changed when a visible tool's schema changes under the same name", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    const before = (await s.client.listTools()).tools.find((t) => t.name === "echo_ping")!;
    expect(Object.keys(before.inputSchema.properties ?? {})).not.toContain("all");
    // The same tools, now with paging: echo_ping gains all and max_pages.
    const r = s.core.registry.add("echo", ECHO.replace("cache: { ttl: 60 }", "cache: { ttl: 60 }\npaginate: { type: page, param: page, items: items }"));
    expect(r.ok).toBe(true);
    s.toolset.emit("changed");
    await waitFor(() => s.notifications.includes("notifications/tools/list_changed"));
    const after = (await s.client.listTools()).tools.find((t) => t.name === "echo_ping")!;
    expect(Object.keys(after.inputSchema.properties!)).toEqual(expect.arrayContaining(["all", "max_pages"]));
  });

  it("no list_changed when the visible set stays the same", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO } } }); await s.client.listTools();
    s.toolset.emit("changed"); await new Promise((r) => setTimeout(r, 50));
    expect(s.notifications).not.toContain("notifications/tools/list_changed");
  });

  it("non-pipeline tools are audited with allowed arguments only; secret_set values never", async () => {
    const s = await connect({
      register: (ts) => {
        ts.register({ name: "secret_set", description: "x", readOnly: false, auditArgs: ["connector", "field", "value"],
          input: { connector: { type: "string" }, field: { type: "string" }, value: { type: "string" } }, handler: async () => ({ ok: true }) });
        ts.register({ name: "find", description: "x", readOnly: true, auditArgs: ["query"], input: { query: { type: "string" }, secretish: { type: "string" } },
          handler: async () => ({ ok: true, data: [] }) });
      },
    });
    const set = JSON.parse(text(await s.call("secret_set", { connector: "echo", field: "token", value: "fakeEchoToken123456" })));
    const found = JSON.parse(text(await s.call("find", { query: "fred", secretish: "fakeHiddenArgument99" })));
    const recs = await s.core.audit.query({});
    expect(recs).toHaveLength(2);
    const admin = recs.find((r) => r.tool === "secret_set")!, read = recs.find((r) => r.tool === "find")!;
    expect(admin).toMatchObject({ effect: "admin", connector: "echo", result: { ok: true } }); expect(admin.id).toBe(set.audit_id);
    expect(read).toMatchObject({ effect: "read", result: { ok: true } }); expect(read.id).toBe(found.audit_id);
    const all = JSON.stringify(recs); expect(all).not.toContain("fakeEchoToken123456"); expect(all).not.toContain("fakeHiddenArgument99"); expect(all).toContain("fred");
  });

  it("pipeline calls are audited once, by the pipeline", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY }, register: fakeCoreTools });
    await s.call("get", { connector: "echo", path: "/v1/items" }); await s.call("echo_ping");
    expect((await s.core.audit.query({})).map((r) => r.tool).sort()).toEqual(["echo_ping", "get"]);
  });

  it("an incompatible session gets its message on every call", async () => {
    const s = await connect({ register: fakeCoreTools }); s.session.incompatible = "This client extension is too old; reinstall it.";
    const out = JSON.parse(text(await s.call("find", {}))); expect(out).toMatchObject({ ok: false, cause: "bad_request" }); expect(out.error).toMatch(/reinstall/);
  });

  it("a throwing handler becomes plugin_error, and results never set isError", async () => {
    const s = await connect({ register: (ts) => ts.register({ name: "boom", description: "x", input: {}, readOnly: true, handler: async () => { throw new Error("kaput"); } }) });
    const r = await s.call("boom"); expect(r.isError).toBeFalsy(); expect(JSON.parse(text(r))).toMatchObject({ ok: false, cause: "plugin_error" });
    const bad = await s.call("boom", { extra: 1 }); expect(bad.isError).toBeFalsy(); expect(JSON.parse(text(bad)).error).toMatch(/unknown argument "extra"/);
  });

  it("view options never reach the handler", async () => {
    let seen: Record<string, unknown> | undefined;
    const s = await connect({ register: (ts) => ts.register({ name: "rows", description: "x", input: { q: { type: "string" } }, readOnly: true, view: true,
      handler: async (args) => { seen = args; return { ok: true, data: Array.from({ length: 10 }, (_, i) => ({ i, name: `n${i}` })) }; } }) });
    const out = JSON.parse(text(await s.call("rows", { q: "x", offset: 8, fields: ["i"] })));
    expect(seen).toEqual({ q: "x" }); expect(out.data).toEqual([{ i: 8 }, { i: 9 }]);
  });

  it("ctx.use runs tools through the toolset", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    const ctx = s.core.pipeline.context("echo", undefined, { tool: "x", session: s.session.info, mode: "get" });
    expect(await ctx.use("echo_ping", {})).toMatchObject({ ok: true, connector: "echo" });
  });

  it("instructions and help topics cover the basics", () => {
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
    expect(INSTRUCTIONS).toMatch(/laws \([^)]*take-home pay[^)]*pensions/);
    for (const w of ["find", "describe", "get", "next_offset", "alternatives", "next_steps", "secret_request", "secret_set", "send", "help"]) expect(INSTRUCTIONS).toContain(w);
    expect(Object.keys(HELP_TOPICS).sort()).toEqual(["accounts", "approvals", "browser", "browser-commands", "calls", "connector-format", "failures", "filter", "hub", "install", "mcp", "overview", "realtime", "rooms", "secrets", "web", "web-browsers", "writes"]);
    expect(HELP_TOPICS["connector-format"]).toContain(`${BRAND.formatKey}: 1`);
    for (const k of ["sign", "token", "paginate"]) expect(HELP_TOPICS["connector-format"]).toContain(k);
    for (const c of ["not_configured", "vault_locked", "secret_scope", "rate_limited", "upstream_error", "unreachable", "blocked_by_policy",
      "needs_approval", "bad_request", "plugin_error", "outcome_unknown"]) expect(HELP_TOPICS.failures).toContain(c);
    expect(HELP_TOPICS.secrets).toContain(`${BRAND.cli} secret set`);
  });
});

/** A use-like tool: runs another tool and hands its view options to the renderer. */
function fakeUse(ts: Toolset): void {
  ts.register({
    name: "use", description: "x", readOnly: false, auditArgs: ["tool", "args"],
    input: { tool: { type: "string", required: true }, args: { type: "object" } },
    handler: async (a, t) => {
      const r = await ts.runWithView(String(a.tool), (a.args ?? {}) as Record<string, unknown>, t);
      return withView(r.env, r.view);
    },
  });
}

/** A send-like view tool straight to the pipeline. */
function fakeSend(ts: Toolset, core: Core): void {
  ts.register({
    name: "send", description: "x", readOnly: false, view: true,
    input: { connector: { type: "string", required: true }, path: { type: "string", required: true }, method: { type: "string", required: true } },
    handler: async (a, t) => core.pipeline.call(a as unknown as CallerRequest, { tool: "send", session: t.session.info, mode: "send" }),
  });
}

describe("mcp server (fix round 1)", () => {
  it("every array in every listed schema has items", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY }, register: fakeCoreTools });
    const tools = (await s.client.listTools()).tools;
    let arrays = 0;
    for (const t of tools) {
      for (const [k, p] of Object.entries(t.inputSchema.properties ?? {}) as Array<[string, { type?: unknown; items?: unknown }]>) {
        if ([p.type].flat().includes("array")) { arrays++; expect(p.items, `${t.name}.${k}`).toBeDefined(); }
      }
    }
    expect(arrays).toBeGreaterThanOrEqual(3);
    const fields = (n: string) => (tools.find((t) => t.name === n)!.inputSchema.properties as Record<string, { items?: unknown }>).fields!.items;
    expect(fields("get")).toEqual({ type: "string" }); expect(fields("echo_ping")).toEqual({ type: "string" });
  });

  it("write connector tools take no offset", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    const post = (await s.client.listTools()).tools.find((t) => t.name === "echo_post")!;
    expect(Object.keys(post.inputSchema.properties!)).not.toContain("offset"); expect(Object.keys(post.inputSchema.properties!)).toContain("max_chars");
    expect(JSON.parse(text(await s.call("echo_post", { offset: 5 })))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(s.core.requests).toHaveLength(0);
  });

  it("a long write answer points to call_result and its audit record, never to sending it again with offset", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY, respond: many(200) }, register: fakeSend });
    const results = [await s.call("send", { connector: "echo", path: "/v1/post", method: "POST", max_chars: 2000 }), await s.call("echo_post", { max_chars: 2000 })];
    for (const r of results) {
      const out = JSON.parse(text(r));
      expect(out.effect).toBe("write"); expect(out.page.returned).toBeLessThan(out.page.total);
      expect(out.page.hint).toMatch(new RegExp(`call_result \{"call_id": "call_[0-9a-f]{12}", "offset": ${out.page.next_offset}\}`));
      expect(out.page.hint).toContain(out.audit_id); expect(out.page.hint).toMatch(/audit_query/); expect(text(r)).not.toMatch(/offset=/);
    }
    expect(s.core.requests).toHaveLength(2);
  });

  it("use renders with the inner tool's view options", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY, respond: many(200) }, register: fakeUse });
    const out = JSON.parse(text(await s.call("use", { tool: "echo_ping", args: { offset: 10, max_chars: 2000 } })));
    expect(out.page.offset).toBe(10); expect(out.page.next_offset).toBeGreaterThan(10);
  });

  it("a nested secret_set value is never audited, even when use's own arguments are invalid", async () => {
    const s = await connect({ register: fakeUse });
    const out = JSON.parse(text(await s.call("use", { tool: "secret_set", args: { connector: "echo", field: "token", value: "fakeEchoToken123456" }, bogus: 1 })));
    expect(out).toMatchObject({ ok: false, cause: "bad_request" });
    const recs = await s.core.audit.query({}); expect(recs).toHaveLength(1); expect(recs[0]!.tool).toBe("use");
    const all = JSON.stringify(recs); expect(all).not.toContain("fakeEchoToken123456"); expect(all).toContain("secret_set"); expect(all).toContain("token");
  });

  it("tools/call takes resent from the session and forgets the id afterwards", async () => {
    const s = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: KEY } });
    const asked: unknown[] = [], dropped: unknown[] = [];
    s.session.resent = { has: (id: unknown) => { asked.push(id); return true; }, delete: (id: unknown) => { dropped.push(id); return true; } } as unknown as Set<string | number>;
    expect(JSON.parse(text(await s.call("echo_post")))).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(s.core.requests).toHaveLength(0); expect(asked).toHaveLength(1); expect(dropped).toEqual(asked);
  });

  it("a conversation that ends gives up its turn on a phone", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO } }), ended: string[] = [];
    core.mcpTurns.end = (key) => { ended.push(key); };
    const server = createMcpServer(core, new Toolset(core), new Session({ id: "conv-1", client: "", route: "remote", capabilities: {} }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await clientSide.close();
    expect(ended).toEqual(["conv-1"]);
  });

  it("a session closed before initialize stops listening, even with onclose replaced", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO } }); const ts = new Toolset(core);
    for (const replace of [false, true]) {
      const server = createMcpServer(core, ts, new Session({ id: "x", client: "", route: "local", capabilities: {} }));
      if (replace) server.onclose = () => {};
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide); expect(ts.listenerCount("changed")).toBe(1);
      await clientSide.close(); ts.emit("changed"); expect(ts.listenerCount("changed")).toBe(0);
    }
  });
});
