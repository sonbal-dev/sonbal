// The brokers' own API lists (CatalogEntry): describe(connector, search) and find reach the functions that have no
// tool of their own, so an agent can learn a TR code and its path without reading the provider's site.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { CatalogEntry } from "../../src/connectors/api.js";
import { searchCatalog } from "../../src/connectors/catalog.js";
import { catalogFileOf } from "../../src/connectors/registry.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO, ECHO2 } from "../helpers/fixtures.js";

const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=x", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=a", approvalUrl: () => "http://127.0.0.1:7662/?t=p" };
const REGISTER: Parameters<typeof connect>[0] extends infer O ? O extends { register?: infer R } ? R : never : never = (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
const tc = () => connect({ core: REAL, register: REGISTER });

const REAL = { builtinDir: join(__dirname, "..", "..", "connectors"), builtinModules: BUILTIN_MODULES };
const SIZES: Record<string, number> = { kiwoom: 337, kis: 271, dbsec: 113, nhplug: 55, binance: 727, bybit: 449, okx: 237, upbit: 63, bithumb: 42, hyperliquid: 35, defillama: 29,
  coingecko: 111, twelvedata: 187, deribit: 187, dbnomics: 9, treasury: 186, fred: 31, alphavantage: 127, krx: 31, opendart: 85, massive: 140, finnhub: 117, cmc: 115, openrouter: 213, tiingo: 40, kbland: 568, naverland: 315, naverpresale: 30 };
const catalogOf = (id: string): CatalogEntry[] => {
  const dir = join(REAL.builtinDir, id, "connector.yaml");
  const file = JSON.parse(readFileSync(catalogFileOf(existsSync(dir) ? dir : join(REAL.builtinDir, `${id}.yaml`)), "utf8")) as { as_of: string; source: string; apis: CatalogEntry[] };
  // Every built-in list says when and from what it was generated (scripts/update-catalogs.py).
  expect(file.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(file.source).toMatch(/\S/);
  return file.apis;
};

describe("connector API catalogs", () => {
  it("each provider's list sits beside its definition (apis.json), with paths that start with / and a name", () => {
    const sizes = Object.fromEntries(Object.keys(SIZES).map((id) => [id, catalogOf(id).length]));
    expect(sizes).toEqual(SIZES);
    for (const id of Object.keys(SIZES)) {
      for (const e of catalogOf(id)) {
        expect(e.path, `${id} ${e.id}`).toMatch(/^\//);
        expect(e.name.length, `${id} ${e.id}`).toBeGreaterThan(0);
      }
    }
  });

  it("the build ships every API list with the definitions (scripts/connector-files.mjs, used by build.mjs)", async () => {
    // @ts-expect-error a plain .mjs build helper without types
    const { shipsConnectorFile } = (await import("../../scripts/connector-files.mjs")) as { shipsConnectorFile: (f: string) => boolean };
    const files = readdirSync(REAL.builtinDir, { recursive: true, encoding: "utf8" }).map((f) => f.replace(/\\/g, "/"));
    const lists = files.filter((f) => f.endsWith("apis.json"));
    expect(lists.length).toBe(Object.keys(SIZES).length);
    for (const f of lists) expect(shipsConnectorFile(f), f).toBe(true);
    expect(shipsConnectorFile("binance/index.ts")).toBe(false);
  });

  it("search: every word must appear; Korean words match inside compound names; an exact id comes first", () => {
    const kiwoom = catalogOf("kiwoom");
    expect(searchCatalog(kiwoom, "ka10001")[0]!.entry).toMatchObject({ id: "ka10001", path: "/api/dostk/stkinfo" });
    const fills = searchCatalog(kiwoom, "체결");
    expect(fills.length).toBeGreaterThan(3);
    for (const h of fills) expect(JSON.stringify(h.entry)).toContain("체결");
    expect(searchCatalog(kiwoom, "체결 zzzz")).toEqual([]);
    expect(searchCatalog(catalogOf("binance"), "funding rate")[0]!.entry.path).toMatch(/fundingRate/i);
  });

  it("a user connector's <id>.apis.json is read too; a file that is not a list of entries is reported and left out", async () => {
    const list = JSON.stringify([{ id: "q1", method: "GET", path: "/q", name: "Quote one", group: "g", fields: {} }]);
    const c = await connect({ core: { user: { "echo.yaml": ECHO, "echo.apis.json": list, "echo2.yaml": ECHO2, "echo2.apis.json": "{\"no\": 1}" } }, register: REGISTER });
    const r = JSON.parse(text(await c.call("describe", { connector: "echo", search: "quote" })));
    expect(r.data.apis[0]).toMatchObject({ id: "q1", path: "/q" });
    const bad = JSON.parse(text(await c.call("describe", { connector: "echo2", search: "x" })));
    expect(bad).toMatchObject({ ok: false, cause: "bad_request" });
    const st = JSON.parse(text(await c.call("status", {})));
    expect(JSON.stringify(st)).toContain("API list left out");
  });

  it("a list with a header says where it came from: describe and find show its date, source and doc links", async () => {
    const list = JSON.stringify({
      as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api",
      apis: [
        { id: "q1", method: "GET", path: "/q", name: "Quote one", group: "g", fields: {}, doc: "https://docs.example.test/api/q1" },
        { id: "q2", method: "GET", path: "/q2", name: "Quote two", group: "g", fields: {} },
      ],
    });
    const c = await connect({ core: { user: { "echo.yaml": ECHO, "echo.apis.json": list } }, register: REGISTER });
    const r = JSON.parse(text(await c.call("describe", { connector: "echo", search: "quote" })));
    expect(r.data.list).toEqual({ as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api" });
    expect(r.data.apis.find((x: { id: string }) => x.id === "q1").doc).toBe("https://docs.example.test/api/q1");
    expect(r.data.apis.find((x: { id: string }) => x.id === "q2").doc).toBeUndefined();
    const plain = JSON.parse(text(await c.call("describe", { connector: "echo" })));
    expect(plain.data.api_catalog).toMatchObject({ count: 2, as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api" });
    const f = JSON.parse(text(await c.call("find", { query: "quote two" })));
    expect(f.data.find((x: { api_id?: string }) => x.api_id === "q2")).toMatchObject({ doc: "https://docs.example.test/api", as_of: "2026-12-13" });
  });

  it("describe(connector, search) answers matching functions with their fields; describe without it names the catalog", async () => {
    const c = await tc();
    const plain = JSON.parse(text(await c.call("describe", { connector: "dbsec" })));
    expect(plain.data.api_catalog).toMatchObject({ count: 113 });
    expect(plain.data.api_catalog.how).toContain('"search"');
    const r = JSON.parse(text(await c.call("describe", { connector: "dbsec", search: "일차트" })));
    expect(r.data.apis[0]).toMatchObject({ id: "CHARTDAY", method: "POST", path: "/api/v1/quote/kr-chart/day" });
    expect(Object.keys(r.data.apis[0].fields)).toContain("InputIscd1");
    const none = JSON.parse(text(await c.call("describe", { connector: "yahoo", search: "x" })));
    expect(none).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("find lists catalog functions after connectors and tools, with where to call them", async () => {
    const c = await tc();
    const r = JSON.parse(text(await c.call("find", { query: "주식기본정보" })));
    const api = r.data.find((e: { type: string; connector?: string }) => e.type === "api" && e.connector === "kiwoom");
    expect(api).toMatchObject({ api_id: "ka10001", path: "/api/dostk/stkinfo", method: "POST" });
    const only = JSON.parse(text(await c.call("find", { query: "balance", kind: "api" })));
    expect(only.data.length).toBeGreaterThan(0);
    for (const e of only.data) expect(e.type).toBe("api");
  });
});
