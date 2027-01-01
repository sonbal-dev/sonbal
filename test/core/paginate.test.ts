import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { parseConnector } from "../../src/connectors/schema.js";
import type { FetchLike } from "../../src/core/types.js";
import { VERSION } from "../../src/version.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { connect, text, type ConnectOptions, type Connected } from "../helpers/mcp.js";
import { ECHO, ECHO2, GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

/** Page type: page numbers from 1, 3 rows per page, rows at data.rows. */
const PAGED = `sonbal: 1
id: paged
kind: http
title: Paged
category: demo
hosts:
  default: https://paged.test
cache: { ttl: 60 }
paginate: { type: page, param: page, size_param: size, size: 3, items: data.rows }
tools:
  - name: rows
    description: Rows.
    input:
      q: { type: string }
    request: { path: /rows, params: { q: "{{q}}" } }
    result: { rows: data.rows }
  - name: put
    description: A write.
    effect: write
    request: { method: POST, path: /put }
`;

/** Page type with a total count in the answer. */
const COUNTED = `sonbal: 1
id: counted
kind: http
title: Counted
hosts:
  default: https://counted.test
paginate: { type: page, param: page_no, size_param: page_count, size: 3, items: list, total: total_count }
`;

/** Cursor type: the next cursor at meta.next, rows at items. */
const CURSOR = `sonbal: 1
id: cursored
kind: http
title: Cursored
hosts:
  default: https://cursor.test
paginate: { type: cursor, param: cursor, next: meta.next, items: items }
`;

/** Offset type: the answer itself is the list ("."), 2 rows per page. */
const OFFSET = `sonbal: 1
id: offsetted
kind: http
title: Offsetted
hosts:
  default: https://offset.test
paginate: { type: offset, param: $offset, size_param: $limit, size: 2, items: "." }
`;

let links: AdminLinks;

async function tc(core: NonNullable<ConnectOptions["core"]> = {}): Promise<Connected> {
  return connect({
    core: {
      user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2, "paged.yaml": PAGED, "counted.yaml": COUNTED, "cursored.yaml": CURSOR, "offsetted.yaml": OFFSET },
      ...core,
    },
    register: (ts, c) => registerCoreTools(ts, c, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
}

const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const reply = (status: number, json: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(json));
  return {
    status, headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "application/json" : null) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
};

/** A page-type server over `total` rows; `fail` answers that page with the status. Records every query. */
function pageServer(total: number, o: { fail?: { page: number; status: number }; pageParam?: string; sizeParam?: string; extra?: (page: number) => Record<string, unknown> } = {}) {
  const seen: URLSearchParams[] = [];
  const fetch: FetchLike = async (url) => {
    const q = new URL(url).searchParams;
    seen.push(q);
    const page = Number(q.get(o.pageParam ?? "page") ?? "1");
    const size = Number(q.get(o.sizeParam ?? "size") ?? "10");
    if (o.fail && page === o.fail.page) return reply(o.fail.status, { error: "boom" });
    const rows = Array.from({ length: total }, (_, n) => ({ n })).slice((page - 1) * size, page * size);
    return reply(200, { data: { rows }, list: rows, ...(o.extra?.(page) ?? {}) });
  };
  return { fetch, seen };
}

beforeEach(() => {
  links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
});

describe("paginate and all", () => {
  it("page type fetches until a short page and merges the items", async () => {
    const s = pageServer(7);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", params: { q: "x" }, all: true }));
    expect(r.ok).toBe(true);
    expect(r.data.data.rows.map((x: { n: number }) => x.n)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(s.seen.map((q) => [q.get("page"), q.get("size"), q.get("q")])).toEqual([["1", "3", "x"], ["2", "3", "x"], ["3", "3", "x"]]);
    expect(r.pages).toMatchObject({ fetched: 3, complete: true, stopped: "short_page", items: 7 });
    expect(r.pages.next).toBeUndefined();
    // Each page went through the pipeline on its own: three audit records.
    expect(new Set(r.pages.audit_ids).size).toBe(3);
    expect(r.audit_id).toBe(r.pages.audit_ids[0]);
    const audited = await o.core.audit.query({ connector: "paged" });
    expect(audited.length).toBe(3);
  });

  it("cursor type stops on a repeated cursor", async () => {
    const seen: Array<string | null> = [];
    const next: Record<string, string> = { "": "c1", c1: "c2", c2: "c1" };
    const fetch: FetchLike = async (url) => {
      const c = new URL(url).searchParams.get("cursor");
      seen.push(c);
      return reply(200, { items: [{ at: c ?? "start" }], meta: { next: next[c ?? ""] } });
    };
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "cursored", path: "/list", all: true }));
    expect(r.ok).toBe(true);
    expect(seen).toEqual([null, "c1", "c2"]);
    expect(r.data.items.map((x: { at: string }) => x.at)).toEqual(["start", "c1", "c2"]);
    expect(r.pages).toMatchObject({ fetched: 3, complete: false, stopped: "repeated_cursor" });
    expect(r.pages.hint).toMatch(/already used/);
  });

  it("cursor type stops when the answer has no next cursor", async () => {
    const fetch: FetchLike = async (url) => {
      const c = new URL(url).searchParams.get("cursor");
      return reply(200, c === "c1" ? { items: [{ at: 2 }], meta: { next: null } } : { items: [{ at: 1 }], meta: { next: "c1" } });
    };
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "cursored", path: "/list", all: true }));
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, stopped: "no_cursor" });
    expect(r.data.items).toEqual([{ at: 1 }, { at: 2 }]);
  });

  it("max_pages stops with complete:false and how to continue", async () => {
    const s = pageServer(1000);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true, max_pages: 2 }));
    expect(r.ok).toBe(true);
    expect(s.seen).toHaveLength(2);
    expect(r.data.data.rows).toHaveLength(6);
    expect(r.pages).toMatchObject({ fetched: 2, complete: false, stopped: "max_pages", next: { param: "page", value: "3" } });
    expect(r.pages.hint).toMatch(/page=3/);
    expect(r.pages.hint).toMatch(/size=3/);
  });

  it("a failure on page 3 keeps pages 1-2 and reports the cause", async () => {
    const s = pageServer(100, { fail: { page: 3, status: 500 } });
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(r.ok).toBe(true);
    expect(r.data.data.rows).toHaveLength(6);
    expect(r.pages).toMatchObject({ fetched: 2, complete: false, stopped: "failed", next: { param: "page", value: "3" } });
    expect(r.pages.failed).toMatchObject({ cause: "upstream_error" });
    expect(r.pages.failed.error).toMatch(/HTTP 500/);
    expect(typeof r.pages.failed.audit_id).toBe("string");
    expect(r.pages.hint).toMatch(/page=3/);
  });

  it("a failure on the first page comes back as that failure", async () => {
    const s = pageServer(100, { fail: { page: 1, status: 404 } });
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(r).toMatchObject({ ok: false, cause: "upstream_error", http_status: 404 });
    expect(r.pages).toBeUndefined();
  });

  it("all on a connector without paginate is its one answer, with how to ask for more", async () => {
    const o = await tc();
    const r = parse(await o.call("get", { connector: "echo2", path: "/a", all: true }));
    expect(r).toMatchObject({ ok: true, pages_note: expect.stringMatching(/^all had no effect: this is echo2's answer to one request.*describe\("echo2"\)/) });
    expect(o.core.requests).toHaveLength(1);
  });

  it("a tool whose connector has no pages answers all: true with its one answer, and says so", async () => {
    const o = await tc({ secrets: { "echo.default.token": "k" }, respond: () => ({ status: 200, json: { a: 1 } }) });
    for (const args of [{ all: true }, { all: "true", max_pages: 5 }]) {
      const t = parse(await o.call("use", { tool: "echo_ping", args }));
      expect(t).toMatchObject({ ok: true, pages_note: expect.stringMatching(/^all had no effect: this is echo's answer to one request/) });
    }
    expect(o.core.requests).toHaveLength(1);   // the second from the cache
    expect(parse(await o.call("use", { tool: "echo_ping", args: {} }))).not.toHaveProperty("pages_note");
  });

  it("an empty page ends the set as complete", async () => {
    const s = pageServer(6);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(s.seen).toHaveLength(3);
    expect(r.data.data.rows).toHaveLength(6);
    expect(r.pages).toMatchObject({ fetched: 3, complete: true, stopped: "empty_page" });
  });

  it("a total count in the answer ends the set without another request", async () => {
    const s = pageServer(6, { pageParam: "page_no", sizeParam: "page_count", extra: () => ({ total_count: 6 }) });
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "counted", path: "/list.json", all: true }));
    expect(s.seen.map((q) => q.get("page_no"))).toEqual(["1", "2"]);
    expect(r.data.list).toHaveLength(6);
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, stopped: "total_reached", total: 6 });
  });

  it("offset type moves by the rows received and takes a whole-answer list", async () => {
    const seen: Array<[string | null, string | null]> = [];
    const fetch: FetchLike = async (url) => {
      const q = new URL(url).searchParams;
      seen.push([q.get("$offset"), q.get("$limit")]);
      const off = Number(q.get("$offset") ?? "0");
      return reply(200, Array.from({ length: 5 }, (_, n) => ({ n })).slice(off, off + Number(q.get("$limit"))));
    };
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "offsetted", path: "/resource/x.json", all: true }));
    expect(seen).toEqual([["0", "2"], ["2", "2"], ["4", "2"]]);
    expect(r.data.map((x: { n: number }) => x.n)).toEqual([0, 1, 2, 3, 4]);
    expect(r.pages).toMatchObject({ fetched: 3, complete: true });
  });

  it("starts from the caller's own page and size", async () => {
    const s = pageServer(10);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows?page=2&size=4", all: true }));
    expect(s.seen.map((q) => [q.get("page"), q.get("size")])).toEqual([["2", "4"], ["3", "4"]]);
    expect(r.data.data.rows.map((x: { n: number }) => x.n)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(r.pages).toMatchObject({ fetched: 2, complete: true });
  });

  it("an API that ignores the page parameter stops on a repeated page, not complete", async () => {
    const fetch: FetchLike = async () => reply(200, { data: { rows: [{ n: 1 }, { n: 2 }, { n: 3 }] } });
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(r.data.data.rows).toHaveLength(3);
    expect(r.pages).toMatchObject({ fetched: 1, complete: false, stopped: "repeated_page" });
  });

  it("an answer without a list at items is the first page as sent, not complete", async () => {
    const fetch: FetchLike = async () => reply(200, { company: "x" });
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/company", all: true }));
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ company: "x" });
    expect(r.pages).toMatchObject({ fetched: 1, complete: false, stopped: "no_list" });
    expect(r.pages.hint).toMatch(/data\.rows/);
  });

  it("a connector tool takes all, and save writes the merged list", async () => {
    const s = pageServer(8);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("paged_rows", { q: "z", all: true, save: "rows.csv" }));
    expect(r.ok).toBe(true);
    expect(s.seen).toHaveLength(3);
    expect(r.data.rows).toBe(8);
    expect(r.pages).toMatchObject({ fetched: 3, complete: true });
    const file = readFileSync(r.data.saved, "utf8").trim().split(/\r?\n/);
    expect(file).toEqual(["n", "0", "1", "2", "3", "4", "5", "6", "7"]);
  });

  it("a save that cannot work is refused before any page is fetched", async () => {
    const s = pageServer(8);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true, save: "../rows.csv" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(s.seen).toHaveLength(0);
  });

  it("all is refused on a write tool and max_pages needs all and a value in 1..500", async () => {
    const s = pageServer(8);
    const o = await tc({ fetch: s.fetch });
    const w = parse(await o.call("use", { tool: "paged_put", args: { all: true } }));
    expect(w).toMatchObject({ ok: false, cause: "bad_request" });
    expect(w.error).toMatch(/reads/);
    for (const args of [{ max_pages: 3 }, { all: true, max_pages: 0 }, { all: true, max_pages: 501 }]) {
      const r = parse(await o.call("get", { connector: "paged", path: "/rows", ...args }));
      expect(r).toMatchObject({ ok: false, cause: "bad_request" });
      expect(r.error).toMatch(/max_pages/);
    }
    expect(s.seen).toHaveLength(0);
  });

  it("batch takes all inside an item's args (per item) and refuses it next to calls", async () => {
    const s = pageServer(5);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "paged", path: "/rows", all: true } },
      { tool: "paged_rows", args: { all: true, max_pages: 1 } },
    ] }));
    expect(r.data[0]).toMatchObject({ ok: true, pages: { fetched: 2, complete: true } });
    expect(r.data[0].data.data.rows).toHaveLength(5);
    expect(r.data[1]).toMatchObject({ ok: true, pages: { fetched: 1, complete: false, stopped: "max_pages" } });
    const top = parse(await o.call("batch", { calls: [{ tool: "get", args: { connector: "paged", path: "/rows" } }], all: true }));
    expect(top).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("pages come from the cache when the same set is asked again", async () => {
    const s = pageServer(5);
    const o = await tc({ fetch: s.fetch });
    await o.call("get", { connector: "paged", path: "/rows", all: true });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(s.seen).toHaveLength(2);
    expect(r.cached).toBe(true);
    expect(r.data.data.rows).toHaveLength(5);
  });

  it("a set whose first page is fresh fetches every later page fresh too, and counts cached pages", async () => {
    const s = pageServer(5);
    const o = await tc({ fetch: s.fetch });
    // Page 2 alone lands in the cache first; the set below must not mix that older copy with a fresh page 1.
    await o.call("get", { connector: "paged", path: "/rows", params: { size: "3", page: "2" } });
    expect(s.seen).toHaveLength(1);
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(s.seen.map((q) => q.get("page"))).toEqual(["2", "1", "2"]);
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, cached_pages: 0 });
    expect(r.cached).toBeUndefined();   // false is left out of the rendered answer
    // The fresh pages were stored: the same set again comes wholly from the cache.
    const again = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(s.seen).toHaveLength(3);
    expect(again.pages).toMatchObject({ fetched: 2, cached_pages: 2 });
    expect(again.cached).toBe(true);
  });

  it("a code tool keeps the pages report of its paged reads, or says all had no effect", async () => {
    const coded = PAGED.replace("id: paged", "id: coded").replace(/tools:[\s\S]*$/, "");
    const mod: ConnectorModule = {
      tools: {
        two: {
          description: "Two paged reads; the answer drops their pages fields.",
          async handler(_a, ctx) {
            const a = await ctx.get("coded", "/rows");
            const b = await ctx.get("coded", "/rows", { params: { q: "b" } });
            return { ok: a.ok && b.ok, data: [a.data, b.data] };
          },
        },
        raw: {
          description: "A raw fetch, which is not paged.",
          async handler(_a, ctx) {
            const e = await ctx.fetch({ method: "GET", path: "/rows" });
            return { ok: e.ok, data: e.data };
          },
        },
      },
    };
    const s = pageServer(5);
    const o = await tc({ fetch: s.fetch, builtin: { "coded.yaml": coded }, builtinModules: { coded: mod } });
    const two = parse(await o.call("coded_two", { all: true }));
    expect(two.ok).toBe(true);
    expect(two.pages).toMatchObject({ fetched: 4, complete: true });
    expect(two.pages.requests).toHaveLength(2);
    expect(s.seen).toHaveLength(4);
    const raw = parse(await o.call("coded_raw", { all: true }));
    expect(raw.pages).toBeUndefined();
    expect(raw.pages_note).toMatch(/no effect/);
    expect(s.seen).toHaveLength(5);
  });

  it("cftc_cot with all ignores weeks, pages 1000 rows by $offset with a tie-breaking order, and says so", async () => {
    const seen: Array<[string | null, string | null, string | null]> = [];
    const fetch: FetchLike = async (url) => {
      const q = new URL(url).searchParams;
      seen.push([q.get("$offset"), q.get("$limit"), q.get("$order")]);
      const off = Number(q.get("$offset")), lim = Number(q.get("$limit"));
      const rows = Array.from({ length: 1500 }, (_, n) => ({
        report_date_as_yyyy_mm_dd: "2026-10-27T00:00:00.000", market_and_exchange_names: "GOLD - COMMODITY EXCHANGE INC.",
        m_money_positions_long_all: "10", m_money_positions_short_all: String(n),
      })).slice(off, off + lim);
      return reply(200, rows);
    };
    const o = await tc({ fetch, builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
    const r = parse(await o.call("cftc_cot", { market: "088691", weeks: 2, all: true, save: "cot.json" }));
    expect(r.ok).toBe(true);
    const order = "report_date_as_yyyy_mm_dd DESC,:id";
    expect(seen).toEqual([["0", "1000", order], ["1000", "1000", order]]);
    expect(r.data.rows).toBe(1500);
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, stopped: "short_page" });
    expect(r.pages.note).toMatch(/weeks is ignored/);
    // Without all, weeks is the row count: two reports a week.
    const one = parse(await o.call("cftc_cot", { market: "088691", weeks: 2 }));
    expect(seen.at(-1)).toEqual([null, "4", order]);
    expect(one.data.rows ?? one.data).toHaveLength(4);
  });

  it("get on cftc with all sends a stable $order=:id unless the caller gives an order", async () => {
    const orders: Array<string | null> = [];
    const fetch: FetchLike = async (url) => {
      const q = new URL(url).searchParams;
      orders.push(q.get("$order"));
      const off = Number(q.get("$offset"));
      return reply(200, Array.from({ length: 1200 }, (_, n) => ({ n })).slice(off, off + Number(q.get("$limit"))));
    };
    const o = await tc({ fetch, builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
    const r = parse(await o.call("get", { connector: "cftc", path: "/resource/6dca-aqww.json", all: true, save: "x.ndjson" }));
    expect(r.data.rows).toBe(1200);
    expect(orders).toEqual([":id", ":id"]);
    await o.call("get", { connector: "cftc", path: "/resource/6dca-aqww.json", params: { $order: "report_date_as_yyyy_mm_dd DESC,:id" }, all: true, save: "y.ndjson" });
    expect(orders.slice(2)).toEqual(["report_date_as_yyyy_mm_dd DESC,:id", "report_date_as_yyyy_mm_dd DESC,:id"]);
  });

  it("a path the connector does not page runs one plain call and says so", async () => {
    const seen: URLSearchParams[] = [];
    const fetch: FetchLike = async (url) => {
      seen.push(new URL(url).searchParams);
      return reply(200, { status: "000", message: "OK", corp_name: "x" });
    };
    const o = await tc({ fetch, builtinDir: REPO_CONNECTORS, secrets: { "opendart.default.api_key": "fakeOpendartKey1234567890" } });
    const r = parse(await o.call("opendart_company", { corp_code: "00126380", all: true }));
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.get("page_no")).toBeNull();
    expect(seen[0]!.get("page_count")).toBeNull();
    expect(r.pages).toMatchObject({ fetched: 1, complete: true, stopped: "not_paged" });
    expect(r.pages_note).toBe("this path does not page; the answer is whole as sent");
  });

  it("a server that caps the page size below the request still pages to the total", async () => {
    const seen: Array<[string | null, string | null]> = [];
    const fetch: FetchLike = async (url) => {
      const q = new URL(url).searchParams;
      seen.push([q.get("page_no"), q.get("page_count")]);
      const page = Number(q.get("page_no"));
      const rows = Array.from({ length: 5 }, (_, n) => ({ n })).slice((page - 1) * 2, page * 2);   // at most 2 per page
      return reply(200, { total_count: 5, list: rows });
    };
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "counted", path: "/list.json", all: true }));
    expect(seen).toEqual([["1", "3"], ["2", "3"], ["3", "3"]]);
    expect(r.data.list.map((x: { n: number }) => x.n)).toEqual([0, 1, 2, 3, 4]);
    expect(r.pages).toMatchObject({ fetched: 3, complete: true, stopped: "total_reached", total: 5 });
  });

  it("an empty page before the total is reached is not complete", async () => {
    const s = pageServer(4, { pageParam: "page_no", sizeParam: "page_count", extra: () => ({ total_count: 10 }) });
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "counted", path: "/list.json", all: true }));
    expect(s.seen.map((q) => q.get("page_no"))).toEqual(["1", "2", "3"]);
    expect(r.data.list).toHaveLength(4);
    expect(r.pages).toMatchObject({ fetched: 3, complete: false, stopped: "empty_page", total: 10 });
    expect(r.pages.hint).toMatch(/total 10, got 4/);
  });

  it("a set started mid-way counts the rows before it against the total", async () => {
    const s = pageServer(7, { pageParam: "page_no", sizeParam: "page_count", extra: () => ({ total_count: 7 }) });
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "counted", path: "/list.json", params: { page_no: 2 }, all: true }));
    expect(s.seen.map((q) => q.get("page_no"))).toEqual(["2", "3"]);
    expect(r.data.list.map((x: { n: number }) => x.n)).toEqual([3, 4, 5, 6]);
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, stopped: "total_reached" });
  });

  it("a cursor empty page that carries a new cursor is not complete", async () => {
    const fetch: FetchLike = async (url) => {
      const c = new URL(url).searchParams.get("cursor");
      return reply(200, c === "c1" ? { items: [], meta: { next: "c2" } } : { items: [{ at: 1 }], meta: { next: "c1" } });
    };
    const o = await tc({ fetch });
    const r = parse(await o.call("get", { connector: "cursored", path: "/list", all: true }));
    expect(r.pages).toMatchObject({ fetched: 2, complete: false, stopped: "empty_page", next: { param: "cursor", value: "c2" } });
    expect(r.pages.hint).toMatch(/cursor=c2/);
  });

  it("null or empty text counts as no rows only on the list key or its parent, never for the whole body", async () => {
    let body: unknown = null;
    const o = await tc({ fetch: async () => reply(200, body) });
    const whole = parse(await o.call("get", { connector: "paged", path: "/rows", all: true }));
    expect(whole.pages).toMatchObject({ fetched: 1, complete: false, stopped: "no_list" });
    body = { data: { rows: null } };
    const keyed = parse(await o.call("get", { connector: "paged", path: "/rows2", all: true }));
    expect(keyed.pages).toMatchObject({ fetched: 1, complete: true, stopped: "empty_page", items: 0 });
    body = "";
    const text = parse(await o.call("get", { connector: "offsetted", path: "/r", all: true }));
    expect(text.pages).toMatchObject({ complete: false, stopped: "no_list" });
  });

  it("all: false is a no-op on any tool", async () => {
    const s = pageServer(3);
    const o = await tc({ fetch: s.fetch, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    expect(parse(await o.call("use", { tool: "echo_ping", args: { all: false } })).ok).toBe(true);
    expect(parse(await o.call("use", { tool: "paged_put", args: { all: false } })).ok).toBe(true);
    const g = parse(await o.call("get", { connector: "echo2", path: "/a", all: false }));
    expect(g.ok).toBe(true);
    expect(g.pages).toBeUndefined();
  });

  it("a tool whose paged request failed says so, not that it made none", async () => {
    const coded = PAGED.replace("id: paged", "id: coded").replace(/tools:[\s\S]*$/, "");
    const mod: ConnectorModule = {
      tools: {
        soft: {
          description: "Falls back to a fixed answer when its read fails.",
          async handler(_a, ctx) {
            const a = await ctx.get("coded", "/rows");
            return { ok: true, data: a.ok ? a.data : { fallback: true } };
          },
        },
      },
    };
    const o = await tc({ fetch: async () => reply(404, { error: "gone" }), builtin: { "coded.yaml": coded }, builtinModules: { coded: mod } });
    const r = parse(await o.call("coded_soft", { all: true }));
    expect(r.ok).toBe(true);
    expect(r.pages_note).toMatch(/failed or was refused/);
    expect(r.pages_note).not.toMatch(/no paged request/);
  });

  it("a merged answer too big for one reply points to save", async () => {
    const s = pageServer(300);
    const o = await tc({ fetch: s.fetch });
    const r = parse(await o.call("get", { connector: "paged", path: "/rows", all: true, max_pages: 120, max_chars: 2000 }));
    expect(r.pages).toMatchObject({ complete: true, items: 300 });
    expect(r.page).toMatchObject({ returned: 0, total: 300 });   // the parameters and pages leave no room for one row
    expect(r.page.hint).toMatch(/larger max_chars.*pass save/);
    const some = parse(await o.call("get", { connector: "paged", path: "/rows", all: true, max_pages: 120, max_chars: 4000 }));
    expect(some.page.next_offset).toBeGreaterThan(0);
    expect(some.page.hint).toMatch(/pass save/);
    const small = parse(await o.call("get", { connector: "echo2", path: "/a", max_chars: 2000 }));
    expect(small.page?.next_offset).toBeUndefined();
  });

  it("no new page starts after the caller aborts", async () => {
    const ctl = new AbortController();
    let calls = 0;
    const fetch: FetchLike = async () => {
      calls++;
      ctl.abort();
      return reply(200, { data: { rows: [{ n: 1 }, { n: 2 }, { n: 3 }] }, page: calls });
    };
    const core = await testCore({ fetch, user: { "paged.yaml": PAGED } });
    const r = await core.pipeline.callAll({ connector: "paged", method: "GET", path: "/rows" }, { ...GET, signal: ctl.signal, pages: { max: 50 } });
    expect(calls).toBe(1);
    expect(r.ok).toBe(true);
    expect(r.pages).toMatchObject({ fetched: 1, complete: false, stopped: "aborted", next: { param: "page", value: "2" } });
  });
});

describe("paginate format", () => {
  const base = "sonbal: 1\nid: x\nkind: http\nhosts: { default: https://x.test }\n";
  it("accepts the three types and checks their fields", () => {
    expect(parseConnector(base + "paginate: { type: page, param: p, size_param: n, size: 100, items: list }\n", "x").errors).toEqual([]);
    expect(parseConnector(base + "paginate: { type: cursor, param: c, next: meta.next, items: data }\n", "x").errors).toEqual([]);
    expect(parseConnector(base + "paginate: { type: offset, param: o, items: \".\" }\n", "x").errors).toEqual([]);
    expect(parseConnector(base + "paginate: { type: cursor, param: c, items: data }\n", "x").errors[0]!.message).toMatch(/next/);
    expect(parseConnector(base + "paginate: { type: page, param: p, next: x, items: data }\n", "x").errors[0]!.message).toMatch(/cursor/);
    expect(parseConnector(base + "paginate: { type: page, param: p, items: data, size: 0 }\n", "x").errors.length).toBeGreaterThan(0);
    expect(parseConnector(base + "paginate: { type: page, param: p, size_param: p, items: data }\n", "x").errors[0]!.message).toMatch(/differ/);
    expect(parseConnector(base + "paginate: { type: page, param: p, items: data, defaults: { p: \"2\" } }\n", "x").errors[0]!.message).toMatch(/set by paging/);
    expect(parseConnector(base + "paginate: { type: page, param: p, items: data, paths: [api/x] }\n", "x").errors[0]!.message).toMatch(/starts with \//);
    expect(parseConnector(base + "paginate: { type: offset, param: o, items: data, defaults: { $order: \":id\" }, paths: [/r/*] }\n", "x").errors).toEqual([]);
  });

  it("the built-in opendart, datagokr and cftc connectors declare paginate", () => {
    for (const [id, file, type] of [["opendart", "opendart/connector.yaml", "page"], ["datagokr", "datagokr.yaml", "page"], ["cftc", "cftc/connector.yaml", "offset"]] as const) {
      const { def, errors } = parseConnector(readFileSync(`${REPO_CONNECTORS}/${file}`, "utf8"), id);
      expect(errors).toEqual([]);
      expect(def!.paginate?.type).toBe(type);
    }
  });

  it("opendart_filings with all follows page_no and stops at total_count", async () => {
    const seen: Array<string | null> = [];
    const fetch: FetchLike = async (url) => {
      const q = new URL(url).searchParams;
      seen.push(q.get("page_no"));
      const page = Number(q.get("page_no"));
      const size = Number(q.get("page_count"));
      const rows = Array.from({ length: 150 }, (_, n) => ({ rcept_no: String(n) })).slice((page - 1) * size, page * size);
      return reply(200, { status: "000", message: "OK", page_no: page, page_count: size, total_count: 150, total_page: 2, list: rows });
    };
    const o = await tc({ fetch, builtinDir: REPO_CONNECTORS, secrets: { "opendart.default.api_key": "fakeOpendartKey1234567890" } });
    const r = parse(await o.call("opendart_filings", { corp_code: "00126380", all: true }));
    expect(r.ok).toBe(true);
    expect(seen).toEqual(["1", "2"]);
    expect(r.data.rows).toHaveLength(150);   // uniform rows come as a table
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, stopped: "total_reached" });
  });

  it("datagokr with all reads response.body.items.item, one object or an empty string included", async () => {
    let totalCount = 3;
    const fetch: FetchLike = async (url) => {
      const page = Number(new URL(url).searchParams.get("pageNo"));
      const item = totalCount === 0 ? undefined : page === 1 ? [{ n: 1 }, { n: 2 }] : { n: 3 };
      return reply(200, { response: { header: { resultCode: "00", resultMsg: "NORMAL SERVICE." }, body: { numOfRows: 2, pageNo: page, totalCount, items: item === undefined ? "" : { item } } } });
    };
    const o = await tc({ fetch, builtinDir: REPO_CONNECTORS, secrets: { "datagokr.default.service_key": "fakeServiceKey1234567890" } });
    const path = "/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2";
    const r = parse(await o.call("get", { connector: "datagokr", path, params: { resultType: "json", numOfRows: 2 }, all: true }));
    expect(r.ok).toBe(true);
    expect(r.data.response.body.items.item).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(r.pages).toMatchObject({ fetched: 2, complete: true, stopped: "total_reached", total: 3 });
    // Nothing matched: items is "" and totalCount 0.
    totalCount = 0;
    const none = parse(await o.call("get", { connector: "datagokr", path, params: { resultType: "json", likeSrtnCd: "999999" }, all: true }));
    expect(none.data.response.body.items.item).toEqual([]);
    expect(none.pages).toMatchObject({ fetched: 1, complete: true, stopped: "total_reached", items: 0 });
    // A service outside the FSC paths answers in one page.
    const other = parse(await o.call("get", { connector: "datagokr", path: "/B552015/NpsBplcInfoInqireServiceV2/getBassInfoSearchV2", all: true }));
    expect(other.pages).toMatchObject({ complete: true, stopped: "not_paged" });
    // One that says itself that it has more was called whole: 1,000 of the 2,022 sales of a month.
    totalCount = 2022;
    const some = parse(await o.call("get", { connector: "datagokr", path: "/B552015/NpsBplcInfoInqireServiceV2/getBassInfoSearchV2", params: { pageNo: 1 }, all: true }));
    expect(some.pages).toMatchObject({ complete: false, stopped: "not_paged", total: 2022 });
    expect(some.pages_note).toContain("2 of 2022 rows");
  });
});
