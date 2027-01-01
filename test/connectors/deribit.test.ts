import { expect, it } from "vitest";
import { partsOf } from "../../connectors/deribit.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("an option's name gives its expiry, strike and type; a future's gives none", () => {
  expect(partsOf("BTC-29JAN27-90000-C")).toEqual({ expiry: "2027-01-29", strike: 90000, type: "call" });
  expect(partsOf("XRP_USDC-8JAN27-0d525-P")).toEqual({ expiry: "2027-01-08", strike: 0.525, type: "put" });
  for (const n of ["BTC-PERPETUAL", "BTC-26MAR27", "BTC-FS-26MAR27_PERP", undefined]) expect(partsOf(n)).toBeUndefined();
});
it("book_summary has them as columns beside what Deribit sends, and says how to add up by them", async () => {
  const say = async (names: string[]) => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { jsonrpc: "2.0", result: names.map((instrument_name, i) => ({ instrument_name, open_interest: i + 1 })) } }) });
    return core.registry.get("deribit")!.module.tools!.book_summary!.handler({ currency: "BTC", kind: "option" }, core.pipeline.context("deribit", undefined, GET));
  };
  const r = await say(["BTC-29JAN27-90000-C", "BTC-29JAN27-40000-P"]);
  expect(r.data).toEqual([{ instrument_name: "BTC-29JAN27-90000-C", expiry: "2027-01-29", strike: 90000, type: "call", open_interest: 1 }, { instrument_name: "BTC-29JAN27-40000-P", expiry: "2027-01-29", strike: 40000, type: "put", open_interest: 2 }]);
  expect(r.note).toContain("put/call ratio");
  const f = await say(["BTC-PERPETUAL"]); expect(f.data).toEqual([{ instrument_name: "BTC-PERPETUAL", open_interest: 1 }]); expect(f.note).toBeUndefined();
});
