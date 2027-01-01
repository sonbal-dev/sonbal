import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { hashInput } from "../../src/connectors/broker/jwt-exchange.js";
import { render } from "../../src/core/envelope.js";
import { fillKeyExpiry } from "../../src/core/key-expiry-fill.js";
import { GET, REPO_CONNECTORS, SEND, TEST_SESSION, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const ACCESS = "fakeAccessKey0123456789abcdef";
const SECRET = "fakeSecretKey0123456789abcdefgh";
const keys = (id: string) => ({ [`${id}.default.access_key`]: ACCESS, [`${id}.default.secret_key`]: SECRET });
const core = (id: string, withKeys = true) => testCore({
  builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...(withKeys ? { secrets: keys(id) } : {}),
  respond: () => ({ status: 200, json: [{ currency: "KRW", balance: "1000" }] }),
});
type Core = Awaited<ReturnType<typeof core>>;
const tool = (c: Core, id: string, name: string, args: Record<string, unknown>) =>
  c.registry.get(id)!.module.tools![name]!.handler(args, c.pipeline.context(id, undefined, { tool: `${id}_${name}`, session: TEST_SESSION, mode: ["order", "cancel", "pocket_transfer", "lending"].includes(name) ? "send" : "get" }));

/** Checks a JWT against the secret with Node's own HMAC, and returns its claims. */
function verify(auth: string, alg: "HS256" | "HS512"): Record<string, unknown> {
  const [h, p, s] = auth.replace(/^Bearer /, "").split(".") as [string, string, string];
  expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg, typ: "JWT" });
  const expected = createHmac(alg === "HS512" ? "sha512" : "sha256", SECRET).update(`${h}.${p}`).digest("base64url");
  expect(s).toBe(expected);
  return JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
}

describe.each([["upbit", "HS512", false], ["bithumb", "HS256", true]] as const)("%s private API", (id, alg, timestamp) => {
  it("signs a private GET with the access key, a nonce and the SHA-512 hash of the query", async () => {
    const c = await core(id);
    const env = await c.pipeline.call({ connector: id, method: "GET", path: "/v1/order", params: { uuid: "abc-123" } }, GET);
    expect(env, String(env.error)).toMatchObject({ ok: true, effect: "read" });
    const claims = verify(c.requests.at(-1)!.headers.authorization!, alg);
    expect(claims).toMatchObject({ access_key: ACCESS, query_hash: createHash("sha512").update("uuid=abc-123").digest("hex"), query_hash_alg: "SHA512" });
    expect(typeof claims.nonce).toBe("string");
    expect("timestamp" in claims).toBe(timestamp);
    expect(render(env, {}, c.redactor)).not.toContain(SECRET);
  });

  it("signs a call without params with no query hash", async () => {
    const c = await core(id);
    expect(await tool(c, id, "balance", {})).toMatchObject({ ok: true });
    const claims = verify(c.requests.at(-1)!.headers.authorization!, alg);
    expect(claims.query_hash).toBeUndefined();
  });

  it("sends public quotations unsigned and without keys; a private path without keys is not_configured", async () => {
    const c = await core(id, false);
    expect(await c.pipeline.call({ connector: id, method: "GET", path: "/v1/ticker", params: { markets: "KRW-BTC" } }, GET)).toMatchObject({ ok: true });
    expect(c.requests.at(-1)!.headers.authorization).toBeUndefined();
    expect(await c.pipeline.call({ connector: id, method: "GET", path: "/v1/accounts" }, GET)).toMatchObject({ ok: false, cause: "not_configured" });
  });

  it("ranks every market of the quote currency, in parts, without keys", async () => {
    const all = [...Array.from({ length: 150 }, (_, i) => ({ market: `KRW-C${i}`, korean_name: `코인${i}` })), { market: "BTC-ETH", korean_name: "이더" }];
    const c = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
      respond: (r) => {
        const u = new URL(r.url);
        if (u.pathname === "/v1/market/all") return { status: 200, json: all };
        return { status: 200, json: u.searchParams.get("markets")!.split(",").map((m) => ({ market: m, trade_price: 10, signed_change_rate: m === "KRW-C7" ? -0.1234 : 0.01, acc_trade_price_24h: m === "KRW-C140" ? 900 : 5 })) };
      },
    });
    const top = await tool(c, id, "ranking", { limit: 1 });
    expect(top, String(top.error)).toMatchObject({ ok: true, data: [{ market: "KRW-C140", name: "코인140", value_24h: 900 }] });
    expect(String(top.note)).toContain("1 of all 150 KRW markets"); expect(String(top.note)).toContain(id === "bithumb" ? "since 00:00 Korean time" : "since 09:00 Korean time");
    expect((await tool(c, id, "ranking", { by: "losers", limit: 1 })).data).toMatchObject([{ market: "KRW-C7", change_pct: -12.34 }]);
    expect(String((await tool(c, id, "ranking", { quote: "EUR" })).error)).toContain("KRW, BTC");
  });

  it("refuses withdrawals before anything is sent", async () => {
    const c = await core(id);
    for (const [method, path] of [["POST", "/v1/withdraws/coin"], ["POST", "/v1/withdraws/krw"], ["DELETE", "/v1/withdraws/coin"], ["POST", "/v1/withdraws/../withdraws/krw"]] as const) {
      expect([path, (await c.pipeline.call({ connector: id, method, path, body: method === "POST" ? { currency: "BTC" } : undefined }, SEND)).cause]).toEqual([path, "bad_request"]);
    }
    expect(c.requests).toHaveLength(0);
    // Reading the history is fine.
    expect(await c.pipeline.call({ connector: id, method: "GET", path: "/v1/withdraws", params: { currency: "BTC" } }, GET)).toMatchObject({ ok: true });
  });

  it("a KRW deposit and a deposit address are trades that wait for approval, described with the amount", async () => {
    const c = await core(id);
    expect(await c.pipeline.call({ connector: id, method: "POST", path: "/v1/deposits/krw", body: { amount: "50000", two_factor_type: "kakao" } }, SEND)).toMatchObject({ ok: false, cause: "needs_approval" });
    const a = c.approvals.pending()[0]!;
    expect(a.description).toMatchObject({ kind: "transfer", amount: { value: 50_000, currency: "KRW" } });
    expect(a.description.summary).toMatch(/Deposit 50000 KRW from the registered bank account .*kakao/);
    expect(await c.pipeline.call({ connector: id, method: "POST", path: "/v1/deposits/generate_coin_address", body: { currency: "BTC", net_type: "BTC" } }, SEND)).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(c.approvals.pending()[1]!.description.summary).toMatch(/deposit address for BTC \(BTC\)/);
    expect(c.requests).toHaveLength(0);
  });

  it("an order and a cancel are trades that wait for approval, described with the KRW amount; the body is hashed as a query string", async () => {
    const c = await core(id);
    const env = await tool(c, id, "order", { market: "krw-btc", side: "buy", order_type: "limit", volume: "0.01", price: "100000000" });
    expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
    const a = c.approvals.pending()[0]!;
    expect(a.description).toMatchObject({ kind: "order", amount: { value: 1_000_000, currency: "KRW" } });
    expect(a.description.summary).toMatch(/Buy 0\.01 KRW-BTC at 100000000/);
    expect(await tool(c, id, "cancel", { uuid: "u-1" })).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(c.requests).toHaveLength(0);
    expect(await c.approvals.decide((env.approval as { id: string }).id, "approve", "admin")).toMatchObject({ status: "executed" });
    const sent = c.requests.at(-1)!;
    expect(sent.method).toBe("POST");
    const body = JSON.parse(sent.body!) as Record<string, string>;
    const claims = verify(sent.headers.authorization!, alg);
    expect(claims.query_hash).toBe(createHash("sha512").update(hashInput(Object.entries(body))).digest("hex"));
    expect("identifier" in body).toBe(id === "upbit");
  });
});

describe("upbit pockets and coin lending", () => {
  it("hashes an array of objects as compact JSON, as Upbit's lending docs say", async () => {
    const c = await core("upbit");
    const collaterals = [{ currency: "KRW", amount: "1500000" }, { currency: "ETH", amount: "0.2" }];
    expect(await c.pipeline.call({ connector: "upbit", method: "POST", path: "/v1/lendings/test", body: { borrow_currency: "BTC", borrow_amount: "0.01", collaterals } }, GET)).toMatchObject({ ok: true, effect: "read" });
    const claims = verify(c.requests.at(-1)!.headers.authorization!, "HS512");
    expect(claims.query_hash).toBe(createHash("sha512").update('borrow_currency=BTC&borrow_amount=0.01&collaterals=[{"currency":"KRW","amount":"1500000"},{"currency":"ETH","amount":"0.2"}]').digest("hex"));
  });

  it("order and lending tests are reads: nothing is created", async () => {
    const c = await core("upbit");
    expect(await c.pipeline.call({ connector: "upbit", method: "POST", path: "/v1/orders/test", body: { market: "KRW-BTC", side: "bid", ord_type: "price", price: "5000" } }, GET)).toMatchObject({ ok: true, effect: "read" });
  });

  it("pockets: the list, or one sub-pocket's assets", async () => {
    const c = await core("upbit");
    expect(await tool(c, "upbit", "pockets", {})).toMatchObject({ ok: true });
    expect(c.requests.at(-1)!.url.pathname).toBe("/v1/pockets");
    expect(await tool(c, "upbit", "pockets", { uuid: "p-1" })).toMatchObject({ ok: true });
    expect(c.requests.at(-1)!.url.pathname + c.requests.at(-1)!.url.search).toBe("/v1/pockets/assets?uuid=p-1");
  });

  it("a pocket transfer is a trade described with the amount; with from it uses the main pocket's universal transfer", async () => {
    const c = await core("upbit");
    expect(await tool(c, "upbit", "pocket_transfer", { from: "main", to: "p-2", currency: "KRW", amount: "10000" })).toMatchObject({ ok: false, cause: "needs_approval" });
    const a = c.approvals.pending()[0]!;
    expect(a.description).toMatchObject({ kind: "transfer", amount: { value: 10_000, currency: "KRW" } });
    expect(a.description.summary).toMatch(/Move 10000 KRW from pocket main to pocket p-2/);
    expect(await tool(c, "upbit", "pocket_transfer", { to: "p-3", currency: "BTC", amount: "0.1" })).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(c.approvals.pending()[1]!.description.summary).toMatch(/Move 0\.1 BTC from this pocket to pocket p-3/);
    expect(c.requests).toHaveLength(0);
  });

  it("lending: reads go out at once; a borrow is a trade with an identifier to look it up by", async () => {
    const c = await core("upbit");
    expect(await tool(c, "upbit", "lendings", { view: "chance" })).toMatchObject({ ok: true });
    expect(c.requests.at(-1)!.url.pathname).toBe("/v1/lendings/chance");
    expect(await tool(c, "upbit", "lendings", { view: "request", identifier: "x1" })).toMatchObject({ ok: true });
    expect(c.requests.at(-1)!.url.search).toBe("?identifier=x1");
    const n = c.requests.length;
    const env = await tool(c, "upbit", "lending", { action: "borrow", borrow_currency: "BTC", borrow_amount: "0.01", collaterals: [{ currency: "KRW", amount: "1500000" }] });
    expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
    const a = c.approvals.pending()[0]!;
    expect(a.description.summary).toMatch(/Borrow 0\.01 BTC against 1500000 KRW/);
    expect(c.requests).toHaveLength(n);
    expect(await tool(c, "upbit", "lending", { action: "repay", uuid: "L-1", repayment_mode: "full" })).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(c.approvals.pending()[1]!.description.summary).toMatch(/Repay lending L-1 in full/);
    expect(await tool(c, "upbit", "lending", { action: "borrow", borrow_currency: "BTC", borrow_amount: "0.01" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("bithumb has no pocket or lending tools", async () => {
    const c = await core("bithumb");
    const tools = Object.keys(c.registry.get("bithumb")!.module.tools!);
    expect(tools).not.toContain("pockets");
    expect(tools).not.toContain("lending");
  });
});


describe.each(["upbit", "bithumb"] as const)("%s key expiry from the provider", (id) => {
  const LIST = [
    { access_key: "someOtherKey000000000000000000", expire_at: "2027-01-01T10:00:00+09:00" },
    { access_key: ACCESS, expire_at: "2027-11-05T16:20:25+09:00" },
  ];
  const withList = (list: unknown) => testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: keys(id), config: "timezone: Asia/Seoul\n",
    respond: (r) => (r.url.pathname === "/v1/api_keys" ? { status: 200, json: list } : { status: 200, json: [] }),
  });

  it("reads the date of this profile's own access key from the provider's key list", async () => {
    const c = await withList(LIST);
    const ctx = c.pipeline.context(id, undefined, { tool: "key_expiry", session: TEST_SESSION, mode: "get" });
    expect(await c.registry.get(id)!.module.keyExpiry!(ctx)).toBe("2027-11-05");
    expect(c.requests.at(-1)!.url.pathname).toBe("/v1/api_keys");
  });

  it("a key that ends at midnight works until the day before", async () => {
    const c = await withList([{ access_key: ACCESS, expire_at: "2027-12-12T00:00:00+09:00" }]);
    const ctx = c.pipeline.context(id, undefined, { tool: "key_expiry", session: TEST_SESSION, mode: "get" });
    expect(await c.registry.get(id)!.module.keyExpiry!(ctx)).toBe("2027-12-11");
  });

  it("the date is the provider's own, whatever the configured time zone", async () => {
    const c = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: keys(id), config: "timezone: UTC\n",
      respond: (r) => (r.url.pathname === "/v1/api_keys" ? { status: 200, json: [{ access_key: ACCESS, expire_at: "2027-12-12T07:20:41+09:00" }] } : { status: 200, json: [] }),
    });
    const ctx = c.pipeline.context(id, undefined, { tool: "key_expiry", session: TEST_SESSION, mode: "get" });
    expect(await c.registry.get(id)!.module.keyExpiry!(ctx)).toBe("2027-12-12");
  });

  it("a key the list does not hold gives no date", async () => {
    const c = await withList([LIST[0]]);
    const ctx = c.pipeline.context(id, undefined, { tool: "key_expiry", session: TEST_SESSION, mode: "get" });
    expect(await c.registry.get(id)!.module.keyExpiry!(ctx)).toBeUndefined();
  });

  it("fillKeyExpiry stores the date once and reports it", async () => {
    const c = await withList(LIST);
    expect(await fillKeyExpiry(c, id, "default")).toEqual({ date: "2027-11-05", stored: true });
    expect(c.vault.resolveField(id, "default", "key_expires")?.value).toBe("2027-11-05");
    expect(await fillKeyExpiry(c, id, "default")).toEqual({ date: "2027-11-05", stored: false });
  });
});

describe("fillKeyExpiry on a connector without a key list", () => {
  it("does nothing", async () => {
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "fred.default.api_key": "abcdef0123456789abcdef0123456789" } });
    expect(await fillKeyExpiry(c, "fred", "default")).toBeUndefined();
    expect(c.requests).toHaveLength(0);
  });
});

describe("keys saved without a date get the provider's date", () => {
  it("secret_set of an upbit key fills key_expires in the background", async () => {
    const c = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "upbit.default.secret_key": SECRET }, config: "timezone: Asia/Seoul\n",
      respond: (r) => (r.url.pathname === "/v1/api_keys" ? { status: 200, json: [{ access_key: ACCESS, expire_at: "2027-11-05T16:20:25+09:00" }] } : undefined),
    });
    const { secretSetTool } = await import("../../src/mcp/tools/secret-set.js");
    const env = await secretSetTool(c).handler({ connector: "upbit", field: "access_key", value: ACCESS }, { session: { info: TEST_SESSION }, meta: {} } as never);
    expect(env).toMatchObject({ ok: true });
    await waitFor(() => c.vault.resolveField("upbit", "default", "key_expires")?.value === "2027-11-05");
  });
});
