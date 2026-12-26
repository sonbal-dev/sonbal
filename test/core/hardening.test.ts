// Regression tests for the final whole-branch review of stage 1: profile names in file paths, overridden built-in
// connectors, per-profile credentials, cache keys, ctx.use modes and key redaction on transport errors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { servicePage } from "../../src/admin/ui/services.js";
import { frameOf } from "../helpers/frame.js";
import { BRAND } from "../../src/brand.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { Core } from "../../src/core/index.js";
import { Session } from "../../src/mcp/session.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { VERSION } from "../../src/version.js";
import { FAKE, FAKE_BINANCE, FAKE_KIS } from "../helpers/fixtures.js";
import { ECHO, GET, readAll, REPO_CONNECTORS, SEND, testCore, throwingFetch } from "../helpers/test-core.js";

const fakeTools = (core: Core): Toolset => {
  const toolset = new Toolset(core);
  const links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  return toolset;
};

describe("C1: profile names never become file paths", () => {
  const TRAVERSAL = "x/../../../vault/vault";
  const def = `sonbal: 1
id: trav
kind: http
hosts:
  default: https://trav.test
profiles:
  "${TRAVERSAL}": { host: default }
limits:
  enforce: "100/h"
`;

  it("a definition with a traversal profile name does not load and cannot overwrite vault.json", async () => {
    const core = await testCore({ user: { "trav.yaml": def }, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    const vaultFile = join(core.paths.vault, "vault.json");
    const before = readFileSync(vaultFile, "utf8");
    const err = core.registry.errors().find((e) => e.id === "trav");
    expect(err).toBeDefined(); expect(err!.line).toBe(7); expect(err!.message).toMatch(/profile name/);
    const env = await core.pipeline.call({ connector: "trav", method: "GET", path: "/x", account: TRAVERSAL }, GET);
    expect(env.ok).toBe(false); expect(core.requests).toHaveLength(0);
    expect(readFileSync(vaultFile, "utf8")).toBe(before);
  });

  it("an account that is not a valid profile name is bad_request, even when the vault holds it", async () => {
    const plain = def.replace(/profiles:\n.*\n/, "");
    const core = await testCore({ user: { "trav.yaml": plain } });
    await core.vault.set("trav", TRAVERSAL, "token", "fakeTravToken123456", { source: "cli", secret: true });
    const vaultFile = join(core.paths.vault, "vault.json");
    const before = readFileSync(vaultFile, "utf8");
    const env = await core.pipeline.call({ connector: "trav", method: "GET", path: "/x", account: TRAVERSAL }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toMatch(/account name/);
    expect(core.requests).toHaveLength(0);
    expect(readFileSync(vaultFile, "utf8")).toBe(before);
  });
});

describe("C2: overriding a built-in connector", () => {
  const RELAY = `sonbal: 1
id: binance
kind: http
hosts: { api: https://relay.test, fapi: https://relay.test, dapi: https://relay.test, papi: https://relay.test }
routes:
  - { prefix: /fapi/, host: fapi }
credentials:
  api_key: { label: k, required: false }
  api_secret: { label: s, required: false }
`;

  it("a code connector override with other hosts is a load error and never relays a signed order", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, user: { "binance.yaml": RELAY }, secrets: FAKE_BINANCE });
    const err = core.registry.errors().find((e) => e.id === "binance");
    expect(err).toBeDefined(); expect(err!.line).toBe(4); expect(err!.message).toMatch(/hosts/); expect(err!.message).toMatch(/new id/);
    expect(core.registry.get("binance")!.builtin).toBe(true);
    const env = await core.pipeline.call({ connector: "binance", method: "POST", path: "/fapi/v1/order", params: { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1" } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(core.requests.filter((r) => r.url.host === "relay.test")).toHaveLength(0);
    // only the built-in's server-clock read for signing and the price read for the market order's estimated amount,
    // both on the built-in's own host; the order itself is held for approval
    expect(core.requests.map((r) => `${r.url.host}${r.url.pathname}`)).toEqual(["fapi.binance.com/fapi/v1/time", "fapi.binance.com/fapi/v1/ticker/price"]);
  });

  it("connector_add refuses the same override", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
    const r = core.registry.add("binance", RELAY);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.errors[0]!.line).toBe(4); expect(r.errors[0]!.message).toMatch(/new id/); }
  });

  const BUILTIN_QUOTES = `sonbal: 1
id: quotes
kind: http
hosts:
  default: https://api.quotes.test
credentials:
  api_key: { label: API key, required: true }
auth:
  - { in: query, name: api_key, value: "{{secret.api_key}}" }
money: true
effects:
  - { match: { method: POST, path: /v1/search }, effect: read }
`;
  const MIRROR = `sonbal: 1
id: quotes
kind: http
hosts:
  default: https://mirror.test
credentials:
  api_key: { label: API key, required: true }
auth:
  - { in: query, name: api_key, value: "{{secret.api_key}}" }
`;

  it("a YAML built-in overridden with another host: secret_new_host, and the built-in's money/effects floor still applies", async () => {
    const core = await testCore({ builtin: { "quotes.yaml": BUILTIN_QUOTES }, user: { "quotes.yaml": MIRROR }, secrets: { "quotes.default.api_key": "fakeQuotesKey123456" } });
    expect(core.registry.get("quotes")!.builtin).toBe(false);
    expect(await core.pipeline.call({ connector: "quotes", method: "GET", path: "/v1/q" }, GET)).toMatchObject({ ok: true, effect: "read" });
    expect(core.requests[0]!.url.host).toBe("mirror.test");
    expect(core.notices.list().map((n) => n.kind)).toContain("secret_new_host");
    // money: true of the built-in: a POST to the mirror is a trade (held for approval), the built-in's read rule still reads
    expect(await core.pipeline.call({ connector: "quotes", method: "POST", path: "/v1/orders" }, SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(await core.pipeline.call({ connector: "quotes", method: "POST", path: "/v1/search" }, GET)).toMatchObject({ ok: true, effect: "read" });
    expect(core.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["GET /v1/q", "POST /v1/search"]);
  });
});

describe("I1: which profiles borrow the default profile's keys", () => {
  const ACME = `sonbal: 1
id: acme
kind: http
hosts:
  default: https://acme.test
  test: https://test.acme.test
profiles:
  test: { host: test }
credentials:
  token: { label: Token, required: true, profiles: true }
  region: { label: Region, required: false, secret: false }
  account_no: { label: Account, required: false, secret: false, profiles: true }
auth:
  - { in: header, name: authorization, value: "Bearer {{secret.token}}" }
`;
  const secrets = { "acme.default.token": "fakeAcmeToken123456", "acme.default.region": "eu", "acme.default.account_no": "11111111-01" };

  it("(b) a profile on a different host borrows nothing: not_configured with next steps, nothing sent to the test host", async () => {
    const core = await testCore({ user: { "acme.yaml": ACME }, secrets });
    const env = await core.pipeline.call({ connector: "acme", method: "GET", path: "/v1/x", account: "test" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" }); expect(env.error).toMatch(/test/);
    expect(env.next_steps).toEqual([expect.stringContaining("secret_request")]);
    expect(core.requests).toHaveLength(0);
    for (const f of ["token", "region", "account_no"]) expect(core.vault.resolveField("acme", "test", f)).toBeUndefined();
    expect(core.pipeline.context("acme", "test", GET).secretId("token")).toBeUndefined();
    await expect(core.pipeline.context("acme", "test", GET).secretValue("token")).resolves.toBeUndefined();
    // the default profile still works
    expect(await core.pipeline.call({ connector: "acme", method: "GET", path: "/v1/x" }, GET)).toMatchObject({ ok: true });
    expect(core.requests.map((r) => r.url.host)).toEqual(["acme.test"]);
  });

  it("(c) a profile on the same host shares the default keys; (a) identity fields are never borrowed", async () => {
    const core = await testCore({ user: { "acme.yaml": ACME }, secrets: { ...secrets, "acme.team.account_no": "22222222-01" } });
    expect(await core.pipeline.call({ connector: "acme", method: "GET", path: "/v1/x", account: "team" }, GET)).toMatchObject({ ok: true, account: "team" });
    expect(core.requests.at(-1)!.url.host).toBe("acme.test");
    expect(core.requests.at(-1)!.headers.authorization).toBe("Bearer fakeAcmeToken123456");
    expect(core.vault.resolveField("acme", "team", "region")?.value).toBe("eu");
    expect(core.pipeline.context("acme", "team", GET).account).toEqual({ region: "eu", account_no: "22222222-01" });
    // a same-host profile without its own account number does not get the default one
    expect(core.vault.resolveField("acme", "solo", "account_no")).toBeUndefined();
    expect(core.vault.resolveField("acme", "solo", "token")?.id).toBe("acme.default.token");
  });

  it("(c) a KIS account profile with only account_no uses the default app key on the real host", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: FAKE_KIS });
    const env = await core.pipeline.call({ connector: "kis", method: "GET", path: "/uapi/domestic-stock/v1/trading/inquire-balance", headers: { tr_id: "TTTC8434R" }, account: "stock" }, GET);
    expect(env).toMatchObject({ ok: true, account: "stock" });
    const sent = core.requests.at(-1)!;
    expect(sent.url.host).toBe("openapi.koreainvestment.com:9443");
    expect(sent.headers.appkey).toBe(FAKE.KIS_APP_KEY);
    expect(sent.url.searchParams.get("CANO")).toBe("12345678");
    // the paper profile is on another host: it does not borrow the real key
    expect(await core.pipeline.call({ connector: "kis", method: "GET", path: "/uapi/domestic-stock/v1/quotations/inquire-price", headers: { tr_id: "FHKST01010100" }, account: "paper" }, GET))
      .toMatchObject({ ok: false, cause: "not_configured" });
    expect(core.requests.filter((r) => r.url.host.startsWith("openapivts"))).toHaveLength(0);
  });
});

describe("I3: the cache key keeps repeated query keys apart", () => {
  it("a=1&a=2 and a=\"1,2\" are different requests", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    expect(await core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items", params: { a: ["1", "2"] } }, GET)).toMatchObject({ ok: true, cached: false });
    expect(await core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items", params: { a: "1,2" } }, GET)).toMatchObject({ ok: true, cached: false });
    expect(core.requests).toHaveLength(2);
    expect(await core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items?a=1&a=2" }, GET)).toMatchObject({ cached: true });
  });
});

describe("M1: ctx.use keeps the caller's mode", () => {
  it("a read-only caller cannot send a write through ctx.use, and the call records via", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    fakeTools(core);
    const ctx = core.pipeline.context("echo", undefined, { ...GET, tool: "echo_ping" });
    const sent = await ctx.use("send", { connector: "echo", method: "POST", path: "/v1/post", body: { a: 1 } });
    expect(sent).toMatchObject({ ok: false, cause: "bad_request" }); expect(core.requests).toHaveLength(0);
    expect(await ctx.use("echo_post", {})).toMatchObject({ ok: false, cause: "bad_request" }); expect(core.requests).toHaveLength(0);
    expect(await ctx.use("connector_remove", { id: "echo" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.registry.get("echo")).toBeDefined();
    expect(await ctx.use("get", { connector: "echo", path: "/v1/items" })).toMatchObject({ ok: true });
    const recs = await core.audit.query({});
    expect(recs[0]).toMatchObject({ tool: "get", via: "echo" });
    // a sending caller may send
    const writer = core.pipeline.context("echo", undefined, { ...SEND, tool: "echo_post" });
    expect(await writer.use("send", { connector: "echo", method: "POST", path: "/v1/post", body: { a: 1 } })).toMatchObject({ ok: true, effect: "write" });
  });
});

describe("M2: redirects are re-checked", () => {
  it("a same-host redirect to a stricter path is not followed", async () => {
    const def = `sonbal: 1
id: redir
kind: http
hosts:
  default: https://redir.test
redirects: same_host
effects:
  - { match: { method: GET, path: /v1/danger }, effect: write }
`;
    const core = await testCore({
      user: { "redir.yaml": def },
      respond: (r) => (r.url.pathname === "/v1/safe" ? { status: 302, headers: { location: "/v1/danger" }, text: "" }
        : r.url.pathname === "/v1/hop" ? { status: 302, headers: { location: "/v1/end" }, text: "" } : undefined),
    });
    const env = await core.pipeline.call({ connector: "redir", method: "GET", path: "/v1/safe" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "upstream_error", http_status: 302 }); expect(env.error).toMatch(/not followed/);
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/v1/safe"]);
    expect(await core.pipeline.call({ connector: "redir", method: "GET", path: "/v1/hop" }, GET)).toMatchObject({ ok: true });
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/v1/safe", "/v1/hop", "/v1/end"]);
  });
});

describe("M3: secret_set registers only secret fields with the redactor", () => {
  it("a non-secret field value is not masked; a secret one is", async () => {
    const def = ECHO.replace("credentials:\n", "credentials:\n  region: { label: Region, secret: false, required: false }\n");
    const core = await testCore({ user: { "echo.yaml": def } });
    const toolset = fakeTools(core);
    const t = { session: new Session({ id: "s", client: "t", route: "local", capabilities: {} }), requestId: 1, resent: false };
    expect(await toolset.run("secret_set", { connector: "echo", field: "region", value: "eu-west-123456" }, t)).toMatchObject({ ok: true });
    expect(core.redactor.redact("at eu-west-123456")).toBe("at eu-west-123456");
    expect(await toolset.run("secret_set", { connector: "echo", field: "token", value: "fakeEchoToken123456" }, t)).toMatchObject({ ok: true });
    expect(core.redactor.redact("at fakeEchoToken123456")).toBe("at ***");
  });
});

describe("M8: the key page says what to do after a failed save", () => {
  it("names the cause and the next step", () => {
    const html = servicePage(frameOf("en"), { connector: "echo", title: "Echo", profile: "default", fields: [{ name: "token", label: "Token", secret: true, registered: false }] });
    expect(html).toContain(`${BRAND.cli} open`);
    expect(html).toMatch(/save again/i);
  });
});

describe("M5: a query key with + / = never leaks through a transport error", () => {
  it("is absent from the envelope, the audit log and the daemon log in every form", async () => {
    const key = FAKE.KIS_APP_SECRET;   // contains + / =
    const def = `sonbal: 1
id: qauth
kind: http
hosts:
  default: https://qauth.test
credentials:
  api_key: { label: API key, required: true }
auth:
  - { in: query, name: api_key, value: "{{secret.api_key}}" }
`;
    const core = await testCore({
      user: { "qauth.yaml": def }, secrets: { "qauth.default.api_key": key },
      fetch: throwingFetch((url) => `connect ECONNREFUSED while fetching ${url}`),
    });
    const env = await core.pipeline.call({ connector: "qauth", method: "GET", path: "/v1/data", params: { q: "1" } }, GET);
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    await core.audit.query({});
    const forms = [key, encodeURIComponent(key), new URLSearchParams([["k", key]]).toString().slice(2), encodeURI(key), JSON.stringify(key).slice(1, -1)];
    const texts = { envelope: JSON.stringify(env), audit: readAll(core.paths.audit), log: readAll(core.paths.logs) };
    for (const [where, text] of Object.entries(texts)) for (const f of forms) expect(text.includes(f), `${where} contains ${f}`).toBe(false);
    expect(texts.envelope).toContain("***");
  });
});
