import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../../src/core/types.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { denyBlocksRequest, scopeOf } from "../../src/server/oauth/scope.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO, ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";

let links: AdminLinks;
beforeEach(() => { links = { secretUrl: () => "x", open: vi.fn(async () => true), adminUrl: () => "x", approvalUrl: () => "x" }; });
const HOURS = [0, 1, 2, 23, 24, 25];
const at = (h: number) => Date.UTC(2026, 11, 1, h);
const DAYS = ["2026-01-28", "2026-01-29", "2026-01-30", "2026-01-31", "2026-02-02", "2026-02-03", "2026-02-04", "2026-02-05"];
const walk = (steps: number[]) => { let v = 100; return DAYS.map((date, i) => ({ date, value: i === 0 ? v : (v *= 1 + steps[i - 1]! / 100) })); };
const ROWS: Record<string, unknown> = {
  "/v1/x": walk([1, 2, -1, 1, 3, -2, 2]), "/v1/y": walk([2, 4, -2, -1, -3, 2, -2]),
  "/v1/utc": HOURS.map((h) => ({ time: new Date(at(h)).toISOString().slice(0, 16) + "Z", close: h })),
  "/v1/kst": HOURS.map((h) => ({ candle_date_time_kst: new Date(at(h + 9)).toISOString().slice(0, 19), trade_price: h * 2 })),
  "/v1/ms": HOURS.map((h) => [at(h), "1", "1", "1", String(h + 1), "1"]),
  "/v1/half": [30, 90].map((m) => ({ time: new Date(at(0) + m * 60_000).toISOString(), close: m })),
  "/v1/plain": HOURS.map((h) => ({ datetime: new Date(at(h)).toISOString().slice(0, 16).replace("T", " "), close: h })),
  "/v1/daily": [{ date: "2026-12-01", close: 5 }, { date: "2026-12-02", close: 6 }],
  "/v1/a": [{ date: "2026-01-05", value: "1" }, { date: "2026-01-30", value: "2" }, { date: "2026-02-27", value: "4" }, { date: "2026-03-31", value: "5" }],
  "/v1/b": { list: [{ TIME: "202603", DATA_VALUE: "9" }, { TIME: "202602", DATA_VALUE: "3" }, { TIME: "202601", DATA_VALUE: "1" }] },
  "/v1/many": [{ date: "2026-01-05", value: 1, k: "x" }, { date: "2026-01-05", value: 7, k: "y" }],
};
async function open(route: "remote" | "local" = "remote") {
  const sent: string[] = [];
  const fetch: FetchLike = async (url) => {
    const p = new URL(String(url)).pathname; sent.push(p);
    const bytes = new TextEncoder().encode(JSON.stringify(ROWS[p] ?? { error: "no" }));
    return { status: ROWS[p] ? 200 : 404, headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "application/json" : null) }, arrayBuffer: async () => bytes.buffer as ArrayBuffer };
  };
  const c = await connect({ core: { builtinDir: REPO_CONNECTORS, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, secrets: { "echo.default.token": "fakeEchoToken123456" }, fetch }, route,
    register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }) });
  return { c, sent, run: async (args: Record<string, unknown>) => JSON.parse(text(await c.call("align", { fmt: "json", ...args }))) };
}
const s = (name: string, path: string, more = {}) => ({ name, tool: "get", args: { connector: "echo", path }, ...more });

describe("align", () => {
  it("tells the correlation within each month in one call, a month's first change counted from the month before", async () => {
    const { run } = await open();
    const r = await run({ series: [s("X", "/v1/x"), s("Y", "/v1/y")], correlation_by: "month" });
    expect(r.correlation).toHaveLength(1); expect(r.correlation[0]).toMatchObject({ pair: "X / Y", rows_both_have: 8, by: [{ period: "2026-01", changes: 1, n: 3 }, { period: "2026-02", changes: -1, n: 4 }] });
    expect((await run({ series: [s("X", "/v1/x"), s("Y", "/v1/y")] })).correlation[0].by).toBeUndefined();
  });
  it("keeps the hours when every series has them, in UTC whatever zone each writes", async () => {
    const { run } = await open();
    const r = await run({ series: [s("U", "/v1/utc"), s("K", "/v1/kst"), s("M", "/v1/ms")], formula: "K / U" });
    expect(r.every).toBe("hour"); expect(r.data).toHaveLength(6);
    expect(r.data[1]).toEqual({ date: "2026-12-01T01:00Z", U: 1, K: 2, M: 2, computed: 2 }); expect(r.data.at(-1)).toMatchObject({ date: "2026-12-02T01:00Z", U: 25, K: 50, M: 26 });
    expect(r.note).toMatch(/one row an hour \(UTC\).*every: "day" gives one a day/); expect(r.note).not.toContain("no time zone");
    expect((await run({ series: [s("H", "/v1/half"), s("U", "/v1/utc")] })).every).toBe("minute");
  });
  it("says when a day holds only the last of its values, and what a daily or a zoneless series means among hours", async () => {
    const { run } = await open();
    const day = await run({ series: [s("U", "/v1/utc"), s("M", "/v1/ms")], every: "day" });
    expect(day.data.map((x: { U: number }) => x.U)).toEqual([23, 25]); expect(day.note).toMatch(/U has about 3 values a day, M has about 3 values a day: each row holds only the last of the day; every: "hour" keeps them/);
    const mixed = await run({ series: [s("U", "/v1/utc"), s("D", "/v1/daily")] });
    expect(mixed.every).toBe("day"); expect(mixed.data).toHaveLength(2); expect(mixed.note).toMatch(/U has about 3 values a day: each row holds only the last of the day/);
    const hours = await run({ series: [s("P", "/v1/plain"), s("D", "/v1/daily")], every: "hour", fill: true });
    expect(hours.data[1]).toMatchObject({ P: 1, D: 5 }); expect(hours.note).toMatch(/D has one value a day, put at 00:00 UTC/); expect(hours.note).toMatch(/times of P carry no time zone/);
    expect((await run({ series: [s("A", "/v1/a"), s("D", "/v1/daily")] })).note ?? "").not.toMatch(/values a day/);
  });
  it("joins two providers' shapes by month, with the difference and the correlation", async () => {
    const { run } = await open();
    const r = await run({ series: [s("A", "/v1/a"), s("B", "/v1/b")], every: "month", difference: true });
    expect(r.data).toEqual([{ date: "2026-01", A: 2, B: 1, difference: 1 }, { date: "2026-02", A: 4, B: 3, difference: 1 }, { date: "2026-03", A: 5, B: 9, difference: -4 }]);
    expect(r.difference).toMatchObject({ is: "A minus B", highest: { value: 1, dates: ["2026-01", "2026-02"] }, lowest: { value: -4, dates: ["2026-03"] } });
    expect(r.correlation[0]).toMatchObject({ pair: "A / B", rows_both_have: 3 });
    expect(r.series[0]).toMatchObject({ name: "A", column: "value", points: 4, first: "2026-01-05", last: "2026-03-31" });
    expect(r.series[1].audit_id).toBeTruthy();
  });
  it("says which series is missing and why, and keeps the others", async () => {
    const { run } = await open();
    const r = await run({ series: [s("A", "/v1/a"), s("M", "/v1/many"), s("N", "/v1/none")], every: "month" });
    expect(Object.keys(r.data[0])).toEqual(["date", "A"]);
    expect(r.note).toMatch(/NOT in the table, say so: M: it has several rows for 2026-01-05.*N: /);
    const one = await run({ series: [s("A", "/v1/a"), { ...s("M", "/v1/many"), args: { connector: "echo", path: "/v1/many", where: { k: "y" } } }], every: "month" });
    expect(one.data[0]).toEqual({ date: "2026-01", A: 2, M: 7 });
    expect(await run({ series: [s("N", "/v1/none"), s("O", "/v1/none")] })).toMatchObject({ ok: false });
  });
  it("saved as .csv it is one line a date, one column a series", async () => {
    const { c, run } = await open("local");
    const r = await run({ series: [s("A", "/v1/a"), s("B", "/v1/b")], every: "month", save: "two.csv" });
    expect(r.ok).toBe(true);
    const file = readdirSync(c.core.paths.home, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith("two.csv"))!;
    expect(readFileSync(join(c.core.paths.home, file), "utf8").trim().split(/\r?\n/)).toEqual(["date,A,B", "2026-01,2,1", "2026-02,4,3", "2026-03,5,9"]);
    expect(r.correlation).toHaveLength(1);
  });
  it("refuses writes, nesting and unclear calls before anything is sent", async () => {
    const { run, sent } = await open();
    for (const [series, word] of [[[s("A", "/v1/a")], "2 to 10"], [[s("A", "/v1/a"), s("A", "/v1/b")], "taken"], [[s("A", "/v1/a"), { name: "B", tool: "send", args: {} }], "cannot be used"], [[s("A", "/v1/a"), { name: "B", tool: "align", args: {} }], "cannot be used"], [[s("A", "/v1/a"), { args: {} }], "needs"]] as const) {
      const r = await run({ series });
      expect(r, word).toMatchObject({ ok: false, cause: "bad_request" });
      expect(r.error).toContain(word);
    }
    expect(sent).toEqual([]);
  });
  it("a token's rules hold for the calls inside", async () => {
    const { c, run, sent } = await open();
    const scope = scopeOf({ allow: [], deny: ["connector echo"] });
    c.session.scope = { key: "grant:g1", get: () => scope };
    c.session.info.denies = (r) => denyBlocksRequest(scope.deny!, r);
    const r = await run({ series: [s("A", "/v1/a"), s("B", "/v1/b")] });
    expect(r).toMatchObject({ ok: false, cause: "token_scope" });
    expect(sent).toEqual([]);
    const only = scopeOf({ allow: ["get echo /v1/b"] });
    c.session.scope = { key: "grant:g2", get: () => only };
    delete c.session.info.denies;
    const two = await run({ series: [s("A", "/v1/a"), s("B", "/v1/b")], every: "month" });
    expect(two.note).toContain("NOT in the table, say so: A:");
    expect(sent).toEqual(["/v1/b"]);
  });
});

it("a formula adds a column of its own, and what is wrong with one is said before anything is sent", async () => {
  const { c, sent } = await open(), run = async (args: Record<string, unknown>) => JSON.parse(text(await c.call("align", args)));
  const two = [{ name: "A", tool: "get", args: { connector: "echo", path: "/v1/a" } }, { name: "B", tool: "get", args: { connector: "echo", path: "/v1/b" } }];
  const r = await run({ series: two, every: "month", formula: "A / B - 1", fmt: "json" });
  expect(r.data.map((x: { computed: number }) => x.computed)).toEqual([1, 0.333333333333, -0.444444444444]);
  expect(r.computed).toMatchObject({ is: "A / B - 1", rows: 3, highest: { value: 1, dates: ["2026-01"] }, lowest: { dates: ["2026-03"] }, last: { date: "2026-03" }, below_zero: [{ from: "2026-03", to: "2026-03", rows: 1 }] });
  expect((await run({ series: two, every: "month", formula: "A / B", where: { order_by: "computed desc 1" }, fmt: "json" })).data).toMatchObject([{ date: "2026-01", computed: 2 }]);
  const before = sent.length;
  expect((await run({ series: two, formula: "A / C" })).error).toMatch(/formula: "C" is no series/); expect(sent.length).toBe(before);
});

it("describe and find know Sonbal's own tools, which belong to no connector", async () => {
  const { c } = await open();
  const d = JSON.parse(text(await c.call("describe", { connector: "align" })));
  expect(d).toMatchObject({ ok: true, data: { id: "align", kind: "tool", effect: "read", input: { series: { type: "array" } } } });
  const f = JSON.parse(text(await c.call("find", { query: "align" })));
  expect(f.data[0]).toMatchObject({ type: "tool", id: "align" });
  expect(JSON.parse(text(await c.call("describe", { connector: "nothing" }))).error).toContain('No connector named "nothing"');
});
