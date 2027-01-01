import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { FetchLike } from "../../src/core/types.js";
import { VERSION } from "../../src/version.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { connect, text, type ConnectOptions, type Connected } from "../helpers/mcp.js";
import { ECHO, ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";

const KEY = { "echo.default.token": "fakeEchoToken123456" };
let links: AdminLinks;

async function tc(core: NonNullable<ConnectOptions["core"]> = {}, route: ConnectOptions["route"] = "local"): Promise<Connected> {
  return connect({
    core: { builtinDir: REPO_CONNECTORS, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, ...core },
    route,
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

beforeEach(() => {
  links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
});

describe("batch", () => {
  it("batch runs reads in parallel and keeps each result's own failure", async () => {
    // Every request waits until all three are in flight: a serial run never gets there and the gate gives up.
    let inflight = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fetch: FetchLike = async (url) => {
      if (++inflight === 3) release();
      await Promise.race([gate, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("calls were not parallel")), 3000))]);
      return url.endsWith("/c") ? reply(500, { error: "boom" }) : reply(200, { path: new URL(url).pathname });
    };
    const o = await tc({ fetch });
    const r = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "echo2", path: "/a" } },
      { tool: "get", args: { connector: "echo2", path: "/b" } },
      { tool: "get", args: { connector: "echo2", path: "/c" } },
    ] }));
    expect(r.ok).toBe(true);
    expect(r.data.map((x: { i: number }) => x.i)).toEqual([0, 1, 2]);
    expect(r.data[0]).toMatchObject({ tool: "get", ok: true, data: { path: "/a" } });
    expect(r.data[1]).toMatchObject({ ok: true, data: { path: "/b" } });
    expect(r.data[2]).toMatchObject({ ok: false, cause: "upstream_error" });
    for (const x of r.data) {
      expect(typeof x.audit_id).toBe("string");
      expect(x.source).toBeTruthy();
    }
    expect(r.data[0].audit_id).not.toBe(r.data[1].audit_id);
  });

  it("batch runs a connector tool by name, also one hidden by exposure core, and pages over the list", async () => {
    const o = await tc({ secrets: KEY, config: "tools:\n  exposure: core\n" });
    const r = parse(await o.call("batch", { calls: [{ tool: "echo_ping" }, { tool: "echo_ping" }, { tool: "echo_ping" }], max_chars: 2000 }));
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.data[0]).toMatchObject({ i: 0, tool: "echo_ping", ok: true });
    const all = parse(await o.call("batch", { calls: [{ tool: "echo_ping" }, { tool: "echo_ping" }, { tool: "echo_ping" }], fields: ["i", "ok"] }));
    expect(all.data).toEqual([{ i: 0, ok: true }, { i: 1, ok: true }, { i: 2, ok: true }]);
  });

  it("batch pages over its item list even with 3 items and one big row list", async () => {
    const fetch: FetchLike = async (url) => {
      const p = new URL(url).pathname;
      return reply(200, Array.from({ length: p === "/big" ? 60 : 35 }, (_, n) => ({ n, k: "x".repeat(8) })));
    };
    const o = await tc({ fetch });
    const calls = ["/a", "/big", "/c"].map((path) => ({ tool: "get", args: { connector: "echo2", path } }));
    const seen: number[] = [];
    let offset: number | undefined;
    let pages = 0;
    for (;;) {
      const r = parse(await o.call("batch", { calls, fmt: "json", max_chars: 2000, ...(offset !== undefined ? { offset } : {}) }));
      pages++;
      expect(r.page.list_path).toBe("data");
      expect(r.data.length).toBeGreaterThan(0);
      for (const x of r.data) {
        expect(x.ok).toBe(true);
        if (x.i === 1) expect(x.data).toHaveLength(60);      // an item is never cut
        seen.push(x.i);
      }
      if (r.page.next_offset === undefined) break;
      if (pages === 1) expect(r.page.next_offset).toBe(r.data.length);
      offset = r.page.next_offset;
      expect(pages).toBeLessThan(5);
    }
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(seen).toEqual([0, 1, 2]);
  });

  it("batch narrows an item's own rows with fields and where inside its args", async () => {
    const rows = [{ sym: "BTC", px: 1, vol: 9 }, { sym: "ETH", px: 2, vol: 8 }, { sym: "XRP", px: 3, vol: 7 }];
    const fetch: FetchLike = async () => reply(200, { result: { list: rows } });
    const o = await tc({ fetch });
    const r = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "echo2", path: "/a", fields: ["sym", "px"], where: { sym: ["btc", "xrp"] } } },
      { tool: "get", args: { connector: "echo2", path: "/b" } },
    ] }));
    expect(r.data[0].ok).toBe(true);
    expect(r.data[0].data).toEqual({ result: { list: [{ sym: "BTC", px: 1 }, { sym: "XRP", px: 3 }] } });
    expect(r.data[0].narrowed).toMatchObject({ list_path: "data['result']['list']", fields: ["sym", "px"], total_before_filter: 3, returned: 2 });
    expect(r.data[1].data).toEqual({ result: { list: rows } });
    // A where condition of an unknown kind fails that item with the grammar; the other items go on.
    const bad = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "echo2", path: "/a", where: { sym: { sounds_like: "bt" } } } },
      { tool: "get", args: { connector: "echo2", path: "/b" } },
    ] }));
    expect(bad.data[0]).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining('"~') });
    expect(bad.data[1].ok).toBe(true);
  });

  it("batch saves an item to its own file when save is inside its args, and returns only that item's summary", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ sym: `S${i}`, px: i }));
    const fetch: FetchLike = async () => reply(200, { result: { list: rows } });
    const o = await tc({ fetch });
    const r = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "echo2", path: "/a", save: "a.csv" } },
      { tool: "get", args: { connector: "echo2", path: "/b", save: "b.json" } },
      { tool: "get", args: { connector: "echo2", path: "/c" } },
    ] }));
    expect(r.data[0]).toMatchObject({ ok: true, data: { rows: 50, columns: ["sym", "px"] } });
    expect(String(r.data[0].data.saved)).toMatch(/a\.csv$/);
    expect(String(r.data[1].data.saved)).toMatch(/b\.json$/);
    expect(r.data[1].data.head.length).toBeLessThanOrEqual(5);
    // the item kept in the answer has its rows as a table, as it would on its own; fmt: "json" keeps them as they are
    expect(r.data[2]).toMatchObject({ data: { result: { list: { columns: ["sym", "px"], rows: rows.map((x) => [x.sym, x.px]) } } }, format: expect.stringContaining("table") });
    const plain = parse(await o.call("batch", { calls: [{ tool: "get", args: { connector: "echo2", path: "/c" } }], fmt: "json" }));
    expect(plain.data[0].data).toEqual({ result: { list: rows } });
  });

  it("a batch saved as .csv is one table of all the calls' rows, each with what tells its call apart; long items have sums", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ sym: `S${i}`, px: i }));
    const fetch: FetchLike = async (u) => (String(u).includes("month=3") ? reply(500, { error: "down" }) : reply(200, { result: { list: rows } }));
    const o = await tc({ fetch });
    const calls = [1, 2, 3].map((month) => ({ tool: "get", args: { connector: "echo2", path: "/a", params: { month } } }));
    const r = parse(await o.call("batch", { calls, save: "all.csv" }));
    expect(r.data).toMatchObject({ rows: 80, columns: ["month", "sym", "px"] });
    expect(JSON.stringify(r)).toContain("not in the file: call 2");
    expect(readFileSync(String(r.data.saved), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).slice(0, 2)).toEqual(["month,sym,px", "1,S0,0"]);
    const shown = parse(await o.call("batch", { calls: calls.slice(0, 2) }));
    expect(shown.data[1].numbers).toMatchObject({ of: "all 40 rows", px: { count: 40, sum: 780, mean: 19.5 } });
  });

  it("max_chars inside an item's args is left out and said; an offset there is refused, since the first rows would pass for the asked ones", async () => {
    const o = await tc();
    const r = parse(await o.call("batch", { calls: [
      { tool: "get", args: { connector: "echo2", path: "/x", offset: 5 } },
      { tool: "get", args: { connector: "echo2", path: "/ok", max_chars: 2000 } },
    ] }));
    expect(r.data[0]).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.data[0].error).toMatch(/^Call 0: offset in an item.*whole batch/);
    expect(r.data[1]).toMatchObject({ ok: true, batch_note: expect.stringContaining("max_chars not used here") });
    expect(o.core.requests.map((q) => q.url.pathname)).toEqual(["/ok"]);
  });

  it("a long answer leaves room for the ones after it, and says what it left out and how to get it", async () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({ i, name: `row ${i}`, pad: "x".repeat(60) }));
    const fetch: FetchLike = async (url) => reply(200, String(url).includes("/long") ? rows : { small: true });
    const o = await tc({ fetch });
    const get = (path: string) => ({ tool: "get", args: { connector: "echo2", path } });
    const r = parse(await o.call("batch", { calls: [get("/a"), get("/long1"), get("/b"), get("/long2"), get("/c")], max_chars: 12_000 }));
    expect(r.data).toHaveLength(5);
    expect(r.page?.next_offset).toBeUndefined();
    expect(r.data[4].data).toEqual({ small: true });
    for (const i of [1, 3]) {
      expect(r.data[i].page).toMatchObject({ total: 400 });
      expect(r.data[i].page.returned).toBeGreaterThan(20);
      expect(r.data[i].cut).toContain(`on its own with offset: ${r.data[i].page.returned}`);
      expect(r.data[i].page.numbers).toMatchObject({ of: `all ${r.data[i].page.total} rows` });      // the sums of all of them, also those left out
      expect(r.data[i].endpoint).toBeUndefined();
    }
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(12_000);
    // What fits is not touched, and too many long ones are still paged by whole items.
    expect(parse(await o.call("batch", { calls: [get("/a"), get("/long1")], max_chars: 100_000 })).data[1].cut).toBeUndefined();
    const many = parse(await o.call("batch", { calls: Array.from({ length: 10 }, (_, i) => get(`/long${i}`)), max_chars: 9000 }));
    expect(many.page?.next_offset ?? many.truncated).toBeDefined();
  });

  it("batch refuses secret_request and records its items with via batch", async () => {
    const o = await tc();
    const r = parse(await o.call("batch", { calls: [
      { tool: "secret_request", args: { connector: "echo" } },
      { tool: "get", args: { connector: "echo2", path: "/ok" } },
    ] }));
    expect(r.data[0]).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.data[0].error).toMatch(/call it directly/);
    expect(links.open).not.toHaveBeenCalled();
    const rec = (await o.core.audit.query({ connector: "echo2" }))[0]!;
    expect(rec.via).toBe("batch");
  });

  it("a connector with the id all is rejected, because status(all) means every connector", async () => {
    const o = await tc();
    const res = o.core.registry.add("all", ECHO2.replace("id: echo2", "id: all"));
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toMatch(/reserved/);
  });

  it("a cut item keeps the rows its fields picked, not a longer list beside them", async () => {
    const quotes = Array.from({ length: 12 }, (_, i) => ({ sym: `S${i}`, name: "n".repeat(170), px: i }));
    const criteria = Array.from({ length: 60 }, (_, i) => `criterion ${i} ${"y".repeat(40)}`);
    const fetch: FetchLike = async () => reply(200, { result: { criteria, quotes } });
    const o = await tc({ fetch });
    const args = (path: string) => ({ connector: "echo2", path, fields: ["sym", "name"] });
    const r = parse(await o.call("batch", { max_chars: 6000, calls: [{ tool: "get", args: args("/a") }, { tool: "get", args: args("/b") }] }));
    expect(JSON.stringify(r.data[0].data)).toContain("S0");
    expect(r.data[0].narrowed.list_path).toContain("quotes");
  });

  it("an item written as use(<read tool>) runs as that tool, narrowed by its own fields", async () => {
    const o = await tc({ secrets: KEY });
    const r = parse(await o.call("batch", { calls: [
      { tool: "use", args: { tool: "echo_ping" } },
      { tool: "use", args: { tool: "get", args: { connector: "echo", path: "/ok" } } },
    ] }));
    expect(r.data).toMatchObject([{ i: 0, tool: "echo_ping", ok: true }, { i: 1, tool: "get", ok: true }]);
  });

  it("batch refuses a write item without sending it", async () => {
    const o = await tc({ secrets: KEY });
    const r = parse(await o.call("batch", { calls: [
      { tool: "send", args: { connector: "echo", path: "/x", method: "POST", body: { a: 1 } } },
      { tool: "echo_post", args: {} },
      { tool: "use", args: { tool: "echo_post" } },
      { tool: "batch", args: { calls: [{ tool: "echo_ping" }] } },
      { tool: "get", args: { connector: "echo", path: "/ok" } },
    ] }));
    expect(r.ok).toBe(true);
    for (const i of [0, 1, 2, 3]) {
      expect(r.data[i]).toMatchObject({ i, ok: false, cause: "bad_request", error: "batch runs reads only; use send or the tool itself" });
    }
    expect(r.data[4]).toMatchObject({ ok: true });
    expect(o.core.requests.map((q) => q.method)).toEqual(["GET"]);
  });

  it("batch with an unknown tool fails only that item", async () => {
    const o = await tc();
    const r = parse(await o.call("batch", { calls: [{ tool: "nope_nothing" }, { tool: "get", args: { connector: "echo2", path: "/ok" } }] }));
    expect(r.ok).toBe(true);
    expect(r.data[0]).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.data[1]).toMatchObject({ ok: true });
  });

  it("batch is not ok when every item fails", async () => {
    const o = await tc();
    const r = parse(await o.call("batch", { calls: [{ tool: "send", args: {} }] }));
    expect(r).toMatchObject({ ok: false });
    expect(r.data[0].cause).toBe("bad_request");
  });

  it("a few calls over 20 are run too, twenty at a time; more than 40 are refused", async () => {
    const o = await tc();
    const calls = (n: number) => Array.from({ length: n }, (_, i) => ({ tool: "get", args: { connector: "echo2", path: `/x${i}` } }));
    const r = parse(await o.call("batch", { calls: calls(23) }));
    expect(r.data.map((x: any) => [x.i, x.ok])).toEqual(Array.from({ length: 23 }, (_, i) => [i, true]));
    o.core.requests.length = 0;
    expect(parse(await o.call("batch", { calls: calls(41) }))).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("got 41") });
    expect(parse(await o.call("batch", { calls: [] }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(o.core.requests).toEqual([]);
  });

  it("a tool's name as an MCP client writes it (mcp__<server>__<tool>) is that tool, and no way around what a batch refuses", async () => {
    const o = await tc();
    const get = { connector: "echo2", path: "/x" };
    const r = parse(await o.call("batch", { calls: [{ tool: "mcp__sonbal__get", args: get }, { tool: "mcp__sonbal__batch", args: { calls: [] } }, { tool: "mcp__sonbal__send", args: {} }, { tool: "mcp__sonbal__secret_request", args: { connector: "echo2" } }] }));
    expect(r.data.map((x: any) => [x.tool, x.ok])).toEqual([["get", true], ["batch", false], ["send", false], ["secret_request", false]]);
    expect(parse(await o.call("use", { tool: "mcp__claude_ai_Sonbal__get", args: get })).ok).toBe(true);
    expect(parse(await o.call("use", { tool: "mcp__sonbal__nothing_here", args: {} })).error).toContain("Unknown tool");
  });

  it("batch items keep their annotations (tried, adjusted, provider_note) and drop only transport noise", async () => {
    const o = await tc({
      builtinModules: BUILTIN_MODULES,
      secrets: { "tiingo.default.api_key": "fakeTiingoKey123456", "fred.default.api_key": "fakeFredKey123456" },
      respond: (r) => {
        if (r.url.hostname === "query2.finance.yahoo.com") return { status: 429, json: { finance: { error: "Too Many Requests" } } };
        if (r.url.hostname === "api.tiingo.com") {
          return { status: 200, json: [{ date: "2026-01-02T00:00:00.000Z", open: 100, high: 110, low: 90, close: 105, volume: 1000,
            adjOpen: 50, adjHigh: 55, adjLow: 45, adjClose: 52.5, adjVolume: 2000 }] };
        }
        if (r.url.pathname === "/fred/series") return { status: 200, json: { seriess: [{ id: "CUUR0000SA0", title: "CPI", units: "Index", frequency: "Monthly" }] } };
        if (r.url.pathname === "/fred/series/observations") return { status: 200, json: { observations: [{ date: "2026-01-01", value: "300.1" }] } };
        return undefined;
      },
    });
    const r = parse(await o.call("batch", { calls: [
      { tool: "equity_ohlcv", args: { symbol: "AAPL", start: "2026-01-02", end: "2026-01-02" } },
      { tool: "macro_series", args: { series_id: "CUUR0000SA0" } },
    ] }));
    const [eq, mac] = r.data;
    expect(eq).toMatchObject({ ok: true, connector: "tiingo", adjusted: true, frequency: "daily", data: [{ close: 52.5 }] });
    expect(eq.tried).toEqual([expect.objectContaining({ connector: "yahoo", cause: "rate_limited" })]);
    expect(eq.as_of).toEqual({ latest_bar: "2026-01-02" });
    expect(mac).toMatchObject({ ok: true, provider_chosen: "fred", provider_note: expect.stringMatching(/fred mirrors BLS/) });
    for (const x of [eq, mac]) {
      for (const k of ["endpoint", "params", "retrieved_at", "elapsed_ms", "cached", "upstream", "effect", "http_status"]) expect(x).not.toHaveProperty(k);
    }
  });

  it("batch keeps the remote session of its caller", async () => {
    const o = await tc({}, "remote");
    await o.call("batch", { calls: [{ tool: "get", args: { connector: "echo2", path: "/x" } }] });
    const rec = (await o.core.audit.query({ connector: "echo2" }))[0]!;
    expect(rec.tool).toBe("get");
    expect(rec.session.route).toBe("remote");
  });
});

describe("status all", () => {
  it("status all checks every usable connector with a health request", async () => {
    const o = await tc({
      secrets: { "fred.default.api_key": "fakeFredKey123456" },
      respond: (r) => (r.url.pathname === "/fred/series" ? { status: 500, json: { error: "down" } } : undefined),
    });
    const list = o.core.registry.list();
    const checked = list.filter((c) => c.def.kind !== "bundle" && o.core.registry.usable(c.def.id) && c.def.health).map((c) => c.def.id);
    expect(checked).toContain("fred");
    const r = parse(await o.call("status", { connector: "all" }));
    expect(r.ok).toBe(true);
    expect(Object.keys(r.data.results).sort()).toEqual([...checked].sort());
    expect(r.data.results.fred).toMatchObject({ ok: false, cause: "upstream_error", http_status: 500 });
    expect(r.data.checked).toBe(checked.length);
    expect(typeof r.data.results.fred.elapsed_ms).toBe("number");
    expect(r.data.ok).toBe(false);
    // Usable without a health request, and bundles, are listed instead of checked.
    expect(r.data.unchecked).toEqual(expect.arrayContaining(["echo2"]));
    const bundles = list.filter((c) => c.def.kind === "bundle").map((c) => c.def.id);
    expect(bundles.length).toBeGreaterThan(0);
    expect(r.data.unchecked).toEqual(expect.arrayContaining(bundles));
    expect(r.data.unchecked).not.toContain("fred");
    // Every checked connector sent a request (some also fetch a token first); echo2 has no health request and sent none.
    expect(o.core.requests.length).toBeGreaterThanOrEqual(checked.length);
    expect(o.core.requests.some((q) => q.url.host === "echo2.test")).toBe(false);
  });

  it("status all shows a connector that is not usable as not_usable, without a request for it", async () => {
    const o = await tc();
    const r = parse(await o.call("status", { connector: "all" }));
    expect(r.data.not_usable).toContain("fred");
    expect(r.data.results.fred).toBeUndefined();
  });

  it("status all stops waiting for a health request after 30 seconds", async () => {
    vi.useFakeTimers();
    try {
      // The sender's own timeout is 20 s and it retries, so a request is in flight at 30 s; only the caller's abort can stop it then.
      const signals: AbortSignal[] = [];
      const abortedAt: number[] = [];
      const t0 = Date.now();
      const fetch: FetchLike = (_url, init) => new Promise((_res, rej) => {
        signals.push(init.signal!);
        init.signal!.addEventListener("abort", () => { abortedAt.push(Date.now() - t0); rej(new Error("aborted")); });
      });
      const o = await tc({ fetch });
      const pending = o.call("status", { connector: "all" });
      await vi.advanceTimersByTimeAsync(31_000);
      const r = parse(await pending);
      const timed = Object.values(r.data.results as Record<string, { ok: boolean; cause?: string; error?: string }>);
      expect(timed.length).toBeGreaterThan(0);
      for (const x of timed) expect(x).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringMatching(/^timed out after 30 s/) });
      expect(signals.every((s) => s.aborted)).toBe(true);     // nothing is left in flight
      expect(Math.max(...abortedAt)).toBeGreaterThanOrEqual(30_000);   // a request in flight at 30 s was cancelled by the caller
      const sent = signals.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(signals.length).toBe(sent);                      // an abort does not trigger a retry request
    } finally {
      vi.useRealTimers();
    }
  });
});
