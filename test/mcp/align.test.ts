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
const ROWS: Record<string, unknown> = {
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
