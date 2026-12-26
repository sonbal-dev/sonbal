// kakao_places writes out the call that reads the places' scores; a place nobody chooses by score has none.
import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("restaurants come with the batch that reads their score, reviews and hours; a district office does not", async () => {
  const place = (id: number, group: string) => ({ place_name: `p${id}`, category_group_name: group, place_url: `http://place.map.kakao.com/${id}` });
  let documents = Array.from({ length: 8 }, (_, i) => place(i + 1, "음식점"));
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: () => ({ status: 200, json: { meta: { total_count: 8 }, documents } }) });
  const ask = () => core.registry.get("kakao")!.module.tools!.places!.handler({ query: "홍대 라멘" }, core.pipeline.context("kakao", undefined, GET));
  const hint = String((await ask()).hints);
  const calls = (JSON.parse(/batch\((\{.*\})\);/.exec(hint)![1]!) as { calls: { tool: string; args: { url: string } }[] }).calls;
  expect(calls.map((c) => `${c.tool} ${c.args.url}`)).toEqual([1, 2, 3, 4, 5].map((n) => `read_url https://place.map.kakao.com/${n}`));
  documents = [place(9, "공공기관")];
  expect((await core.registry.get("kakao")!.module.tools!.places!.handler({ query: "마포구청" }, core.pipeline.context("kakao", undefined, GET))).hints).toBeUndefined();
});
