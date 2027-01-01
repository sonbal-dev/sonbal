import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { render } from "../../src/core/envelope.js";
import { GET, readAll, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";
import { chartRows } from "../../connectors/coingecko/index.js";

const KEY = "fakeCgProApiKey0000001";
const cg = (secrets: Record<string, string> = {}, user?: Record<string, string>) =>
  testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets, ...(user ? { user } : {}) });
const ping = (core: Awaited<ReturnType<typeof cg>>) => core.pipeline.call({ connector: "coingecko", method: "GET", path: "/api/v3/ping" }, GET);
const headerNames = (h: Record<string, string>) => Object.keys(h).map((k) => k.toLowerCase());

describe("coingecko plan", () => {
  it("declares plan as an optional, non-secret field with the COINGECKO_PLAN env", async () => {
    const c = await cg();
    expect(c.registry.get("coingecko")!.def.credentials!.plan).toMatchObject({ secret: false, required: false, env: ["COINGECKO_PLAN"] });
    expect(c.registry.get("coingecko")!.def.hosts).toEqual({ default: "https://api.coingecko.com", pro: "https://pro-api.coingecko.com" });
  });

  it("plan pro with a key: pro host, x-cg-pro-api-key header, never the demo header", async () => {
    const c = await cg({ "coingecko.default.api_key": KEY, "coingecko.default.plan": "pro" });
    const env = await ping(c);
    expect(env.ok).toBe(true);
    const r = c.requests[0]!;
    expect(r.url.host).toBe("pro-api.coingecko.com");
    expect(r.url.pathname).toBe("/api/v3/ping");
    expect(r.headers["x-cg-pro-api-key"] ?? r.headers["X-Cg-Pro-Api-Key"]).toBe(KEY);
    expect(headerNames(r.headers)).not.toContain("x-cg-demo-api-key");
  });

  it("the pro key never appears in the answer, the log or anything stored", async () => {
    const c = await cg({ "coingecko.default.api_key": KEY, "coingecko.default.plan": "pro" });
    const env = await ping(c);                       // the fake echoes the request headers back
    expect(JSON.stringify(c.requests[0]!.headers)).toContain(KEY);   // it was sent, so the check below is not vacuous
    expect(render(env, {}, c.redactor)).not.toContain(KEY);
    expect(readAll(c.paths.audit) + readAll(c.paths.logs)).not.toContain(KEY);
  });

  it("plan demo, or no plan, with a key: demo host and x-cg-demo-api-key", async () => {
    for (const secrets of [{ "coingecko.default.api_key": KEY, "coingecko.default.plan": "demo" }, { "coingecko.default.api_key": KEY }] as Array<Record<string, string>>) {
      const c = await cg(secrets);
      await ping(c);
      const r = c.requests[0]!;
      expect(r.url.host).toBe("api.coingecko.com");
      expect(r.headers["x-cg-demo-api-key"] ?? r.headers["X-Cg-Demo-Api-Key"]).toBe(KEY);
      expect(headerNames(r.headers)).not.toContain("x-cg-pro-api-key");
    }
  });

  it("plan pro without a key is refused, not sent to the public demo host", async () => {
    const c = await cg({ "coingecko.default.plan": "pro" });
    const env = await ping(c);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" });
    expect(String(env.error)).toMatch(/plan is "pro" but no api_key/);
    expect((env.next_steps as string[]).join(" ")).toMatch(/secret_request\("coingecko"\)/);
    expect(c.requests).toHaveLength(0);
  });

  it("plan is case-insensitive", async () => {
    const c = await cg({ "coingecko.default.api_key": KEY, "coingecko.default.plan": "PRO" });
    await ping(c);
    expect(c.requests[0]!.url.host).toBe("pro-api.coingecko.com");
  });

  it("no key: no key header at all, on the demo host (the public API)", async () => {
    for (const secrets of [{}, { "coingecko.default.plan": "demo" }] as Array<Record<string, string>>) {
      const c = await cg(secrets);
      const env = await ping(c);
      expect(env.ok).toBe(true);
      const r = c.requests[0]!;
      expect(r.url.host).toBe("api.coingecko.com");
      expect(headerNames(r.headers).filter((h) => h.startsWith("x-cg-"))).toEqual([]);
    }
  });

  it("tools follow the plan: price on the pro host with the pro header", async () => {
    const c = await cg({ "coingecko.default.api_key": KEY, "coingecko.default.plan": "pro" });
    await c.registry.get("coingecko")!.module.tools!.price!.handler({ ids: "Bitcoin" }, c.pipeline.context("coingecko", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.host).toBe("pro-api.coingecko.com");
    expect(r.url.searchParams.get("ids")).toBe("bitcoin");
    expect(headerNames(r.headers)).toContain("x-cg-pro-api-key");
  });

  it("a user definition replacing coingecko must keep both hosts", async () => {
    const yaml = (hosts: string) => `sonbal: 1\nid: coingecko\nkind: http\nhosts:\n${hosts}\n`;
    const bad = await cg({}, { "coingecko.yaml": yaml("  default: https://api.coingecko.com") });
    expect(bad.registry.errors().map((e) => e.message).join("\n")).toMatch(/hosts must stay those of the built-in coingecko/);
  });
});

it("the chart says that a day's row is the price at its start, in whatever currency was asked", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "coingecko.default.api_key": "CG-fakeKey1234567890" }, respond: () => ({ status: 200, json: { prices: [[Date.parse("2026-02-05T00:00:00Z"), 73059]] } }) });
  const r = await core.registry.get("coingecko")!.module.tools!.market_chart!.handler({ id: "bitcoin", days: 360, vs_currency: "krw" }, core.pipeline.context("coingecko", undefined, GET));
  expect(r.data).toEqual([{ date: "2026-02-05", price: 73059, market_cap: null, volume_24h: null }]); expect(r.unit).toMatch(/in KRW; .*00:00 UTC of that day.*close of the day BEFORE/);
});
it("the chart is one row for each time, a day's by its date and the newest by its minute", () => {
  const day = Date.parse("2026-12-31T00:00:00Z"), now = Date.parse("2026-12-31T20:37:05Z");
  expect(chartRows({ prices: [[day, 50], [now, 49]], market_caps: [[day, 900], [now, null]], total_volumes: [[day, 7]] })).toEqual([
    { date: "2026-12-31", price: 50, market_cap: 900, volume_24h: 7 }, { date: "2026-12-31T20:37Z", price: 49, market_cap: null, volume_24h: null }]);
  expect(chartRows({ error: "coin not found" })).toBeUndefined();
});
