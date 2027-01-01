import { describe, expect, it } from "vitest";
import { nearest, properNames } from "../../src/mcp/names.js";

const list = [{ def: { id: "upbit", hosts: { default: "https://api.upbit.com" } } }, { def: { id: "fred", hosts: { default: "https://api.stlouisfed.org" } } }];
const core = { registry: { list: () => list, get: (id: string) => list.find((c) => c.def.id === id) } } as never;
const put = (tool: string, args: unknown, input: Record<string, unknown> = {}) => properNames(core, tool, args, input);

describe("a guessed argument name is taken as the tool's own", () => {
  it("use and batch items: name and arguments", () => {
    expect(put("use", { name: "upbit_ticker", arguments: { markets: "KRW-BTC" } })).toEqual({ tool: "upbit_ticker", args: { markets: "KRW-BTC" } });
    expect(put("batch", { calls: [{ name: "get", arguments: { connector: "fred", path: "/x" } }] })).toEqual({ calls: [{ tool: "get", args: { connector: "fred", path: "/x" } }] });
  });
  it("a name given both ways, or two guesses for one, stays as it is and is refused later", () => {
    expect(put("use", { tool: "a", name: "b" })).toEqual({ tool: "a", name: "b" });
    expect(put("use", { name: "a", tool_name: "b" })).toEqual({ name: "a", tool_name: "b" });
  });
  it("describe asked with a query, find with max_results", () => {
    expect(put("describe", { query: "dbnomics" })).toEqual({ connector: "dbnomics" });
    expect(put("find", { query: "news", max_results: "10" })).toEqual({ query: "news", limit: "10" });
  });
  it("a tool asked of describe as if it were a connector; use by id; a script for browser_run", () => {
    expect(put("describe", { connector: "upbit upbit_ticker" })).toEqual({ connector: "upbit", tool: "upbit_ticker" });
    expect(put("describe", { connector: "upbit_ticker" })).toEqual({ connector: "upbit", tool: "upbit_ticker" });
    for (const connector of ["upbit", "nothing here", "zzz_ticker"]) expect(put("describe", { connector })).toEqual({ connector });
    expect(put("use", { id: "upbit_ticker" })).toEqual({ tool: "upbit_ticker" });
    expect(put("browser_run", { script: "return 1" })).toEqual({ code: "return 1" });
  });
  it("a tool's own argument is not taken for another", () => {
    expect(put("audit_query", { id: "a_1" }, { id: {} })).toEqual({ id: "a_1" });
  });
  it("a whole address on the connector's own host is its path; the connector is found by its host; another host stays", () => {
    expect(put("get", { connector: "upbit", path: "https://api.upbit.com/v1/ticker?markets=KRW-BTC" })).toEqual({ connector: "upbit", path: "/v1/ticker?markets=KRW-BTC" });
    expect(put("get", { url: "https://api.upbit.com/v1/ticker" })).toEqual({ connector: "upbit", path: "/v1/ticker" });
    for (const path of ["https://api.upbit.com.evil.example/v1", "http://api.upbit.com/v1", "https://u:p@api.upbit.com/v1", "https://api.stlouisfed.org/fred"]) {
      expect(put("get", { connector: "upbit", path }), path).toEqual({ connector: "upbit", path });
    }
  });
  it("an address on the connector's second host is taken only where the path leads there: it was sent to the first host without a word", () => {
    const two = { def: { id: "gov", hosts: { default: "https://a.example", files: "https://b.example" }, routes: [{ prefix: "/api/", host: "files" }] } };
    const reg = { registry: { get: (id: string) => (id === "gov" ? two : undefined), list: () => [two] } } as unknown as Parameters<typeof properNames>[0];
    const ask = (args: Record<string, unknown>) => properNames(reg, "get", args, {});
    expect(ask({ connector: "gov", path: "https://b.example/api/x?n=1" })).toEqual({ connector: "gov", path: "/api/x?n=1" }); expect(ask({ url: "https://b.example/api/x" })).toEqual({ connector: "gov", path: "/api/x" });
    expect(ask({ connector: "gov", path: "https://a.example/svc" })).toEqual({ connector: "gov", path: "/svc" });
    for (const host of ["files", "b.example", "https://b.example/"]) expect(ask({ connector: "gov", host, path: "/api/x" }), host).toEqual({ connector: "gov", path: "/api/x" });
    for (const [host, path] of [["files", "/svc"], ["default", "/api/x"], ["c.example", "/svc"]] as const) expect(ask({ connector: "gov", host, path }), host).toEqual({ connector: "gov", host, path });
    for (const path of ["https://b.example/svc", "https://a.example/api/x"]) expect(ask({ connector: "gov", path }), path).toEqual({ connector: "gov", path });
  });
  it("inside use the same holds, so a token's rules see the real path", () => {
    expect(put("use", { tool: "get", args: { id: "upbit", url: "https://api.upbit.com/v1/orders" } })).toEqual({ tool: "get", args: { connector: "upbit", path: "/v1/orders" } });
  });
});

describe("nearest", () => {
  it("names what was most likely meant", () => {
    const ids = ["opendart", "naverland", "naver", "upbit", "kis", "ecos"];
    expect(nearest("dart", ids)).toEqual(["opendart"]);
    expect(nearest("naver_land", ids)[0]).toBe("naverland");
    expect(nearest("upbitt", ids)).toEqual(["upbit"]);
    expect(nearest("weather", ids)).toEqual([]);
  });
});
