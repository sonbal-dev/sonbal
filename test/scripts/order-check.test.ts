// The host guard and the order planning of scripts/order-check.mjs. The script itself is never run here: it is run by the
// user, against a testnet or paper-trading account only.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const path = resolve(import.meta.dirname, "../../scripts/order-check.mjs");
// A variable specifier: the .mjs file has no type declarations.
const lib = (await import(pathToFileURL(path).href)) as {
  hostAllowed(endpoint: unknown, mode: string): boolean;
  endpointHost(endpoint: unknown): string | undefined;
  assertProfile(mode: string, account: unknown): void;
  checkEnvelope(env: unknown, mode: string, o?: { write?: boolean }): void;
  AbortCheck: new (m: string) => Error;
  krxTick(price: number): number;
  planBinance(last: number): { price: string; quantity: string } | undefined;
  scrub(s: unknown): string;
  checkDescribe(data: unknown, mode: string): { ok: boolean; reason?: string };
  planKis(last: number, lowerLimit?: number): { price: number; quantity: number } | undefined;
};

describe("order-check host guard", () => {
  it("accepts only the test hosts of the chosen mode", () => {
    for (const e of [
      "POST https://demo-fapi.binance.com/fapi/v1/order", "GET https://testnet.binance.vision/api/v3/order", "DELETE https://demo-dapi.binance.com/dapi/v1/order",
    ]) expect(lib.hostAllowed(e, "binance-testnet"), e).toBe(true);
    expect(lib.hostAllowed("POST https://openapivts.koreainvestment.com:29443/uapi/domestic-stock/v1/trading/order-cash", "kis-paper")).toBe(true);
  });

  it("refuses live hosts, look-alikes, other modes' hosts and anything unreadable", () => {
    for (const e of [
      "POST https://fapi.binance.com/fapi/v1/order", "POST https://api.binance.com/api/v3/order", "POST https://papi.binance.com/papi/v1/um/order",
      "POST https://demo-fapi.binance.com.evil.example/fapi/v1/order", "POST https://evil.example/demo-fapi.binance.com/fapi/v1/order",
      "POST http://demo-fapi.binance.com/fapi/v1/order", "POST https://openapi.koreainvestment.com:9443/uapi/domestic-stock/v1/trading/order-cash",
      "POST https://openapivts.koreainvestment.com:29443/x", "", "POST", undefined, null, 42,
    ]) expect(lib.hostAllowed(e, "binance-testnet"), String(e)).toBe(false);
    expect(lib.hostAllowed("POST https://openapi.koreainvestment.com:9443/uapi/domestic-stock/v1/trading/order-cash", "kis-paper")).toBe(false);
    expect(lib.hostAllowed("POST https://demo-fapi.binance.com/fapi/v1/order", "kis-paper")).toBe(false);
    expect(lib.hostAllowed("POST https://demo-fapi.binance.com/fapi/v1/order", "no-such-mode")).toBe(false);
  });

  it("refuses a host hidden in the userinfo part of the URL", () => {
    expect(lib.hostAllowed("POST https://demo-fapi.binance.com@evil.example/x", "binance-testnet")).toBe(false);
    expect(lib.hostAllowed("POST https://openapivts.koreainvestment.com:29443@evil.example/x", "kis-paper")).toBe(false);
    expect(lib.endpointHost("POST https://demo-fapi.binance.com@evil.example/x")).toBe("evil.example");
  });

  it("reads the host from the endpoint text", () => {
    expect(lib.endpointHost("POST https://openapivts.koreainvestment.com:29443/uapi/x")).toBe("openapivts.koreainvestment.com");
    expect(lib.endpointHost("https://Demo-FAPI.binance.com/x")).toBe("demo-fapi.binance.com");
    expect(lib.endpointHost("no url here")).toBeUndefined();
  });

  it("only the test profile of the mode passes", () => {
    expect(() => lib.assertProfile("binance-testnet", "testnet")).not.toThrow();
    expect(() => lib.assertProfile("kis-paper", "paper")).not.toThrow();
    for (const [m, a] of [["binance-testnet", undefined], ["binance-testnet", "main"], ["binance-testnet", "paper"], ["kis-paper", "testnet"], ["kis-paper", "stock"], ["nope", "paper"]] as const) {
      expect(() => lib.assertProfile(m, a), `${m} ${a}`).toThrow(lib.AbortCheck);
    }
  });

  it("aborts on an envelope whose endpoint is a live host, even a failed one", () => {
    const live = "POST https://fapi.binance.com/fapi/v1/order";
    expect(() => lib.checkEnvelope({ ok: true, effect: "write", endpoint: live }, "binance-testnet", { write: true })).toThrow(lib.AbortCheck);
    expect(() => lib.checkEnvelope({ ok: false, cause: "needs_approval", endpoint: live }, "binance-testnet", { write: true })).toThrow(lib.AbortCheck);
    expect(() => lib.checkEnvelope({ ok: true, effect: "read", endpoint: "GET https://openapi.koreainvestment.com:9443/x" }, "kis-paper")).toThrow(lib.AbortCheck);
    // a success with no endpoint cannot be verified
    expect(() => lib.checkEnvelope({ ok: true, effect: "write" }, "binance-testnet", { write: true })).toThrow(lib.AbortCheck);
    expect(() => lib.checkEnvelope(null, "binance-testnet")).toThrow(lib.AbortCheck);
  });

  it("aborts when an order or cancel was classified as a trade or not as a write", () => {
    const ok = "POST https://demo-fapi.binance.com/fapi/v1/order";
    expect(() => lib.checkEnvelope({ ok: false, cause: "needs_approval", effect: "trade", endpoint: ok }, "binance-testnet", { write: true })).toThrow(lib.AbortCheck);
    expect(() => lib.checkEnvelope({ ok: true, effect: "read", endpoint: ok }, "binance-testnet", { write: true })).toThrow(lib.AbortCheck);
  });

  it("lets a good answer and a failure before any request through", () => {
    const ok = "POST https://demo-fapi.binance.com/fapi/v1/order";
    expect(() => lib.checkEnvelope({ ok: true, effect: "write", endpoint: ok }, "binance-testnet", { write: true })).not.toThrow();
    expect(() => lib.checkEnvelope({ ok: true, effect: "read", endpoint: "GET https://demo-fapi.binance.com/fapi/v1/ticker/24hr" }, "binance-testnet")).not.toThrow();
    expect(() => lib.checkEnvelope({ ok: false, cause: "not_configured" }, "binance-testnet", { write: true })).not.toThrow();
  });
});

const BINANCE_DESCRIBE = {
  trust: "builtin", overrides_builtin: false,
  hosts: { api: "https://api.binance.com", fapi: "https://fapi.binance.com", testnet_api: "https://testnet.binance.vision", demo_fapi: "https://demo-fapi.binance.com", demo_dapi: "https://demo-dapi.binance.com" },
  profiles: [{ name: "testnet", host: "demo_fapi" }],
};
const KIS_DESCRIBE = {
  trust: "builtin", overrides_builtin: false,
  hosts: { real: "https://openapi.koreainvestment.com:9443", paper: "https://openapivts.koreainvestment.com:29443" },
  profiles: [{ name: "paper", host: "paper" }],
};

describe("order-check pre-send cross-check of describe", () => {
  it("passes the built-in definitions whose test profile points at a test host", () => {
    expect(lib.checkDescribe(BINANCE_DESCRIBE, "binance-testnet")).toEqual({ ok: true });
    expect(lib.checkDescribe(KIS_DESCRIBE, "kis-paper")).toEqual({ ok: true });
  });

  it("refuses a user definition and an override of the built-in one", () => {
    expect(lib.checkDescribe({ ...BINANCE_DESCRIBE, trust: "user" }, "binance-testnet").ok).toBe(false);
    expect(lib.checkDescribe({ ...BINANCE_DESCRIBE, overrides_builtin: true }, "binance-testnet").ok).toBe(false);
    expect(lib.checkDescribe({ ...KIS_DESCRIBE, trust: undefined }, "kis-paper").ok).toBe(false);
    expect(lib.checkDescribe({ ...KIS_DESCRIBE, overrides_builtin: true }, "kis-paper").ok).toBe(false);
  });

  it("refuses a test profile that points at a live host", () => {
    const liveBinance = { ...BINANCE_DESCRIBE, profiles: [{ name: "testnet", host: "fapi" }] };
    expect(lib.checkDescribe(liveBinance, "binance-testnet").ok).toBe(false);
    const livePaper = { ...KIS_DESCRIBE, profiles: [{ name: "paper", host: "real" }] };
    expect(lib.checkDescribe(livePaper, "kis-paper").ok).toBe(false);
    // the host key itself is redefined to a live address
    const redefined = { ...KIS_DESCRIBE, hosts: { ...KIS_DESCRIBE.hosts, paper: "https://openapi.koreainvestment.com:9443" } };
    expect(lib.checkDescribe(redefined, "kis-paper").ok).toBe(false);
  });

  it("refuses a missing profile, a profile without a host, and a missing host entry", () => {
    expect(lib.checkDescribe({ ...BINANCE_DESCRIBE, profiles: [] }, "binance-testnet").ok).toBe(false);
    expect(lib.checkDescribe({ ...BINANCE_DESCRIBE, profiles: [{ name: "testnet" }] }, "binance-testnet").ok).toBe(false);
    expect(lib.checkDescribe({ ...KIS_DESCRIBE, profiles: [{ name: "other", host: "paper" }] }, "kis-paper").ok).toBe(false);
    expect(lib.checkDescribe({ ...KIS_DESCRIBE, hosts: {} }, "kis-paper").ok).toBe(false);
    expect(lib.checkDescribe(null, "kis-paper").ok).toBe(false);
  });

  it("refuses when the market used (um) does not map to demo_fapi", () => {
    const remapped = { ...BINANCE_DESCRIBE, profiles: [{ name: "testnet", host: "testnet_api" }] };   // a test host, but not the um one
    expect(lib.checkDescribe(remapped, "binance-testnet").ok).toBe(false);
    const demoLive = { ...BINANCE_DESCRIBE, hosts: { ...BINANCE_DESCRIBE.hosts, demo_fapi: "https://fapi.binance.com" } };
    expect(lib.checkDescribe(demoLive, "binance-testnet").ok).toBe(false);
  });
});

describe("order-check planning", () => {
  it("KRX tick sizes", () => {
    expect([1999, 2000, 4999, 5000, 19999, 20000, 49999, 50000, 199999, 200000, 499999, 500000].map(lib.krxTick)).toEqual([1, 5, 5, 10, 10, 50, 50, 100, 100, 500, 500, 1000]);
  });

  it("a KIS plan is one share at about 75%, on the tick and never below it", () => {
    expect(lib.planKis(70000)).toEqual({ price: 52500, quantity: 1 });
    // 75% of 70100 is 52575: rounded up to the 100 tick, not down to 52500
    expect(lib.planKis(70100)).toEqual({ price: 52600, quantity: 1 });
    expect(lib.planKis(1000)).toEqual({ price: 750, quantity: 1 });
  });

  it("a KIS plan is raised to the day's lower price limit when the quote has one", () => {
    expect(lib.planKis(70000, 49000)).toEqual({ price: 52500, quantity: 1 });   // 75% is already above the limit
    expect(lib.planKis(70000, 60000)).toEqual({ price: 60000, quantity: 1 });   // the limit is above 75%
    for (const v of [undefined, NaN, 0, -5]) expect(lib.planKis(70000, v), String(v)).toEqual({ price: 52500, quantity: 1 });
  });

  it("a KIS plan with no usable price is undefined", () => {
    for (const v of [0, -1, NaN, Infinity]) expect(lib.planKis(v)).toBeUndefined();
  });

  it("a Binance plan is a price near half, on the 0.1 tick, with a notional of at least 100", () => {
    const p = lib.planBinance(60000)!;
    expect(p.price).toBe("30000.0");
    expect(Number(p.quantity) * Number(p.price)).toBeGreaterThanOrEqual(100);
    expect(p.quantity).toMatch(/^\d+\.\d{3}$/);
    expect(lib.planBinance(NaN)).toBeUndefined();
  });

  it("a pending-approval abort tells the user to reject it in the admin page", () => {
    expect(() => lib.checkEnvelope({ ok: false, cause: "needs_approval", effect: "trade", endpoint: "POST https://demo-fapi.binance.com/fapi/v1/order" }, "binance-testnet", { write: true }))
      .toThrow(/reject it in the admin page/);
  });

  it("scrub masks client order ids but not ordinary words", () => {
    expect(lib.scrub("client order id ap7f3k2x9 and tn1a2b3c4d, approval pending")).toBe("client order id # and #, approval pending");
  });

  it("scrub masks long digit runs", () => {
    expect(lib.scrub("order 1234567890 at 30000.5 failed")).toBe("order # at #.5 failed");
  });
});
