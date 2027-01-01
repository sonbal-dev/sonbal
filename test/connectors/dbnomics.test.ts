import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("dbnomics_series gives the values as rows and says when they stopped", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => ({ status: 200, json: { dataset: { attributes_values_labels: { UNIT: [["A", "a unit"]] } }, series: { num_found: 1, docs: [{ "@frequency": "monthly", provider_code: "BIS", dataset_code: "WS_CBPOL", series_code: "M.KR", series_name: "Monthly – Korea", period: r.url.pathname.endsWith("OLD") ? ["2021-01", "2021-02"] : ["2023-09", "2023-10"], value: [3.5, "NA"] }] } } }) });
  const run = (series_id: string) => core.registry.get("dbnomics")!.module.tools!.series!.handler({ series_id }, core.pipeline.context("dbnomics", undefined, GET));
  const env = await run("BIS/WS_CBPOL/M.KR"); expect(env.data).toMatchObject({ provider: "BIS", series_code: "M.KR", observations: [{ period: "2023-09", value: 3.5 }, { period: "2023-10", value: null }] }); expect(JSON.stringify(env)).not.toContain("a unit"); expect(env.hints).toBeUndefined();
  expect(JSON.stringify((await run("BIS/WS_CBPOL/OLD")).hints)).toContain("The newest period here is 2021-01");
});
