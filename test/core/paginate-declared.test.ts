// The paging declared for providers whose answers differ in shape: the rows of every page in one list, and the count they give.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const N = 7, rows = Array.from({ length: N }, (_, i) => ({ id: i + 1 }));
const cut = (from: number, size: number) => rows.slice(from, from + size);

async function all(connector: string, path: string, params: Record<string, string>, secrets: Record<string, string>, answer: (q: URLSearchParams) => unknown) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets, respond: (r) => ({ status: 200, json: answer(r.url.searchParams) }) });
  try {
    const env = await core.pipeline.callAll({ connector, method: "GET", path, params }, GET);
    return { env, asked: core.requests.length };
  } finally { await core.close(); }
}
const num = (q: URLSearchParams, k: string, or: number): number => Number(q.get(k) ?? or);

describe("all: true follows", () => {
  it("rows under the name of the service asked for (경기데이터드림)", async () => {
    const { env, asked } = await all("gyeonggi", "/RegionMnyFacltStus", { pSize: "3" }, { "gyeonggi.default.api_key": "k" }, (q) => ({ RegionMnyFacltStus: [{ head: [{ list_total_count: N }, { RESULT: { CODE: "INFO-000" } }] }, { row: cut((num(q, "pIndex", 1) - 1) * 3, 3) }] }));
    expect((env.data as { RegionMnyFacltStus: Array<{ row?: unknown[] }> }).RegionMnyFacltStus[1]!.row).toEqual(rows);
    expect(env.pages).toMatchObject({ fetched: 3, complete: true, items: N, total: N }); expect(asked).toBe(3);
  });
  it("a list that is the second of two (World Bank), and a total under a name with a hyphen (Treasury)", async () => {
    const wb = await all("worldbank", "/v2/country/all/indicator/X", { per_page: "3", format: "json" }, {}, (q) => [{ total: N }, cut((num(q, "page", 1) - 1) * 3, 3)]);
    expect((wb.env.data as unknown[])[1]).toEqual(rows); expect(wb.env.pages).toMatchObject({ complete: true, total: N });
    const t = await all("treasury", "/services/api/fiscal_service/v2/x", { "page[size]": "3" }, {}, (q) => ({ data: cut((num(q, "page[number]", 1) - 1) * 3, 3), meta: { "total-count": N } }));
    expect((t.env.data as { data: unknown[] }).data).toEqual(rows); expect(t.env.pages).toMatchObject({ fetched: 3, complete: true });
  });
  it("a cursor until it is empty (Bybit)", async () => {
    const { env } = await all("bybit", "/v5/market/instruments-info", { category: "linear" }, {}, (q) => { const from = num(q, "cursor", 0); return { retCode: 0, result: { list: cut(from, 3), nextPageCursor: from + 3 < N ? String(from + 3) : "" } }; });
    expect((env.data as { result: { list: unknown[] } }).result.list).toEqual(rows); expect(env.pages).toMatchObject({ stopped: "no_cursor", complete: true });
  });
});
