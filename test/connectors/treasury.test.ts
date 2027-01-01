import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("treasury_dataset gives the newest first unless an order is given, and goes without where the column is missing", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => (r.url.pathname.endsWith("/odd") && r.url.searchParams.has("sort") ? { status: 400, json: { error: "Invalid Query Param" } } : { status: 200, json: { data: [{ record_date: "2026-12-30" }], meta: { "total-count": 8464 } } }) });
  const run = (args: Record<string, unknown>) => core.registry.get("treasury")!.module.tools!.dataset!.handler(args, core.pipeline.context("treasury", undefined, GET));
  const sorts = (): Array<string | null> => core.requests.splice(0).map((r) => r.url.searchParams.get("sort"));
  expect((await run({ endpoint: "v2/debt" })).note).toContain("newest first"); expect(sorts()).toEqual(["-record_date"]);
  await run({ endpoint: "v2/debt", sort: "record_date" }); await run({ endpoint: "v2/debt", columns: "amt" }); await run({ endpoint: "v2/debt", columns: "record_date, amt" }); expect(sorts()).toEqual(["record_date", null, "-record_date"]);
  expect((await run({ endpoint: "v2/odd" })).ok).toBe(true); expect(sorts()).toEqual(["-record_date", null]);
});

it("an auction list that stands still is told, with where the latest results are", async () => {
  const at = async (auction_date: string, args: Record<string, unknown> = {}) => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { data: [{ record_date: auction_date, auction_date }], meta: { "total-count": 1 } } }) });
    return String((await core.registry.get("treasury")!.module.tools!.dataset!.handler({ endpoint: "v1/accounting/od/auctions_query", ...args }, core.pipeline.context("treasury", undefined, GET))).note ?? "");
  };
  expect(await at("2023-08-01")).toMatch(/the newest auction here is of 2023-08-01.*TA_WS\/securities\/auctioned/); expect(await at("2023-08-01", { sort: "-auction_date" })).toContain("stands still");
  expect(await at("2023-08-01", { filter: "auction_date:lte:2023-08-01" })).not.toContain("stands still"); expect(await at("2023-11-13")).not.toContain("stands still");
  // As a model asked: the notes of ten years since a year ago.
  const asked = { filter: "original_security_term:eq:10-Year,auction_date:gte:2022-12-01", sort: "-auction_date", columns: "auction_date,high_yield" };
  expect(await at("2023-08-01", asked)).toContain("stands still"); expect(await at("2023-10-12", asked)).not.toContain("stands still");
});
