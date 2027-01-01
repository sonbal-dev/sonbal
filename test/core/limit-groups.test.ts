import { describe, expect, it } from "vitest";
import { describeTool } from "../../src/mcp/tools/describe.js";
import { usageOf } from "../../src/mcp/tools/common.js";
import { fakeClock } from "../helpers/clock.js";
import { SonbalError } from "../../src/core/types.js";
import { GET, TEST_SESSION, testCore } from "../helpers/test-core.js";

// Design: docs/design/2026-12-21-even-pacing-and-per-api-limits.md (groups in limits, per-API limits in apis.json).
const CONN = (limits: string) => `sonbal: 1
id: grp
kind: http
hosts:
  default: https://api.example.test
headers_allowed: [api-id]
effects:
  - { match: { method: POST }, effect: read }   # the POST calls below are reads (as DB and Kiwoom quotes)
${limits}`;

const GROUPS = `limits:
  enforce: "100/s"
  groups:
    - { name: candle, match: { path: "/v1/candles/*" }, enforce: "1/s" }
    - { name: fn_a, match: { header: { api-id: fa } }, enforce: "1/2s" }
    - { name: other, match: {}, enforce: "50/s" }
  documented: "test"
`;

describe("limits.groups", () => {
  it("the first matching group's limit applies on top of the connector's enforce", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": CONN(GROUPS) } });
    const at: number[] = [];
    for (let i = 0; i < 3; i++) {
      expect(await core.pipeline.call({ connector: "grp", method: "GET", path: `/v1/candles/days`, params: { n: String(i) } }, GET)).toMatchObject({ ok: true });
      at.push(clock.now());
    }
    expect([at[1]! - at[0]!, at[2]! - at[1]!]).toEqual([1000, 1000]);   // candle 1/s; never "other"'s 50/s
    clock.slept.length = 0;
    // another group does not wait for candle's slot: only the connector's 100/s pacing (10 ms) and other's 50/s (20 ms)
    await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/ticker" }, GET);
    await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/ticker", params: { b: "1" } }, GET);
    expect(clock.slept.every((ms) => ms <= 20)).toBe(true);
    await core.close();
  });

  it("timeout_s gives a slow service its own time, and one that let it pass is not asked again", async () => {
    const core = await testCore({ clock: fakeClock(), user: { "grp.yaml": CONN(`limits:\n  groups:\n    - { name: slow, match: { path: "/slow/*" }, enforce: "100/s", timeout_s: 60 }\n`) } });
    const given: Array<number | undefined> = [];
    core.http.send = (async (...a: unknown[]) => {
      given.push((a[5] as { timeoutMs?: number } | undefined)?.timeoutMs);
      throw new SonbalError("unreachable", "TimeoutError: no answer", { net: { kind: "timeout", code: "TIMEOUT" } });
    }) as typeof core.http.send;
    expect(await core.pipeline.call({ connector: "grp", method: "GET", path: "/slow/people" }, GET)).toMatchObject({ ok: false, cause: "unreachable" });
    expect(given).toEqual([60_000]);
    given.length = 0;
    await core.pipeline.call({ connector: "grp", method: "GET", path: "/quick" }, GET);
    expect(given).toEqual([undefined, undefined]);
    await core.close();
  });

  it("each counts the services of a portal apart, new ones too, and still paces them together", async () => {
    const clock = fakeClock(), core = await testCore({ clock, user: { "grp.yaml": CONN(`limits:\n  enforce: "100/s"\n  groups:\n    - { name: other, match: {}, enforce: "2/d", each: 2 }\n`) } });
    const call = (path: string, n: number) => core.pipeline.call({ connector: "grp", method: "GET", path, params: { n: String(n) } }, GET);
    for (const s of ["/1741000/A/list", "/1741000/B/list", "/B553077/api/open"]) for (const n of [1, 2]) expect((await call(s, n)).ok, s + n).toBe(true);
    expect(await call("/1741000/A/other", 3)).toMatchObject({ ok: false, cause: "rate_limited" });   // the same service by another function
    expect((await call("/1741000/C/list", 1)).ok).toBe(true); expect(clock.slept.length).toBeGreaterThan(0);
    const said = usageOf(core, "grp"); expect(said["default other:/1741000/A"]).toMatchObject([{ used: 2, remaining: 0 }]); expect(said["default other:/1741000/C"]).toMatchObject([{ used: 1 }]); expect(said).not.toHaveProperty("default other");
    await core.close();
  });

  it("a group can be chosen by a header (api-id), as with Kiwoom", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": CONN(GROUPS) } });
    for (let i = 0; i < 2; i++) await core.pipeline.call({ connector: "grp", method: "POST", path: "/api/x", headers: { "api-id": "fa" }, params: { n: String(i) } }, GET);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(2000);   // fn_a's 1/2s (the connector's 10 ms pacing is part of it)
    await core.close();
  });

  it("entries sharing a name are one group: their paths share one limit (Upbit's order group)", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": CONN(`limits:\n  groups:\n    - { name: order, match: { path: /v1/orders }, enforce: "1/s" }\n    - { name: order, match: { path: /v1/orders/cancel_and_new }, enforce: "1/s" }\n  documented: "test"\n`) } });
    await core.pipeline.call({ connector: "grp", method: "POST", path: "/v1/orders" }, GET);
    await core.pipeline.call({ connector: "grp", method: "POST", path: "/v1/orders/cancel_and_new" }, GET);
    expect(clock.slept).toEqual([1000]);
    await core.close();
  });

  it("a connector with groups and no enforce paces only by its groups; a path that matches none is not limited", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": CONN(`limits:\n  groups:\n    - { name: candle, match: { path: "/v1/candles/*" }, enforce: "1/s" }\n  documented: "test"\n`) } });
    for (let i = 0; i < 3; i++) await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/ticker", params: { n: String(i) } }, GET);
    expect(clock.slept).toEqual([]);
    for (let i = 0; i < 2; i++) await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/candles/days", params: { n: String(i) } }, GET);
    expect(clock.slept).toEqual([1000]);
    await core.close();
  });

  it("a used-up group answers rate_limited naming the group; describe shows the groups and their usage", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": CONN(`limits:\n  groups:\n    - { name: daily, match: { path: "/v1/d*" }, enforce: "2/d" }\n  documented: "test"\n`) } });
    for (let i = 0; i < 2; i++) await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/day", params: { n: String(i) } }, GET);
    const env = await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/day", params: { n: "x" } }, GET);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(String(env.error)).toMatch(/grp daily group/);
    expect(core.requests).toHaveLength(2);
    const d = (await describeTool(core).handler({ connector: "grp" }, { session: { info: TEST_SESSION } } as never)) as unknown as { data: { limits: { groups: Array<{ name: string; enforce: string }>; usage: Record<string, Array<{ limit?: string; used?: number }>> } } };
    expect(d.data.limits.groups.map((g) => g.name)).toEqual(["daily"]);
    expect(d.data.limits.usage["default daily"]![0]).toMatchObject({ limit: "2/day", used: 2 });
    await core.close();
  });

  it("a read waits its turn beyond half a minute; a write does not", async () => {
    const clock = fakeClock(), slow = `limits:\n  enforce: "1/50s"\n  documented: "test"\n`;
    const core = await testCore({ clock, user: { "grp.yaml": CONN(slow) } });
    for (let i = 0; i < 2; i++) expect(await core.pipeline.call({ connector: "grp", method: "GET", path: "/v1/x", params: { n: String(i) } }, GET)).toMatchObject({ ok: true });
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(50_000);
    expect(await core.pipeline.call({ connector: "grp", method: "PUT", path: "/v1/x" }, { ...GET, mode: "send" })).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(core.requests).toHaveLength(2); await core.close();
  });

  it("refuses a group with a bad window, one name with two limits or an unknown host", async () => {
    const core = await testCore({ user: { "grp.yaml": CONN(`limits:\n  groups:\n    - { name: a, match: { path: /x }, enforce: "5/x" }\n    - { name: a, match: { path: /y }, enforce: "1/s" }\n    - { name: a, match: { path: /z }, enforce: "2/s" }\n    - { name: b, match: { host: nowhere }, enforce: "1/s" }\n`) } });
    const errs = core.registry.errors().map((e) => e.message).join("\n");
    expect(errs).toMatch(/Invalid rate limit "5\/x"/);
    expect(errs).toMatch(/group "a" has two limits/);
    expect(errs).toMatch(/nowhere/);
    await core.close();
  });
});

describe("per-API limits in apis.json", () => {
  const API_CONN = CONN(`limits:\n  enforce: "100/s"\n  documented: "test"\n`);
  const APIS = JSON.stringify({ apis: [
    { id: "TR1", method: "POST", path: "/api/v1/quote/price", name: "price", group: "q", fields: {}, limit: "2/s" },
    { id: "TR2", method: "POST", path: "/api/v1/quote/book", name: "book", group: "q", fields: {} },
    { id: "K1", method: "POST", path: "/api/same", name: "one", group: "k", fields: {}, limit: "1/s" },
    { id: "K2", method: "POST", path: "/api/same", name: "two", group: "k", fields: {}, limit: "1/s" },
  ] });

  it("a call that matches one API of the list takes that API's limit too", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": API_CONN, "grp.apis.json": APIS } });
    const at: number[] = [];
    for (let i = 0; i < 3; i++) { await core.pipeline.call({ connector: "grp", method: "POST", path: "/api/v1/quote/price", params: { n: String(i) } }, GET); at.push(clock.now()); }
    expect([at[1]! - at[0]!, at[2]! - at[1]!]).toEqual([500, 500]);   // TR1's own 2/s
    clock.slept.length = 0;
    for (let i = 0; i < 3; i++) await core.pipeline.call({ connector: "grp", method: "POST", path: "/api/v1/quote/book", params: { n: String(i) } }, GET);
    expect(clock.slept.every((ms) => ms <= 10)).toBe(true);   // no limit of its own: the connector's 100/s pacing only
    await core.close();
  });

  it("several APIs on one method and path (told apart by a header) take no per-API limit: which one is unknown", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock, user: { "grp.yaml": API_CONN, "grp.apis.json": APIS } });
    for (let i = 0; i < 3; i++) await core.pipeline.call({ connector: "grp", method: "POST", path: "/api/same", params: { n: String(i) } }, GET);
    expect(clock.slept.every((ms) => ms <= 10)).toBe(true);
    await core.close();
  });

  it("an entry whose limit does not parse is reported and the list still loads", async () => {
    const bad = JSON.stringify({ apis: [{ id: "TR1", method: "POST", path: "/p", name: "p", group: "q", fields: {}, limit: "fast" }] });
    const core = await testCore({ user: { "grp.yaml": API_CONN, "grp.apis.json": bad } });
    expect(core.registry.errors().map((e) => e.message).join("\n")).toMatch(/limit "fast"/);
    expect(core.registry.get("grp")).toBeDefined();
    await core.close();
  });
});

