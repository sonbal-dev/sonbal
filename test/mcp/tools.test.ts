import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { CORE_TOOL_NAMES, type Toolset } from "../../src/mcp/toolset.js";
import { VERSION } from "../../src/version.js";
import { connect, data, text, type ConnectOptions, type Connected } from "../helpers/mcp.js";
import { ECHO, ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { waitFor } from "../helpers/wait.js";

const KEY = { "echo.default.token": "fakeEchoToken123456" };
const TOKEN = "fakeEchoToken123456";

let links: AdminLinks & { open: ReturnType<typeof vi.fn> };
let s: Connected;
let call: Connected["call"];

async function tc(core: NonNullable<ConnectOptions["core"]> = {}, route: ConnectOptions["route"] = "local"): Promise<Connected> {
  let me: Connected | undefined;
  const c = await connect({
    core: { builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, ...core },
    route,
    register: (ts, c) => registerCoreTools(ts, c, links, { pid: 4242, version: VERSION, started: 0, sessions: () => [me!.session] }),
  });
  me = c;
  return c;
}

const many = (n: number) => () => ({ status: 200, json: Array.from({ length: n }, (_, i) => ({ i, k: TOKEN })) });
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));

beforeEach(async () => {
  links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  s = await tc();
  call = s.call;
});

describe("core tools (brief)", () => {
  it("an unknown tool of a known connector gets that connector's tools", async () => {
    expect(JSON.parse(text(await call("fred_observations", {}))).error).toMatch(/^Unknown tool "fred_observations"\. That connector's tools: .*fred_series/);
    expect(JSON.parse(text(await call("nosuch_tool", {}))).error).toContain('Use find("<keywords>")');
  });

  it("a connector tool takes the provider's own name for an argument, not both names at once", async () => {
    expect(JSON.parse(text(await call("fred_series", { series_id: "DGS10", observation_start: "2026-12-01" })))).toMatchObject({ ok: false, cause: "not_configured" });
    const both = JSON.parse(text(await call("fred_series", { series_id: "DGS10", observation_start: "2026-12-01", start: "2026-11-01" })));
    expect(both).toMatchObject({ ok: false, cause: "bad_request" });
    expect(both.error).toContain('unknown argument "observation_start"');
  });

  it("a choice in other letter case is taken by a tool that reads, never by an order", async () => {
    const read = parse(await call("upbit_candles", { market: "KRW-BTC", interval: "DAYS" }));
    expect(read.error ?? "").not.toContain("must be one of");
    const order = parse(await call("kis_order", { symbol: "005930", side: "BUY", quantity: 1, price: 1000 }));
    expect(order).toMatchObject({ ok: false, cause: "bad_request" });
    expect(order.error).toMatch(/side/);
  });

  it("find ranks the matching connector first", async () => {
    expect(data(await call("find", { query: "fred series" }))[0].id).toBe("fred");
  });

  it("describe shows registration without values", async () => {
    expect(data(await call("describe", { connector: "echo" })).credentials[0].registered_profiles).toEqual([]);
    await call("secret_set", { connector: "echo", field: "token", value: TOKEN });
    const d = await call("describe", { connector: "echo" });
    expect(text(d)).not.toContain("fakeEchoToken");
    expect(data(d).credentials[0].registered_profiles).toEqual(["default"]);
  });

  it("describe names listed tools briefly, gives one in full with tool, and unlisted ones in full", async () => {
    const d = data(await call("describe", { connector: "worldbank" }));   // keyless: in the tool list under exposure auto
    expect(d.tools[0]).toMatchObject({ name: "worldbank_indicator", effect: "read" });
    expect(d.tools[0].summary.length).toBeGreaterThan(0);
    expect(d.tools[0].args).toContain("indicator");
    expect(d.tools[0].input).toBeUndefined();
    expect(d.tools_note).toContain('describe("worldbank", tool: "<name>")');
    const one = data(await call("describe", { connector: "worldbank", tool: "worldbank_indicator" }));
    expect(one.tools).toHaveLength(1);
    expect(one.tools[0].input.indicator).toBeDefined();
    expect(one.tools[0].description.length).toBeGreaterThan(one.tools[0].description.split(".")[0].length);
    expect(one.tools_note).toBeUndefined();
    expect(parse(await call("describe", { connector: "worldbank", tool: "nope" }))).toMatchObject({ ok: false, cause: "bad_request" });
    const fred = data(await call("describe", { connector: "fred" }));   // no key: not in the list, so in full
    expect(fred.tools[0].input).toBeDefined();
    expect(fred.tools_note).toBeUndefined();
  });

  it("secret_set never echoes and triggers list_changed", async () => {
    await s.client.listTools();
    const r = await call("secret_set", { connector: "echo", field: "token", value: TOKEN });
    expect(text(r)).not.toContain(TOKEN);
    expect(data(r).stored).toBe("echo.default.token");
    await waitFor(() => s.notifications.includes("notifications/tools/list_changed"));
    expect(JSON.stringify(await s.core.audit.query({}))).not.toContain(TOKEN);
  });

  it("secret_set trims spaces and line breaks at either end, as the admin page does; nothing left is an empty value", async () => {
    expect(data(await call("secret_set", { connector: "echo", field: "token", value: `  ${TOKEN}\r\n` })).stored).toBe("echo.default.token");
    expect(s.core.vault.resolveField("echo", "default", "token")?.value).toBe(TOKEN);
    expect(parse(await call("secret_set", { connector: "echo", field: "token", value: " \n\t " }))).toMatchObject({ ok: false, cause: "bad_request", error: "The value is empty." });
    expect(s.core.vault.resolveField("echo", "default", "token")?.value).toBe(TOKEN);
  });

  it("secret_set can be switched off", async () => {
    const o = await tc({ config: "policy:\n  secret_set_tool: off\n" });
    expect(parse(await o.call("secret_set", { connector: "echo", field: "token", value: TOKEN }))).toMatchObject({ ok: false, cause: "blocked_by_policy" });
  });

  it("get refuses writes, send performs them", async () => {
    const o = await tc({ secrets: KEY });
    const g = parse(await o.call("get", { connector: "echo", path: "/x", method: "POST" }));
    expect(g).toMatchObject({ ok: false, cause: "bad_request" });
    expect(g.error).toMatch(/use send/);
    expect(parse(await o.call("send", { connector: "echo", path: "/x", method: "POST", body: { a: 1 } }))).toMatchObject({ ok: true, effect: "write" });
  });

  it("use runs a tool hidden by exposure core", async () => {
    const o = await tc({ secrets: KEY, config: "tools:\n  exposure: core\n" });
    expect((await o.client.listTools()).tools.map((t) => t.name)).not.toContain("echo_ping");
    expect(parse(await o.call("use", { tool: "echo_ping", args: {} }))).toMatchObject({ ok: true });
  });

  it("status without connector reports daemon, vault and sessions", async () => {
    const d = data(await call("status"));
    expect(d.daemon.pid).toBe(4242);
    expect(d.vault.state).toBe("unlocked");
    expect(d.daemon.sessions[0].client).toBe("test");
  });

  it("state_repairs lists the vault restore", async () => {
    expect(data(await call("status")).state_repairs).toEqual([]);
    const home = tmpHome();
    const seed = await tc({ home, secrets: KEY });
    await seed.core.vault.set("echo", "other", "token", "fakeOtherToken12345", { source: "cli", secret: true });   // vault.json.bak holds the first version
    await seed.core.close();
    writeFileSync(join(home.vault, "vault.json"), Buffer.alloc(256));
    const o = await tc({ home });
    const d = data(await o.call("status"));
    expect(d.vault.state).toBe("unlocked");
    expect(d.state_repairs).toHaveLength(1);
    expect(d.state_repairs[0]).toMatchObject({ kind: "restored", file: join(home.vault, "vault.json") });
    expect(d.state_repairs[0].corrupt).toContain("vault.json.corrupt-");
    expect(d.state_repairs[0].text).toMatch(/restored from its previous version/);
    expect(o.core.vault.resolveField("echo", "default", "token")?.value).toBe(TOKEN);
    await waitFor(() => o.core.notices.list().some((n) => n.kind === "state_repaired"));   // the notice is appended in the background
  });

  it("status with connector runs its health check", async () => {
    const o = await tc({ secrets: { "fred.default.api_key": "fakeFredKey123456" } });
    await o.call("status", { connector: "fred" });
    expect(o.core.requests.map((r) => r.url.pathname)).toEqual(["/fred/series"]);
  });

  it("a health request with a json body is sent as a POST read, and describe shows the body", async () => {
    const r = JSON.parse(text(await call("status", { connector: "hyperliquid" })));
    expect(r).toMatchObject({ ok: true }); expect(r.effect).toBeUndefined();   // reads are the default
    const sent = s.core.requests.at(-1)!;
    expect(sent.method).toBe("POST");
    expect(sent.url.pathname).toBe("/info");
    expect(JSON.parse(sent.body!)).toEqual({ type: "meta" });
    expect(data(await call("describe", { connector: "hyperliquid" })).examples[0]).toMatchObject({ tool: "get", args: { path: "/info", method: "POST", body: { type: "meta" } } });
  });

  it("connector_add returns tools, note and line errors", async () => {
    const ok = text(await call("connector_add", { id: "mine", definition: ECHO.replace("id: echo", "id: mine") }));
    expect(ok).toContain("mine_ping");
    expect(ok).toMatch(/use\(/);
    const bad = text(await call("connector_add", { id: "bad", definition: "sonbal: 1\nid: bad\nkind: http\ntitle: a: b\n" }));
    expect(JSON.parse(bad).ok).toBe(false);
    expect(bad).toMatch(/"line":\s*4/);
  });

  it("secret_request opens the browser for local sessions only", async () => {
    expect(data(await call("secret_request", { connector: "echo" })).opened).toBe(true);
    expect(links.open).toHaveBeenCalledTimes(1);
    const remote = await tc({}, "remote");
    expect(data(await remote.call("secret_request", { connector: "echo" })).opened).toBe(false);
    expect(links.open).toHaveBeenCalledTimes(1);
  });

  it("audit_query finds the previous get", async () => {
    await call("get", { connector: "echo2", path: "/v1/items" });
    expect(data(await call("audit_query", { connector: "echo2" }))[0].tool).toBe("get");
    expect(data(await call("audit_query", { tool: "get", limit: 1 })).map((x: { tool: string }) => x.tool)).toEqual(["get"]);
    expect(data(await call("audit_query", { tool: "no_such_tool" }))).toEqual([]);
  });

  it("help lists topics and returns one", async () => {
    expect(text(await call("help"))).toContain("connector-format");
    expect(text(await call("help", { topic: "failures" }))).toContain("rate_limited");
  });
});

describe("core tools (registration and schemas)", () => {
  it("registerCoreTools registers exactly CORE_TOOL_NAMES", () => {
    const registered: string[] = [];
    const spy = { register: (spec: { name: string }) => { registered.push(spec.name); } } as unknown as Toolset;
    registerCoreTools(spy, s.core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
    expect([...registered].sort()).toEqual([...CORE_TOOL_NAMES].sort());
    expect(() => registerCoreTools(s.toolset, s.core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] })).toThrow(/already registered/);
  });

  it("read-only hints and view options follow the brief", async () => {
    const tools = (await s.client.listTools()).tools;
    const by = (n: string) => tools.find((t) => t.name === n)!;
    for (const n of ["find", "describe", "get", "batch", "status", "secret_request", "audit_query", "help"]) expect(by(n).annotations?.readOnlyHint, n).toBe(true);
    for (const n of ["send", "use", "connector_add", "connector_remove", "secret_set"]) expect(by(n).annotations?.readOnlyHint, n).toBeFalsy();
    const view = ["fields", "where", "fmt", "max_chars"];
    for (const n of ["get", "send", "status"]) expect(Object.keys(by(n).inputSchema.properties!), n).toEqual(expect.arrayContaining(view));
    expect(Object.keys(by("get").inputSchema.properties!)).toContain("offset");
    expect(Object.keys(by("status").inputSchema.properties!)).toContain("offset");
    for (const n of ["find", "describe", "use", "secret_set", "help"]) expect(Object.keys(by(n).inputSchema.properties!), n).not.toContain("max_chars");
    // Not listed, but not refused either: a read-only tool takes them as its view, use hands them on.
    const found = parse(await s.call("find", { query: "echo", max_chars: 500 }));
    expect(found.ok, JSON.stringify(found)).toBe(true);
    expect(parse(await s.call("describe", { connector: "echo", fields: ["id"] })).ok).toBe(true);
    expect(parse(await s.call("find", { query: "echo", limit: 1 })).ok).toBe(true);
    // Sent as text by a client that has no schema for them: read as the types the view takes.
    const asText = parse(await s.call("describe", { connector: "echo", fields: '["id","nope"]', max_chars: "4000" }));
    expect(asText.ok, JSON.stringify(asText)).toBe(true);
    expect(asText.page?.missing_fields).toEqual(["nope"]);
    expect(parse(await s.call("describe", { connector: "echo", fields: "id, title" })).ok).toBe(true);
    // A where condition given as an object of an unknown word is refused with the grammar, before the tool runs (it would match nothing).
    const badWhere = parse(await s.call("describe", { connector: "echo", where: '{"id":{"looks_like":"ec"}}' }));
    expect(badWhere).toMatchObject({ ok: false, cause: "bad_request" });
    expect(badWhere.error).toContain('"~');
    expect(parse(await s.call("get", { connector: "echo", path: "/x", where: { id: { looks_like: "e" } } }))).toMatchObject({ ok: false, cause: "bad_request" });
    // A tool that changes something takes the options that shape its answer, never offset (it would run again) or save.
    expect(parse(await s.call("secret_set", { connector: "echo", field: "token", value: "x", offset: 5 }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await s.call("secret_set", { connector: "echo", field: "token", value: "x", save: "x.json" }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("send has no offset: paging a write would send it again", async () => {
    const o = await tc({ secrets: KEY });
    const send = (await o.client.listTools()).tools.find((t) => t.name === "send")!;
    expect(Object.keys(send.inputSchema.properties!)).not.toContain("offset");
    expect(Object.keys(send.inputSchema.properties!)).toEqual(expect.arrayContaining(["fields", "where", "fmt", "max_chars"]));
    const r = parse(await o.call("send", { connector: "echo", path: "/x", method: "POST", offset: 5 }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toMatch(/offset/);
    expect(o.core.requests).toHaveLength(0);
  });

  it("send keeps fmt and max_chars, and a partial write result points at call_result and the audit record", async () => {
    const o = await tc({ secrets: KEY, respond: many(300) });
    const r = parse(await o.call("send", { connector: "echo", path: "/x", method: "POST", max_chars: 2000 }));
    expect(r.ok).toBe(true);
    expect(`${r.page?.hint}${r.truncated?.hint}`).toContain('call_result {"call_id": "call_');
    expect(`${r.page?.hint}${r.truncated?.hint}`).toContain("audit_query");
    expect(o.core.requests).toHaveLength(1);
  });

  it("every array input has items and no tool uses a reserved name for its own input", async () => {
    const tools = (await s.client.listTools()).tools;
    for (const t of tools) {
      for (const [k, p] of Object.entries(t.inputSchema.properties ?? {}) as Array<[string, { type?: unknown; items?: unknown }]>) {
        if ([p.type].flat().includes("array")) expect(p.items, `${t.name}.${k}`).toBeDefined();
      }
    }
    const props = (n: string) => Object.keys(tools.find((t) => t.name === n)!.inputSchema.properties!);
    for (const n of ["find", "describe", "use", "connector_add", "connector_remove", "help"]) {
      for (const r of ["account", "offset", "fields", "where", "fmt", "max_chars"]) expect(props(n), `${n}.${r}`).not.toContain(r);
    }
    const body = tools.find((t) => t.name === "get")!.inputSchema.properties!.body as { type: string[] };
    expect(body.type).toEqual(["object", "array", "string", "number", "boolean"]);
  });
});

describe("core tools (use)", () => {
  it("use returns the inner tool's view so paging works", async () => {
    const o = await tc({ secrets: KEY, respond: many(200) });
    const first = parse(await o.call("use", { tool: "echo_ping", args: { max_chars: 2000 } }));
    expect(first.page.next_offset).toBeGreaterThan(0);
    const second = parse(await o.call("use", { tool: "echo_ping", args: { max_chars: 2000, offset: first.page.next_offset } }));
    expect(second.page.offset).toBe(first.page.next_offset);
  });

  it("use does not write args to the audit log", async () => {
    await call("use", { tool: "secret_set", args: { connector: "echo", field: "token", value: TOKEN } });
    const all = JSON.stringify(await s.core.audit.query({}));
    expect(all).not.toContain(TOKEN);
    expect((await s.core.audit.query({})).map((r) => r.tool)).toEqual(["secret_set"]);
    const o = await tc({ secrets: KEY });
    await o.call("use", { tool: "echo_ping", args: { fields: ["secretish_argument_name"] } });
    expect(JSON.stringify(await o.core.audit.query({}))).not.toContain("secretish_argument_name");
    expect((await o.core.audit.query({})).map((r) => r.tool)).toEqual(["echo_ping"]);
  });

  it("use of an unknown tool is a bad_request that points at find", async () => {
    const r = parse(await call("use", { tool: "nope", args: {} }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toMatch(/find/);
  });
});

describe("core tools (details)", () => {
  it("find: kind filter, tools, usable flag; an empty query lists every connector", async () => {
    const tools = data(await call("find", { query: "ping", kind: "tool" }));
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((x: { type: string }) => x.type === "tool")).toBe(true);
    expect(tools.map((x: { id: string }) => x.id)).toContain("echo_ping");
    const conn = data(await call("find", { query: "echo", kind: "connector" }));
    expect(conn[0]).toMatchObject({ type: "connector", id: "echo", usable: false });
    expect(conn[0].tools).toContain("echo_ping");
    expect(typeof conn[0].why).toBe("string");
    const all = data(await call("find", { query: "" }));
    expect(all.connectors).toBe(all.list.length);
    expect(all.list.map((x: { id: string }) => x.id)).not.toContain("echo");   // no key: not in use
    expect(data(await call("find", { query: "zzzznothing" }))).toEqual([]);
  });

  it("describe of a category names its connectors", async () => {
    const r = parse(await call("describe", { connector: "travel-info" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toMatch(/is a category.*nagerdate \(.*openmeteo \(/);
  });

  it("find: an empty query lists every connector by category with what each category covers; category narrows it", async () => {
    const all = data(await call("find", { query: "" }));
    expect(all.list.length).toBeGreaterThan(20);
    expect(all.categories["travel-info"]).toContain("weather");
    expect(all.list.map((x: { category: string }) => x.category)).toEqual([...all.list.map((x: { category: string }) => x.category)].sort());
    const one = data(await call("find", { query: "", category: "travel-info" }));
    expect(one.list.map((x: { id: string }) => x.id)).toEqual(["kobus", "krairport", "nagerdate", "openmeteo", "opinet", "seoulair", "wikivoyage"]);
    expect(Object.keys(one.categories)).toEqual(["travel-info"]);
    expect(one.list.find((x: { id: string }) => x.id === "openmeteo").tools).toContain("openmeteo_forecast");
    const words = data(await call("find", { query: "holidays", category: "travel-info" }));
    expect(words.length).toBeGreaterThan(0);
    expect(words.every((x: { category?: string }) => x.category === "travel-info")).toBe(true);
    const none = data(await call("find", { query: "", category: "no-such-category" }));
    expect(none.list).toEqual([]);
    expect(none.notes.join(" ")).toContain('No connector has category "no-such-category"');
  });

  it("describe: shape, tools with effect, examples; unknown connector fails", async () => {
    const o = await tc({ secrets: KEY });
    const d = data(await o.call("describe", { connector: "echo" }));
    expect(d).toMatchObject({ id: "echo", title: "Echo", category: "demo", trust: "user", money: false, overrides_builtin: false });
    expect(d.credentials[0]).toMatchObject({ field: "token", label: "Token", required: true, secret: true, registered_profiles: ["default"] });
    expect(d.tools.map((t: { name: string; effect: string }) => [t.name, t.effect])).toEqual([["echo_ping", "read"], ["echo_post", "write"]]);
    expect(Array.isArray(d.examples)).toBe(true);
    expect(d.limits).toHaveProperty("usage");
    expect(text(await o.call("describe", { connector: "echo" }))).not.toContain(TOKEN);
    const f = data(await o.call("describe", { connector: "fred" }));
    expect(f.trust).toBe("builtin");
    expect(f.examples[0]).toMatchObject({ tool: "get", args: { connector: "fred", path: "/fred/series" } });
    expect(parse(await o.call("describe", { connector: "nope" }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("secret_set: unknown field lists the fields, other profile, locked vault", async () => {
    const bad = parse(await call("secret_set", { connector: "echo", field: "nope", value: TOKEN }));
    expect(bad).toMatchObject({ ok: false, cause: "bad_request" });
    expect(bad.error).toContain("token");
    expect(JSON.stringify(bad)).not.toContain(TOKEN);
    const work = data(await call("secret_set", { connector: "echo", field: "token", value: "fakeWorkToken123456", account: "work" }));
    expect(work.stored).toBe("echo.work.token");
    expect(work.value).toBe("***");
    expect(s.core.vault.resolveField("echo", "work", "token")?.value).toBe("fakeWorkToken123456");
    const locked = await tc({ secrets: KEY, lockedVault: true });
    const r = parse(await locked.call("secret_set", { connector: "echo", field: "token", value: TOKEN }));
    expect(r).toMatchObject({ ok: false, cause: "vault_locked" });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const rec = (await s.core.audit.query({})).find((x) => x.tool === "secret_set")!;
    expect(rec.effect).toBe("admin");
  });

  it("status with connector adds profiles and usage; without health it says so", async () => {
    const o = await tc({ secrets: { "fred.default.api_key": "fakeFredKey123456" } });
    const r = parse(await o.call("status", { connector: "fred" }));
    expect(r.ok).toBe(true);
    expect(r.profiles).toContain("default");
    expect(r.usage.default[0]).toMatchObject({ used: 1 });
    const none = parse(await o.call("status", { connector: "echo2" }));
    expect(none.ok).toBe(true);
    expect(JSON.stringify(none.data)).toMatch(/health/);
    const d = data(await o.call("status"));
    expect(d.connectors.total).toBeGreaterThan(2);
    expect(d).toHaveProperty("config_errors");
    expect(d).toHaveProperty("connector_errors");
    expect(Array.isArray(d.notices)).toBe(true);
  });

  it("connector_add from a file path, without key it says secret_request; connector_remove", async () => {
    const dir = tmpHome().home;
    const file = join(dir, "mine.yaml");
    writeFileSync(file, ECHO.replace("id: echo", "id: mine"));
    const r = parse(await call("connector_add", { id: "mine", path: file }));
    expect(r.ok).toBe(true);
    expect(r.next_steps[0]).toContain('secret_request("mine")');
    expect(parse(await call("connector_add", { id: "mine" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await call("connector_add", { id: "mine", path: join(dir, "missing.yaml") }))).toMatchObject({ ok: false, cause: "bad_request" });
    await call("secret_set", { connector: "mine", field: "token", value: TOKEN });
    const rm = parse(await call("connector_remove", { id: "mine" }));
    expect(rm.ok).toBe(true);
    expect(JSON.stringify(rm)).toMatch(/vault/);
    expect(parse(await call("connector_remove", { id: "mine" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await call("connector_remove", { id: "fred" })).ok).toBe(false);
  });

  it("secret_request: missing fields, unknown field, connector without credentials", async () => {
    expect(data(await call("secret_request", { connector: "echo" })).fields_missing).toEqual(["token"]);
    await call("secret_set", { connector: "echo", field: "token", value: TOKEN });
    expect(data(await call("secret_request", { connector: "echo" })).fields_missing).toEqual([]);
    expect(parse(await call("secret_request", { connector: "echo", fields: ["nope"] }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await call("secret_request", { connector: "echo2" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(data(await call("secret_request", { connector: "echo" })).url).toContain("http://127.0.0.1");
  });

  it("a where on some of the provider's rows says it did not look at the others, and how to", async () => {
    const list = Array.from({ length: 100 }, (_, i) => ({ report_nm: `report ${i}` }));
    const o = await tc({ secrets: { "opendart.default.api_key": "fakeDartKey123456" }, respond: () => ({ status: 200, json: { status: "000", total_count: 4026, list } }) });
    const ask = async (args: Record<string, unknown>) => parse(await o.call("opendart_filings", { corp_code: "00126380", start: "20240101", fmt: "json", ...args }));
    const none = await ask({ where: { report_nm: "~annual" } });
    expect(none.data).toEqual([]);
    expect(none.page.where_note).toMatch(/100 rows of this one call only, NOT at the other 3926 .*does not mean "none".*all: true/);
    expect((await ask({ where: { report_nm: "~report 7" } })).page.where_note).toMatch(/NOT at the other 3926/);
    expect((await ask({})).page.where_note).toBeUndefined();
    const batch = parse(await o.call("batch", { calls: [{ tool: "opendart_filings", args: { corp_code: "00126380", start: "20240101", where: { report_nm: "~annual" } } }] }));
    expect(JSON.stringify(batch)).toContain("NOT at the other 3926");
    const whole = await tc({ secrets: { "opendart.default.api_key": "fakeDartKey123456" }, respond: () => ({ status: 200, json: { status: "000", total_count: 100, list } }) });
    expect(parse(await whole.call("opendart_filings", { corp_code: "00126380", start: "20240101", where: { report_nm: "~annual" } })).page.where_note).toBeUndefined();
  });

  it("a where on a few pages of rows looks at all of them without being asked, in a batch too; a page asked for stays that page", async () => {
    // R-ONE: 14 months of 215 regions are 3,010 rows and one call brings 1,000; the region is 14 rows across all four pages.
    const all = Array.from({ length: 3010 }, (_, i) => ({ WRTTIME_IDTFR_ID: `m${Math.floor(i / 215)}`, CLS_NM: `r${i % 215}`, DTA_VAL: i, GRP_NM: null }));
    const pages: string[] = [];
    const o = await tc({ secrets: { "rone.default.api_key": "fakeRoneKey123456" }, respond: (r) => {
      const at = Number(r.url.searchParams.get("pIndex")), size = Number(r.url.searchParams.get("pSize"));
      pages.push(String(at));
      return { status: 200, json: { SttsApiTblData: [{ head: [{ list_total_count: all.length }] }, { row: all.slice((at - 1) * size, at * size) }] } };
    } });
    const args = { table: "T", cycle: "MM", start: "202511", end: "202612" };
    const r = parse(await o.call("rone_data", { ...args, where: { CLS_NM: "r7" }, fmt: "json" }));
    expect(r.data.map((x: { WRTTIME_IDTFR_ID: string }) => x.WRTTIME_IDTFR_ID)).toEqual(Array.from({ length: 14 }, (_, i) => `m${i}`));
    expect(r.pages).toMatchObject({ fetched: 4, complete: true, total: 3010 });
    expect(r.page.where_note).toBeUndefined();
    expect(pages).toEqual(["1", "2", "3", "4"]);   // the first page comes from the cache
    const b = parse(await o.call("batch", { calls: [{ tool: "rone_data", args: { ...args, start: "202512", where: { CLS_NM: "r8" } } }] }));
    expect(JSON.stringify(b.data[0].data).match(/"m\d+"/g)).toHaveLength(14);
    const second = parse(await o.call("rone_data", { ...args, page: 2, where: { CLS_NM: "r7" }, fmt: "json" }));
    expect(second.data.length).toBeLessThan(14);
    expect(second.page.where_note).toMatch(/NOT at the other 2010/);
    // Without a where the answer is the one page, and says that there is more.
    expect(JSON.stringify(parse(await o.call("rone_data", args)))).toContain("1000 of the 3010 rows");
  });

  it("totals by name are of all the provider's rows: fetched in pages of the connector's own size, which one call leaves at a hundred", async () => {
    // 60 days of 300 funds; the whole is 18,000 rows.
    const all = Array.from({ length: 18_000 }, (_, i) => ({ basDt: `d${Math.floor(i / 300)}`, itmsNm: `ETF${i % 300}`, trPrc: String(i % 300) })), sizes: string[] = [];
    const o = await tc({ secrets: { "datagokr.default.service_key": "fakeServiceKey123456" }, respond: (r) => {
      const page = Number(r.url.searchParams.get("pageNo") ?? 1), size = Number(r.url.searchParams.get("numOfRows") ?? 100);
      sizes.push(`${page}x${size}`);
      return { status: 200, json: { response: { header: { resultCode: "00", resultMsg: "NORMAL SERVICE." }, body: { numOfRows: size, pageNo: page, totalCount: all.length, items: { item: all.slice((page - 1) * size, page * size) } } } } };
    } });
    const r = parse(await o.call("datagokr_product_price", { kind: "ETF", start: "20261001", end: "20261224", where: { group_by: "itmsNm sum trPrc", order_by: "trPrc desc 2" }, fmt: "json" }));
    expect(r.pages, JSON.stringify(sizes)).toMatchObject({ complete: true, total: 18_000 });
    expect(r.data.response.body.items.item).toEqual([{ itmsNm: "ETF299", rows: 60, sum_trPrc: 17_940 }, { itmsNm: "ETF298", rows: 60, sum_trPrc: 17_880 }]);
    expect(sizes.length).toBeLessThan(8);
  });

  it("an answer that counts its rows itself is warned about too, where no connector declares the count", async () => {
    const row = [{ GU: "a", total_count: 9999 }, { GU: "b", total_count: 9999 }];
    const o = await tc({ respond: () => ({ status: 200, json: { service: { list_total_count: 25, RESULT: { CODE: "INFO-000" }, row } } }) });
    expect(parse(await o.call("get", { connector: "echo2", path: "/x", where: { GU: "c" } })).page.where_note).toMatch(/NOT at the other 23 .*does not mean "none"/);
    const own = await tc({ respond: () => ({ status: 200, json: { row } }) });   // a count of the row's own says nothing of the list
    expect(parse(await own.call("get", { connector: "echo2", path: "/x", where: { GU: "c" } })).page.where_note).toBeUndefined();
  });

  it("use takes the inner arguments as JSON text, and refuses text that is not an object", async () => {
    const o = await tc({ respond: many(3), secrets: KEY });
    expect(parse(await o.call("use", { tool: "get", args: '{"connector": "echo", "path": "/x", "fmt": "json"}' })).data).toHaveLength(3);
    const inBatch = parse(await o.call("batch", { calls: [{ tool: "use", args: { tool: "get", args: '{"connector": "echo", "path": "/x"}' } }] }));
    expect(inBatch.data[0]).toMatchObject({ tool: "get", ok: true });
    for (const args of ["{broken", "[1]", "5"]) expect(parse(await o.call("use", { tool: "get", args })), args).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining('"args" must be object') });
  });

  it("audit_query takes the short names of its columns: ok, error, client, in where, in fields and by themselves", async () => {
    await call("find", { query: "bitcoin" });
    await call("describe", { connector: "no-such-connector" });
    const of = async (args: Record<string, unknown>) => { const r = parse(await call("audit_query", args)); if (!r.ok) throw new Error(String(r.error)); return r.data; };
    const failed = await of({ where: { ok: false }, fields: ["tool", "ok", "client"] });
    expect(failed).toMatchObject([{ tool: "describe", "result.ok": false, "session.client": expect.any(String) }]);
    expect(await of({ ok: false, fields: ["tool", "error"] })).toMatchObject([{ tool: "describe", "result.error": expect.stringContaining("no-such-connector") }]);
    expect((await of({ where: { ok: true, order_by: "elapsed_ms desc 1" }, fields: ["tool"] }))).toHaveLength(1);
    expect(await of({ where: { client: "nobody" } })).toEqual([]);
    expect(String(parse(await call("audit_query", { where: { failed: true } })).hints)).toContain('no part called "failed"');
  });

  it("audit_query looks for where in the whole period, not in the newest records only, and says when older ones are left", async () => {
    await call("describe", { connector: "echo" });
    for (let i = 0; i < 6; i++) await call("find", { query: `words ${i}` });
    const one = parse(await call("audit_query", { where: { tool: "describe" }, limit: 2 }));
    expect(one.data.map((r: { tool: string }) => r.tool)).toEqual(["describe"]);
    expect(one.note).toBeUndefined();
    const some = parse(await call("audit_query", { where: { tool: "find" }, limit: 2 }));
    expect(some.data).toHaveLength(2);
    expect(some.note).toMatch(/newest 2 .*older.*limit/);
    expect(parse(await call("audit_query", { where: { tool: "nothing" }, limit: 2 })).data).toEqual([]);
  });

  it("audit_query filters by effect and text; help rejects unknown topics", async () => {
    await call("get", { connector: "echo2", path: "/v1/items" });
    expect(data(await call("audit_query", { effect: "write" }))).toEqual([]);
    expect(data(await call("audit_query", { text: "items", limit: 5 })).length).toBeGreaterThan(0);
    expect(parse(await call("help", { topic: "nope" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(text(await call("help", { topic: "overview" }))).toContain("get");
  });

  it("a long write response is read to the end with audit_query id", async () => {
    const o = await tc({ secrets: KEY, respond: many(300) });
    const r = parse(await o.call("send", { connector: "echo", path: "/x", method: "POST", max_chars: 2000 }));
    expect(r.page.hint).toContain("audit_query");
    expect(r.page.hint).toContain(r.audit_id);
    expect(r.page.hint).toContain(`"offset": ${r.page.next_offset}}`);   // the offset is call_result's, never send's
    const rec = parse(await o.call("audit_query", { id: r.audit_id, max_chars: 140000 }));
    expect(rec.ok).toBe(true);
    const found = Array.isArray(rec.data) ? rec.data[0] : rec.data;
    expect(found.id).toBe(r.audit_id);
    expect(found.body.received).toHaveLength(300);
    expect(JSON.stringify(rec)).not.toContain(TOKEN);
    const paged = parse(await o.call("audit_query", { id: r.audit_id, max_chars: 2000 }));
    expect(paged.page.next_offset).toBeGreaterThan(0);
    expect(parse(await o.call("audit_query", { id: "a_nope" }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("audit_query normalizes since and until, and rejects bad dates", async () => {
    await call("get", { connector: "echo2", path: "/v1/items" });
    const ts = (await s.core.audit.query({ connector: "echo2" }))[0]!.ts;
    const seoul = (ms: number): string => `${new Date(ms + 9 * 3600_000).toISOString().slice(0, 19)}+09:00`;
    const ms = Date.parse(ts);
    const isGet = (r: { tool?: string }): boolean => r.tool === "get";
    expect(data(await call("audit_query", { connector: "echo2", since: seoul(ms - 2000) })).filter(isGet)).toHaveLength(1);
    expect(data(await call("audit_query", { connector: "echo2", since: seoul(ms + 2000) })).filter(isGet)).toEqual([]);
    expect(data(await call("audit_query", { connector: "echo2", until: seoul(ms - 2000) })).filter(isGet)).toEqual([]);
    expect(data(await call("audit_query", { connector: "echo2", until: seoul(ms + 2000) })).filter(isGet)).toHaveLength(1);
    expect(parse(await call("audit_query", { since: "not a date" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(data(await call("audit_query", { limit: 0 })).length).toBe(1);
  });

  it("describe: health example keeps method, headers and account; usable and next_steps", async () => {
    const yaml = ECHO2.replace("hosts:", "health: { path: /h, method: POST, headers: { x-a: b }, account: work }\nprofiles: { work: {} }\nhosts:")
      .replace("id: echo2", "id: hx");
    const o = await tc({ user: { "echo.yaml": ECHO, "hx.yaml": yaml } });
    const d = data(await o.call("describe", { connector: "hx" }));
    expect(d.examples[0].args).toMatchObject({ connector: "hx", path: "/h", method: "POST", headers: { "x-a": "b" }, account: "work" });
    expect(d.usable).toBe(true);
    const e = parse(await o.call("describe", { connector: "echo" }));
    expect(e.data.usable).toBe(false);
    expect(e.next_steps[0]).toContain('secret_request("echo")');
  });
});

describe("save", () => {
  const wsFile = (o: Connected, name: string) => join(o.core.paths.workspace, name);

  it("get with save returns the file summary, not the rows, and applies where and fields first", async () => {
    const o = await tc({ secrets: KEY, respond: many(30) });
    const r = parse(await o.call("get", { connector: "echo", path: "/x", save: "rows.csv", where: { i: [1, 2, 3] }, fields: ["i"], offset: 2, max_chars: 2000 }));
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({ saved: wsFile(o, "rows.csv"), rows: 3, columns: ["i"], head: [{ i: 1 }, { i: 2 }, { i: 3 }] });
    expect(r.data.saved).toBeTruthy();
    expect(r.page).toBeUndefined();
    expect(readFileSync(wsFile(o, "rows.csv"), "utf8")).toBe("i\r\n1\r\n2\r\n3\r\n");
    expect(typeof r.audit_id).toBe("string");
  });

  it("masks a key echoed in the data inside the saved file", async () => {
    const o = await tc({ secrets: KEY, respond: many(6) });
    expect(parse(await o.call("get", { connector: "echo", path: "/x", save: "k.json" })).data.saved).toBe(wsFile(o, "k.json"));
    expect(parse(await o.call("get", { connector: "echo", path: "/x", save: "bare" })).data.saved).toBe(wsFile(o, "bare.json"));
    expect(parse(await o.call("batch", { calls: [{ tool: "get", args: { connector: "echo", path: "/x", save: "bare2" } }] })).data[0].data.saved).toBe(wsFile(o, "bare2.json"));
    const file = readFileSync(wsFile(o, "k.json"), "utf8");
    expect(file).not.toContain(TOKEN);
    expect(file).toContain("***");
  });

  it("a remote session gets paging advice, and a failed answer is not saved", async () => {
    const o = await tc({ secrets: KEY, respond: many(6) }, "remote");
    const r = parse(await o.call("get", { connector: "echo", path: "/x", save: "r.csv" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request", next_steps: ["page with offset=next_offset instead"] });
    expect(existsSync(wsFile(o, "r.csv"))).toBe(false);
    const n = await tc({ secrets: KEY, respond: () => ({ status: 500, json: { error: "x" } }) });
    expect(parse(await n.call("get", { connector: "echo", path: "/x", save: "e.csv" }))).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(existsSync(wsFile(n, "e.csv"))).toBe(false);
  });

  it("batch with save writes its item list", async () => {
    const o = await tc({ secrets: KEY, respond: many(6) });
    const r = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "echo", path: "/a" } },
      { tool: "get", args: { connector: "echo", path: "/b" } },
    ], save: "b.json" }));
    expect(r.data.rows).toBe(2);
    const file = JSON.parse(readFileSync(wsFile(o, "b.json"), "utf8"));
    expect(file.map((x: { i: number }) => x.i)).toEqual([0, 1]);
    expect(file[0].data).toHaveLength(6);
    // An item's own save writes that item to its own file.
    const own = parse(await o.call("batch", { calls: [{ tool: "get", args: { connector: "echo", path: "/a", save: "z.json" } }] }));
    expect(own.data[0]).toMatchObject({ ok: true });
    expect(String(own.data[0].data.saved)).toMatch(/z\.json$/);
  });

  it("a save that cannot work is refused before a write is sent", async () => {
    const o = await tc({ secrets: KEY, respond: many(3) });
    for (const name of ["x.xml", "../x.csv"]) {
      const r = parse(await o.call("send", { connector: "echo", path: "/x", method: "POST", body: { a: 1 }, save: name }));
      expect(r, name).toMatchObject({ ok: false, cause: "bad_request" });
    }
    expect(o.core.requests).toHaveLength(0);
    const remote = await tc({ secrets: KEY, respond: many(3) }, "remote");
    const r = parse(await remote.call("send", { connector: "echo", path: "/x", method: "POST", body: { a: 1 }, save: "x.csv" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(remote.core.requests).toHaveLength(0);
    const listed = await tc({ secrets: KEY, respond: many(3), config: "files:\n  save: listed\n" });
    const outside = join(listed.core.paths.home, "..", "elsewhere.csv");
    expect(parse(await listed.call("send", { connector: "echo", path: "/x", method: "POST", body: { a: 1 }, save: outside }))).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(listed.core.requests).toHaveLength(0);
  });

  it("a read whose file cannot be written keeps its answer and gets save_error", async () => {
    const o = await tc({ secrets: KEY, respond: many(6) });
    writeFileSync(wsFile(o, "blocker"), "x");           // a file where a folder is needed
    const r = parse(await o.call("get", { connector: "echo", path: "/x", save: "blocker/x.csv" }));
    expect(r.ok).toBe(true);
    expect(r.data).toHaveLength(6);
    expect(typeof r.audit_id).toBe("string");
    expect(r.save_error).toMatchObject({ cause: "plugin_error" });
    const none = parse(await o.call("get", { connector: "echo", path: "/x", save: "n.csv", fields: ["i"] }));
    expect(none.data.rows).toBe(6);
    const dict = await tc({ secrets: KEY, respond: () => ({ status: 200, json: { rows: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, { v: i }])) } }) });
    const kept = parse(await dict.call("get", { connector: "echo", path: "/x", save: "k.csv", where: { v: 1 } }));
    expect(kept.save_error).toBeUndefined();
    expect(kept.data.rows).toBe(1);   // records under their names are rows to a filter
    const d = parse(await dict.call("get", { connector: "echo", path: "/x", save: "d.csv", where: { other: 1 } }));
    expect(d.ok).toBe(true);
    expect(d.save_error).toMatchObject({ cause: "bad_request" });
    expect(d.data.rows).toBeDefined();
  });
});
