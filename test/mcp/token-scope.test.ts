// A scoped personal token (design 2026-12-20-token-scope): the tools it may call, get's connectors and path prefixes,
// always-refused tools, batch/use/sequence checked call by call, tools/list and find filtered, calls a minute, and a
// session without a scope unchanged.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../../src/core/types.js";
import { VERSION } from "../../src/version.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { readScope, scopeOf, type TokenLimits } from "../../src/server/oauth/scope.js";
import { connect, text, type Connected } from "../helpers/mcp.js";
import { ECHO, ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";

const KEY = { "echo.default.token": "fakeEchoToken123456" };
let links: AdminLinks;
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const reply = (json: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(json));
  return {
    status: 200, headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "application/json" : null) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
};

beforeEach(() => {
  links = { secretUrl: () => "x", open: vi.fn(async () => true), adminUrl: () => "x", approvalUrl: () => "x" };
});

const RULES = ["echo_ping", "get echo2 /v1/quotes/", "get echo2 /fapi/v1/klines", "describe", "find"];

async function scoped(limits: TokenLimits | undefined, sent: string[] = []): Promise<Connected> {
  const fetch: FetchLike = async (url) => { sent.push(String(url)); return reply({ rows: [{ a: 1 }] }); };
  const c = await connect({
    core: { builtinDir: REPO_CONNECTORS, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, secrets: KEY, fetch },
    route: "remote",
    register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
  let now = limits;
  if (limits) c.session.scope = { key: "grant:g1", get: () => (now ? scopeOf(now) : undefined) };
  (c as Connected & { setLimits(l: TokenLimits | undefined): void }).setLimits = (l) => { now = l; };
  return c;
}

describe("readScope", () => {
  it("reads tool names and get rules, drops comments and blank lines", () => {
    const r = readScope("yahoo_chart\n\nget kis /uapi/overseas-futureoption/v1/quotations/  # quotes only\nbatch\n", 60);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.limits).toEqual({ allow: ["yahoo_chart", "get kis /uapi/overseas-futureoption/v1/quotations/", "batch"], per_minute: 60 });
    expect([...r.scope.tools].sort()).toEqual(["get", "yahoo_chart"]);
    expect(r.scope.paths.get("kis")).toEqual(["/uapi/overseas-futureoption/v1/quotations/"]);
  });
  it("refuses a bad line, naming it, and checks names against the hub when it can", () => {
    expect(readScope("get kis", undefined)).toMatchObject({ ok: false, message: expect.stringContaining('"get kis"') });
    expect(readScope("get kis uapi/x", undefined)).toMatchObject({ ok: false, message: expect.stringContaining("start with /") });
    expect(readScope("get kis /a/../b", undefined)).toMatchObject({ ok: false });
    expect(readScope("send", undefined, { tool: () => ({ readOnly: false }), connector: () => true })).toMatchObject({ ok: false, message: expect.stringContaining("only reads") });
    expect(readScope("browser_tabs", undefined)).toMatchObject({ ok: false, message: expect.stringContaining("never allowed") });
    expect(readScope("read_url", undefined)).toMatchObject({ ok: false });
    expect(readScope("nosuch", undefined, { tool: () => undefined, connector: () => true })).toMatchObject({ ok: false, message: expect.stringContaining("no tool nosuch") });
    expect(readScope("get nosuch /x", undefined, { tool: () => ({ readOnly: true }), connector: () => false })).toMatchObject({ ok: false });
    expect(readScope("echo_ping", 0)).toMatchObject({ ok: false });
    expect(readScope("", undefined)).toMatchObject({ ok: false });
  });
});

describe("a scoped token's calls", () => {
  it("allowed tools and get paths run; others are refused with token_scope and what was blocked, nothing sent", async () => {
    const sent: string[] = [];
    const c = await scoped({ allow: RULES }, sent);
    expect(parse(await c.call("echo_ping", {})).ok).toBe(true);
    expect(parse(await c.call("get", { connector: "echo2", path: "/v1/quotes/daily?x=1" })).ok).toBe(true);
    expect(parse(await c.call("get", { connector: "echo2", path: "/fapi/v1/klines", params: { symbol: "BTCUSDT" } })).ok).toBe(true);
    const n = sent.length;
    const outside = parse(await c.call("get", { connector: "echo2", path: "/v1/trading/balance" }));
    expect(outside).toMatchObject({ ok: false, cause: "token_scope", blocked: { tool: "get", connector: "echo2", path: "/v1/trading/balance" } });
    expect(outside.next_steps[0]).toContain("owner");
    expect(parse(await c.call("get", { connector: "echo", path: "/v1/quotes/x" }))).toMatchObject({ ok: false, cause: "token_scope", blocked: { connector: "echo" } });
    expect(parse(await c.call("get", { connector: "echo2", path: "/v1/quotes/../trading/balance" }))).toMatchObject({ ok: false, cause: "token_scope" });
    expect(parse(await c.call("get", { connector: "echo2", path: "/v1/quotes/%2e%2e/trading" }))).toMatchObject({ ok: false, cause: "token_scope" });
    expect(parse(await c.call("status", {}))).toMatchObject({ ok: false, cause: "token_scope", blocked: { tool: "status" } });
    expect(sent.length).toBe(n);
  });

  it("writes and always-refused tools are refused even when listed", async () => {
    const c = await scoped({ allow: ["echo_post", "send", "config", "read_url", "browser_tabs", "secret_request", "audit_query", "echo_ping"] });
    for (const [tool, args] of [["echo_post", {}], ["send", { connector: "echo2", path: "/x", method: "POST" }], ["config", { action: "get" }],
      ["read_url", { url: "https://example.com/" }], ["browser_tabs", { action: "list" }], ["secret_request", { connector: "echo" }], ["audit_query", {}],
      ["connector_remove", { id: "echo2" }]] as const) {
      expect(parse(await c.call(tool, args)), tool).toMatchObject({ ok: false, cause: "token_scope" });
    }
  });

  it("batch, use and sequence run, and every inner call gets the same check", async () => {
    const c = await scoped({ allow: RULES });
    const b = parse(await c.call("batch", { calls: [
      { tool: "echo_ping", args: {} },
      { tool: "get", args: { connector: "echo2", path: "/v1/trading/balance" } },
      { tool: "status", args: {} },
    ] }));
    expect(b.data[0].ok).toBe(true);
    expect(b.data[1]).toMatchObject({ ok: false, cause: "token_scope" });
    expect(b.data[2]).toMatchObject({ ok: false, cause: "token_scope" });
    expect(parse(await c.call("use", { tool: "get", args: { connector: "echo2", path: "/v1/trading/x" } }))).toMatchObject({ ok: false, cause: "token_scope" });
    expect(parse(await c.call("use", { tool: "echo_post", args: {} }))).toMatchObject({ ok: false, cause: "token_scope" });
    expect(parse(await c.call("use", { tool: "echo_ping", args: {} })).ok).toBe(true);
    const seq = parse(await c.call("sequence", { calls: [{ tool: "get", args: { connector: "echo2", path: "/v1/trading/x" } }] }));
    expect(JSON.stringify(seq)).toContain("token_scope");
  });

  it("tools/list shows only the allowed tools and align, batch, use, sequence; find and describe keep to the scope", async () => {
    const c = await scoped({ allow: RULES });
    const names = (await c.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["align", "batch", "describe", "echo_ping", "find", "get", "sequence", "use"]);
    const all = parse(await c.call("find", { query: "" }));
    expect(all.data.list.map((r: { id: string }) => r.id).sort()).toEqual(["echo", "echo2"]);
    expect(JSON.stringify(all)).not.toContain("echo_post");
    const hit = parse(await c.call("find", { query: "echo" }));
    expect(JSON.stringify(hit.data)).not.toContain("echo_post");
    expect(parse(await c.call("describe", { connector: "echo2" })).ok).toBe(true);
    expect(parse(await c.call("describe", { connector: "fred" }))).toMatchObject({ ok: false, cause: "token_scope" });
  });

  it("calls a minute: inner calls count; over the limit is rate_limited with retry_in_s and what was blocked", async () => {
    const c = await scoped({ allow: RULES, per_minute: 3 });
    const b = parse(await c.call("batch", { calls: [{ tool: "echo_ping", args: {} }, { tool: "echo_ping", args: {} }] }));
    expect(b.data.every((x: { ok: boolean }) => x.ok)).toBe(true);
    expect(parse(await c.call("echo_ping", {})).ok).toBe(true);
    const over = parse(await c.call("echo_ping", {}));
    expect(over).toMatchObject({ ok: false, cause: "rate_limited", blocked: { per_minute: 3 } });
    expect(over.retry_in_s).toBeGreaterThan(0);
  });

  it("an edit applies at once; a session with no scope is unchanged", async () => {
    const c = await scoped({ allow: ["echo_ping"] }) as Connected & { setLimits(l: TokenLimits | undefined): void };
    expect(parse(await c.call("status", {}))).toMatchObject({ cause: "token_scope" });
    c.setLimits({ allow: ["echo_ping", "status"] });
    expect(parse(await c.call("status", {})).ok).toBe(true);
    const free = await scoped(undefined);
    expect(parse(await free.call("status", {})).ok).toBe(true);
    expect(parse(await free.call("get", { connector: "echo2", path: "/v1/trading/balance" })).ok).toBe(true);
    expect((await free.client.listTools()).tools.length).toBeGreaterThan(20);
  });

  it("a refusal is in the audit log with the call, its cause and the session's name", async () => {
    const c = await scoped({ allow: RULES });
    await c.call("get", { connector: "echo2", path: "/v1/trading/balance" });
    const rows = await c.core.audit.query({ limit: 5 });
    const row = rows.find((r) => r.tool === "get");
    expect(row?.result).toMatchObject({ ok: false, cause: "token_scope", error: expect.stringContaining("/v1/trading/balance") });
    expect(row?.connector).toBe("echo2");
    expect(row?.note).toContain("/v1/trading/balance");
  });

  it("inner arguments sent as text are checked like any others", async () => {
    const sent: string[] = [];
    const c = await scoped({ allow: RULES }, sent);
    const ask = async (path: string) => parse(await c.call("use", { tool: "get", args: JSON.stringify({ connector: "echo2", path }) }));
    expect((await ask("/v1/quotes/AAPL")).ok).toBe(true);
    const before = sent.length;
    expect(await ask("/v1/account")).toMatchObject({ ok: false, cause: "token_scope" });
    expect(parse(await c.call("use", { tool: "send", args: '{"connector": "echo2", "path": "/v1/quotes/x", "method": "POST"}' }))).toMatchObject({ ok: false, cause: "token_scope" });
    expect(sent).toHaveLength(before);
  });
});
