// A personal token with a deny list (design 2026-12-23-token-deny): everything works but what the list names, whichever
// tool, wrapper, connector code or spelling of a path reaches for it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../../src/core/types.js";
import { VERSION } from "../../src/version.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { comparablePath, denyBlocksRequest, readDeny, scopeOf } from "../../src/server/oauth/scope.js";
import { connect, text } from "../helpers/mcp.js";
import { BROKER } from "../helpers/fixtures.js";
import { ECHO, ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";

let links: AdminLinks;
beforeEach(() => { links = { secretUrl: () => "x", open: vi.fn(async () => true), adminUrl: () => "x", approvalUrl: () => "x" }; });
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const NO = { ok: false, cause: "token_scope" };

async function denied(deny: string[], per_minute?: number) {
  const sent: string[] = [];
  const fetch: FetchLike = async (url) => {
    sent.push(new URL(String(url)).pathname);
    const bytes = new TextEncoder().encode('{"rows":[{"a":1}]}');
    return { status: 200, headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "application/json" : null) }, arrayBuffer: async () => bytes.buffer as ArrayBuffer };
  };
  const c = await connect({
    core: { builtinDir: REPO_CONNECTORS, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2, "broker.yaml": `${BROKER}tools:\n  - { name: buy, description: Buy one., effect: trade, request: { method: POST, path: /order } }\n` }, secrets: { "echo.default.token": "fakeEchoToken123456" }, fetch },
    route: "remote",
    register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
  const scope = scopeOf({ allow: [], deny, ...(per_minute ? { per_minute } : {}) });
  c.session.scope = { key: "grant:g1", get: () => scope };
  c.session.info.denies = (r) => denyBlocksRequest(scope.deny!, r);
  return { c, sent, run: async (tool: string, args: Record<string, unknown> = {}) => parse(await c.call(tool, args)) };
}

describe("the rules", () => {
  it("reads each kind, and names a bad line", () => {
    const r = readDeny("trades\nwrites\nconnector kis\nget kis /uapi/X/  # path\nread_url\nbrowser*\n\n", 5);
    expect(r).toMatchObject({ ok: true, limits: { allow: [], deny: ["trades", "writes", "connector kis", "get kis /uapi/X/", "read_url", "browser*"], per_minute: 5 } });
    for (const bad of ["*", "connector", "connector a b", "get kis", "get kis x", "a b c", "get kis /%E0%A4%A"]) expect(readDeny(bad, undefined), bad).toMatchObject({ ok: false });
    expect(readDeny("nosuch", undefined, { tool: () => undefined, connector: () => true })).toMatchObject({ ok: false, message: expect.stringContaining("nosuch") });
  });
  it("a path compares the same however it is spelled", () => {
    for (const p of ["/v1/trading/x", "/v1//trading/x", "/V1/Trading/x", "/v1/%74rading/x", "/v1/%2574rading/x", "/v1/a/../trading/x", "/v1%2ftrading/x", "/v1/./trading/x?y=1"]) {
      expect(comparablePath(p), p).toBe("/v1/trading/x");
    }
  });
  it("stored rules that cannot be read refuse everything", () => {
    expect(denyBlocksRequest(scopeOf({ allow: [], deny: ["a b c"] }).deny!, { connector: "x", path: "/", effect: "read" })).toContain("could not be read");
  });
});

describe("a token with a deny list", () => {
  it("does what the list does not name, writes included", async () => {
    const { run } = await denied(["connector echo2"]);
    expect((await run("get", { connector: "echo", path: "/v1/x" })).ok).toBe(true);
    expect((await run("echo_post")).ok).toBe(true);
    expect((await run("status")).ok).toBe(true);
  });

  it("a blocked connector is out of reach through get, send, use, batch and sequence; nothing is sent", async () => {
    const { run, sent } = await denied(["connector echo"]);
    const get = { connector: "echo", path: "/v1/x" };
    expect(await run("get", get)).toMatchObject(NO);
    expect(await run("send", { ...get, method: "POST" })).toMatchObject(NO);
    expect(await run("echo_ping")).toMatchObject(NO);
    expect(await run("use", { tool: "echo_ping", args: {} })).toMatchObject(NO);
    expect((await run("batch", { calls: [{ tool: "get", args: get }, { tool: "get", args: { connector: "echo2", path: "/a" } }] })).data).toMatchObject([NO, { ok: true }]);
    expect(JSON.stringify(await run("sequence", { calls: [{ tool: "echo_ping", args: {} }] }))).toContain("token_scope");
    expect(await run("describe", { connector: "echo" })).toMatchObject(NO);
    // Nor by the long name a client shows a tool under.
    expect(await run("mcp__sonbal__echo_ping")).toMatchObject(NO);
    expect(await run("use", { tool: "mcp__sonbal__echo_ping", args: {} })).toMatchObject(NO);
    expect((await run("batch", { calls: [{ tool: "mcp__sonbal__get", args: get }, { tool: "use", args: { tool: "mcp__sonbal__echo_ping" } }] })).data).toMatchObject([NO, NO]);
    expect(JSON.stringify(await run("sequence", { calls: [{ tool: "mcp__sonbal__echo_ping", args: {} }] }))).toContain("token_scope");
    expect(sent).toEqual(["/a"]);
  });

  it("a blocked path holds for every tool that sends it and every spelling", async () => {
    const { run, sent } = await denied(["get echo /v1/ping", "get echo2 /v1/trading/"]);
    expect(await run("echo_ping")).toMatchObject({ ...NO, blocked: { tool: "echo_ping", connector: "echo", path: "/v1/ping" } });
    for (const path of ["/v1/trading/x", "/v1//trading/x", "/v1/%74rading/x", "/V1/TRADING/x"]) expect(await run("get", { connector: "echo2", path }), path).toMatchObject({ ok: false });
    expect(await run("send", { connector: "echo2", path: "/v1/trading/x", method: "POST" })).toMatchObject(NO);
    expect(sent).toEqual([]);
    expect((await run("get", { connector: "echo2", path: "/v1/quotes" })).ok).toBe(true);
  });

  it("trades: an order is refused before anyone is asked to approve it, reads of the same connector go on", async () => {
    const { run, sent, c } = await denied(["trades"]);
    expect(await run("send", { connector: "broker", path: "/order", method: "POST", body: { qty: 1 } })).toMatchObject(NO);
    expect(await run("broker_buy")).toMatchObject(NO);
    expect(c.core.approvals.pending()).toHaveLength(0);
    expect(sent).toEqual([]);
    expect((await run("get", { connector: "broker", path: "/balance" })).ok).toBe(true);
    expect((await run("echo_post")).ok).toBe(true);
  });

  it("writes: nothing that changes something; names with *: those tools", async () => {
    const w = await denied(["writes"]);
    expect(await w.run("echo_post")).toMatchObject(NO);
    expect(await w.run("send", { connector: "echo2", path: "/x", method: "POST" })).toMatchObject(NO);
    expect((await w.run("echo_ping")).ok).toBe(true);
    const n = await denied(["echo_p*", "status"]);
    expect(await n.run("echo_ping")).toMatchObject(NO);
    expect(await n.run("status")).toMatchObject(NO);
    expect((await n.run("get", { connector: "echo", path: "/v1/x" })).ok).toBe(true);
  });

  it("cannot change what the rules rest on; without a rule only the rate holds", async () => {
    const a = await denied(["trades"]);
    for (const t of ["connector_add", "connector_import", "connector_remove", "config"]) expect(await a.run(t, {}), t).toMatchObject(NO);
    const b = await denied([], 2);
    expect((await b.run("config", { action: "get", key: "tools.exposure" })).cause).not.toBe("token_scope");
    await b.run("echo_ping");
    expect(await b.run("echo_ping")).toMatchObject({ ok: false, cause: "rate_limited" });
  });

  it("tools/list and find leave out what is blocked and keep the rest", async () => {
    const { c, run } = await denied(["connector echo", "status", "trades"]);
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("send");
    expect(names).toContain("read_url");
    for (const n of ["status", "echo_ping", "echo_post", "broker_buy", "config"]) expect(names, n).not.toContain(n);
    const list = (await run("find", { query: "" })).data.list.map((r: { id: string }) => r.id);
    expect(list).toContain("echo2");
    expect(list).not.toContain("echo");
    expect(JSON.stringify((await run("find", { query: "echo" })).data)).not.toContain("echo_ping");
  });
});
