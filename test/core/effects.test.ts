import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import type { ConnectorDef } from "../../src/connectors/schema.js";
import { EffectIndex, localOrigins, originOf, resolveHost, stricter } from "../../src/core/effects.js";
import type { QueryPairs } from "../../src/core/types.js";

function def(p: Partial<ConnectorDef> & { id: string }): ConnectorDef {
  return { [BRAND.formatKey]: 1, kind: "http", title: p.id, hosts: {}, ...p } as ConnectorDef;
}
function index(items: Array<ConnectorDef | [ConnectorDef, boolean]>): EffectIndex {
  const ix = new EffectIndex();
  ix.rebuild(items.map((i) => (Array.isArray(i) ? { def: i[0], builtin: i[1] } : { def: i, builtin: false })));
  return ix;
}
const q = (method: string, path: string, origin = "https://x.test") => ({ origin, method, path });
const plain = def({ id: "plain", hosts: { default: "https://x.test" } });
const FAPI = "https://fapi.binance.com";
const builtinBinance = def({ id: "binance", hosts: { fapi: "https://fapi.binance.com" }, money: true,
  effects: [{ match: { method: "POST", path: "/fapi/v1/order" }, effect: "trade" }] });

describe("EffectIndex", () => {
  it("defaults by method", () => {
    const ix = index([plain]);
    expect(ix.classify(q("GET", "/x")).effect).toBe("read");
    expect(ix.classify(q("HEAD", "/x")).effect).toBe("read");
    expect(ix.classify(q("POST", "/x")).effect).toBe("write");
  });
  it("money hosts make unmatched writes trades", () => {
    expect(index([[builtinBinance, true]]).classify(q("DELETE", "/fapi/v1/allOpenOrders", FAPI)).effect).toBe("trade");
    expect(index([[builtinBinance, true]]).isMoney(FAPI)).toBe(true);
    expect(index([plain]).isMoney("https://x.test")).toBe(false);
  });
  it("an explicit read rule allows POST-as-read", () => {
    const d = def({ id: "x", hosts: { default: "https://x.test" }, effects: [{ match: { method: "POST", path: "/info" }, effect: "read" }] });
    expect(index([d]).classify(q("POST", "/info")).effect).toBe("read");
  });
  it("user definition cannot lower a built-in trade", () => {
    const user = def({ id: "mine", hosts: { default: "https://fapi.binance.com" }, effects: [{ match: { path: "/fapi/*" }, effect: "read" }] });
    const overriding = def({ ...builtinBinance, effects: [{ match: { path: "*" }, effect: "read" }], money: false });
    const r = index([[builtinBinance, true], [user, false], [overriding, false]]).classify(q("POST", "/fapi/v1/order", FAPI));
    expect(r.effect).toBe("trade");
    expect(r.by).toBe("binance");
  });
  it("matches header and param values", () => {
    const ix = index([def({ id: "k", hosts: { default: "https://x.test" }, effects: [{ match: { header: { tr_id: "TTTC0802U" } }, effect: "trade" },
      { match: { param: { side: "BUY" } }, effect: "trade" }] })]);
    expect(ix.classify({ ...q("POST", "/o"), headers: { TR_ID: "TTTC0802U" } }).effect).toBe("trade");
    expect(ix.classify({ ...q("POST", "/o"), headers: { tr_id: "OTHER" } }).effect).toBe("write");
    expect(ix.classify({ ...q("POST", "/o"), params: [["side", "BUY"]] as QueryPairs }).effect).toBe("trade");
  });
  it("matches methods case-insensitively, wildcards across slashes, and tools", () => {
    const ix = index([def({ id: "m", hosts: { default: "https://x.test" }, effects: [
      { match: { method: "post|put", path: "/a/*/c" }, effect: "trade" }, { match: { tool: "buy" }, effect: "trade" }] })]);
    expect(ix.classify(q("PUT", "/a/b/d/c")).effect).toBe("trade");
    expect(ix.classify(q("PUT", "/a/b/d")).effect).toBe("write");
    expect(ix.classify({ ...q("GET", "/z"), tool: "buy" }).effect).toBe("trade");
    expect(ix.classify({ ...q("GET", "/z"), tool: "sell" }).effect).toBe("read");
  });
  it("testnet host declared write stays write, reads stay read", () => {
    const ix = index([[def({ id: "t", hosts: { real: "https://real.test", test: "https://test.test" }, money: true,
      effects: [{ match: { host: "test", method: "POST|PUT|PATCH|DELETE" }, effect: "write" }] }), true]]);
    expect(ix.classify(q("POST", "/o", "https://test.test")).effect).toBe("write");
    expect(ix.classify(q("GET", "/o", "https://test.test")).effect).toBe("read");
    expect(ix.classify(q("POST", "/o", "https://real.test")).effect).toBe("trade");
  });
});

describe("normalisation", () => {
  it("dotted, upper-case and default-port origins still hit the built-in floor", () => {
    const user = def({ id: "mine", hosts: { default: "https://fapi.binance.com." } });
    const ix = index([[builtinBinance, true]]);
    for (const o of ["HTTPS://FAPI.BINANCE.COM:443", "https://fapi.binance.com."]) expect(ix.classify(q("POST", "/fapi/v1/order", o)).effect).toBe("trade");
    expect(index([[builtinBinance, true], [user, false]]).classify(q("POST", "/fapi/v1/order", "https://fapi.binance.com.")).effect).toBe("trade");
    expect(index([[builtinBinance, true], [user, false]]).classify(q("POST", "/x", "https://fapi.binance.com")).effect).toBe("trade");
  });
  it("paths are normalised before matching; * matches every method", () => {
    const ix = index([def({ id: "p", hosts: { default: "https://x.test" }, effects: [
      { match: { path: "/exchange" }, effect: "trade" }, { match: { method: "*", path: "/any" }, effect: "trade" }] })]);
    expect(ix.classify(q("GET", "/info/%2e%2e/exchange")).effect).toBe("trade");
    expect(ix.classify(q("GET", "/exchange?x=1")).effect).toBe("trade");
    expect(ix.classify(q("PATCH", "/any")).effect).toBe("trade");
  });
  it("profile lookup ignores inherited keys", () => {
    const d = def({ id: "r", hosts: { default: "https://a.test" } });
    expect(resolveHost(d, "/x", "constructor").hostKey).toBe("default");
  });
});

describe("stricter", () => {
  it("orders trade > write > read", () => {
    expect(stricter("read", "write")).toBe("write");
    expect(stricter("trade", "write")).toBe("trade");
    expect(stricter("read", "read")).toBe("read");
  });
});

describe("resolveHost", () => {
  it("honours profile, routes and default", () => {
    const d = def({ id: "r", hosts: { api: "https://api.test", papi: "https://papi.test", paper: "https://paper.test" },
      routes: [{ prefix: "/papi/", host: "papi" }], profiles: { paper: { host: "paper" } } });
    expect(resolveHost(d, "/papi/v1/x")).toEqual({ hostKey: "papi", origin: "https://papi.test" });
    expect(resolveHost(d, "/papi/v1/x", "paper").hostKey).toBe("paper");
    expect(() => resolveHost(d, "/other")).toThrow(expect.objectContaining({ cause: "bad_request" }));
  });
  it("falls back to default, then the only host", () => {
    expect(resolveHost(def({ id: "a", hosts: { default: "https://a.test/", b: "https://b.test" } }), "/x").hostKey).toBe("default");
    expect(resolveHost(def({ id: "a", hosts: { only: "https://a.test" } }), "/x")).toEqual({ hostKey: "only", origin: "https://a.test" });
  });
});

describe("EffectIndex: overridden built-ins", () => {
  const builtin = def({ id: "quotes", hosts: { default: "https://api.quotes.test", paper: "https://paper.quotes.test" }, money: true,
    effects: [{ match: { method: "POST", path: "/v1/search" }, effect: "read" }, { match: { host: "paper", method: "POST" }, effect: "write" }] });
  const mirror = def({ id: "quotes", hosts: { default: "https://mirror.test", paper: "https://paper.mirror.test" } });
  const other = def({ id: "other", hosts: { default: "https://mirror.test" } });
  const ix = index([[builtin, true], [mirror, false], [other, false]]);
  const MIRROR = "https://mirror.test";

  it("the built-in's money and effect rules apply by path to requests of that id on any origin", () => {
    expect(ix.classify({ ...q("POST", "/v1/orders", MIRROR), connector: "quotes" }).effect).toBe("trade");
    expect(ix.classify({ ...q("POST", "/v1/search", MIRROR), connector: "quotes" }).effect).toBe("read");
    expect(ix.classify({ ...q("GET", "/v1/q", MIRROR), connector: "quotes" }).effect).toBe("read");
    // a host-bound rule follows the host key of the overriding definition
    expect(ix.classify({ ...q("POST", "/v1/orders", "https://paper.mirror.test"), connector: "quotes" }).effect).toBe("write");
  });

  it("other connectors on the same origin are not affected", () => {
    expect(ix.classify({ ...q("POST", "/v1/orders", MIRROR), connector: "other" }).effect).toBe("write");
    expect(ix.classify(q("POST", "/v1/orders", MIRROR)).effect).toBe("write");
  });

  it("strictest wins between the overriding definition and the built-in floor", () => {
    const strict = def({ id: "quotes", hosts: { default: MIRROR }, effects: [{ match: { method: "POST", path: "/v1/search" }, effect: "trade" }] });
    expect(index([[builtin, true], [strict, false]]).classify({ ...q("POST", "/v1/search", MIRROR), connector: "quotes" }).effect).toBe("trade");
  });
});

describe("localOrigins", () => {
  it("matches a request URL by originOf, including the default ports and 0.0.0.0", () => {
    const o80 = localOrigins(80);
    for (const url of ["http://127.0.0.1/x", "http://localhost:80/x", "http://0.0.0.0:80/x", "http://[::1]/x"]) expect(o80.has(originOf(url)), url).toBe(true);
    const o443 = localOrigins(443);
    expect(o443.has(originOf("https://localhost:443/x"))).toBe(true);
    expect(o443.has(originOf("https://127.0.0.1/x"))).toBe(true);
    const o = localOrigins(7662);
    for (const url of ["http://127.0.0.1:7662/", "http://LOCALHOST:7662/a", "http://0.0.0.0:7662/", "http://[::ffff:7f00:1]:7662/"]) expect(o.has(originOf(url)), url).toBe(true);
    expect(o.has(originOf("http://127.0.0.1:7663/"))).toBe(false);
    expect(o.has(originOf("http://127.0.0.1/"))).toBe(false);
    expect(o.has(originOf("https://example.com:7662/"))).toBe(false);
  });
});
