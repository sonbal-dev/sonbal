// OKX, Bybit and Gate private APIs: each request is signed as the provider's docs say (checked here with Node's own
// HMAC), public paths go out unsigned, keys never show, and orders are trades that wait for approval.
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { render } from "../../src/core/envelope.js";
import { GET, REPO_CONNECTORS, SEND, testCore } from "../helpers/test-core.js";

const KEY = "fakeExchangeApiKey0123";
const SECRET = "fakeExchangeSecret0123456789";
const PASS = "fakePassphrase01";
const keys = (id: string) => ({
  [`${id}.default.api_key`]: KEY, [`${id}.default.api_secret`]: SECRET, ...(id === "okx" ? { [`${id}.default.passphrase`]: PASS } : {}),
});
const core = (id: string, withKeys = true) => testCore({
  builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...(withKeys ? { secrets: keys(id) } : {}),
  respond: () => ({ status: 200, json: id === "okx" ? { code: "0", data: [] } : id === "bybit" ? { retCode: 0, result: { list: [] } } : [] }),
});
const h = (headers: Record<string, string>, name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

describe("OKX v5 signing", () => {
  it("signs base64 HMAC-SHA256 over timestamp + method + path?query + body, with the passphrase", async () => {
    const c = await core("okx");
    const env = await c.pipeline.call({ connector: "okx", method: "GET", path: "/api/v5/account/balance", params: { ccy: "BTC" } }, GET);
    expect(env, String(env.error)).toMatchObject({ ok: true, effect: "read" });
    const r = c.requests.at(-1)!;
    const ts = h(r.headers, "OK-ACCESS-TIMESTAMP")!;
    expect(ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(h(r.headers, "OK-ACCESS-SIGN")).toBe(createHmac("sha256", SECRET).update(`${ts}GET/api/v5/account/balance?ccy=BTC`).digest("base64"));
    expect(h(r.headers, "OK-ACCESS-KEY")).toBe(KEY);
    expect(h(r.headers, "OK-ACCESS-PASSPHRASE")).toBe(PASS);
    for (const v of [KEY, SECRET, PASS]) expect(render(env, {}, c.redactor)).not.toContain(v);
  });

  it("sends public market paths unsigned, without keys", async () => {
    const c = await core("okx", false);
    const env = await c.pipeline.call({ connector: "okx", method: "GET", path: "/api/v5/market/ticker", params: { instId: "BTC-USDT" } }, GET);
    expect(env.ok).toBe(true);
    expect(h(c.requests.at(-1)!.headers, "OK-ACCESS-SIGN")).toBeUndefined();
  });

  it("refuses a private path without keys, naming the missing fields", async () => {
    const c = await core("okx", false);
    const env = await c.pipeline.call({ connector: "okx", method: "GET", path: "/api/v5/account/balance" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" });
    expect(String(env.error)).toMatch(/passphrase/);
    expect(c.requests.length).toBe(0);
  });

  it("an order is a trade that waits for approval; the body is in the signature", async () => {
    const c = await core("okx");
    const env = await c.pipeline.call({ connector: "okx", method: "POST", path: "/api/v5/trade/order", body: { instId: "BTC-USDT", tdMode: "cash", side: "buy", ordType: "limit", px: "1", sz: "0.001" } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(c.requests.length).toBe(0);
    expect(await c.approvals.decide((env.approval as { id: string }).id, "approve", "admin")).toMatchObject({ status: "executed" });
    const sent = c.requests.at(-1)!;
    const ts = h(sent.headers, "OK-ACCESS-TIMESTAMP")!;
    expect(h(sent.headers, "OK-ACCESS-SIGN")).toBe(createHmac("sha256", SECRET).update(`${ts}POST/api/v5/trade/order${sent.body}`).digest("base64"));
    expect(JSON.parse(sent.body!)).toMatchObject({ instId: "BTC-USDT", sz: "0.001" });
  });
});

describe("Bybit v5 signing", () => {
  it("signs hex HMAC-SHA256 over timestamp + key + recvWindow + query for a GET", async () => {
    const c = await core("bybit");
    const env = await c.pipeline.call({ connector: "bybit", method: "GET", path: "/v5/account/wallet-balance", params: { accountType: "UNIFIED" } }, GET);
    expect(env, String(env.error)).toMatchObject({ ok: true, effect: "read" });
    const r = c.requests.at(-1)!;
    const ts = h(r.headers, "X-BAPI-TIMESTAMP")!;
    expect(h(r.headers, "X-BAPI-SIGN")).toBe(createHmac("sha256", SECRET).update(`${ts}${KEY}5000accountType=UNIFIED`).digest("hex"));
    expect(r.url.search).toBe("?accountType=UNIFIED");
    expect(render(env, {}, c.redactor)).not.toContain(SECRET);
  });

  it("an order is a trade that waits for approval", async () => {
    const c = await core("bybit");
    const env = await c.pipeline.call({ connector: "bybit", method: "POST", path: "/v5/order/create", body: { category: "linear", symbol: "BTCUSDT", side: "Buy", orderType: "Limit", qty: "0.001", price: "1" } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
  });
});

describe("Gate v4 signing", () => {
  it("signs hex HMAC-SHA512 over method, path, query, SHA-512 of the body and the timestamp", async () => {
    const c = await core("gateio");
    const env = await c.pipeline.call({ connector: "gateio", method: "GET", path: "/api/v4/wallet/total_balance", params: { currency: "USDT" } }, GET);
    expect(env, String(env.error)).toMatchObject({ ok: true, effect: "read" });
    const r = c.requests.at(-1)!;
    const ts = h(r.headers, "Timestamp")!;
    const empty = createHash("sha512").update("").digest("hex");
    expect(h(r.headers, "SIGN")).toBe(createHmac("sha512", SECRET).update(`GET\n/api/v4/wallet/total_balance\ncurrency=USDT\n${empty}\n${ts}`).digest("hex"));
    expect(h(r.headers, "KEY")).toBe(KEY);
  });

  it("public tickers go out unsigned; a spot order is a trade", async () => {
    const c = await core("gateio");
    await c.pipeline.call({ connector: "gateio", method: "GET", path: "/api/v4/spot/tickers", params: { currency_pair: "BTC_USDT" } }, GET);
    expect(h(c.requests.at(-1)!.headers, "SIGN")).toBeUndefined();
    const env = await c.pipeline.call({ connector: "gateio", method: "POST", path: "/api/v4/spot/orders", body: { currency_pair: "BTC_USDT", side: "buy", amount: "0.001", price: "1" } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
  });
});
