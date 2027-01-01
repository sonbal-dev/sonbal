import { expect, it } from "vitest";
import { inOrderOfTime } from "../../connectors/oecd.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const H = "DATAFLOW,REF_AREA,TIME_PERIOD,OBS_VALUE";
it("the observations of each OECD series come in order of time", async () => {
  const csv = [H, "F,KOR,2026-11,3", "F,KOR,1994-02,1", "F,USA,2026-10,9", "F,KOR,2026-10,2", "F,USA,2025-01,8", ""].join("\r\n");
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, text: csv, headers: { "content-type": "text/csv" } }) });
  const env = await core.registry.get("oecd")!.module.tools!.data!.handler({ dataflow: "A,B", key: "KOR+USA" }, core.pipeline.context("oecd", undefined, GET));
  expect(String(env.data).split("\r\n")).toEqual([H, "F,KOR,1994-02,1", "F,KOR,2026-10,2", "F,KOR,2026-11,3", "F,USA,2025-01,8", "F,USA,2026-10,9", ""]);
  expect(inOrderOfTime('A,Area,TIME_PERIOD\nK,"Korea, Rep.",2025\nK,"Korea, Rep.",2024')).toBe('A,Area,TIME_PERIOD\nK,"Korea, Rep.",2024\nK,"Korea, Rep.",2025');
  for (const same of ["{\"a\":1}", "a,b\n2,1\n1,2", 'A,TIME_PERIOD\n"x\ny",2\nz,1']) expect(inOrderOfTime(same)).toBe(same);
});
