import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { decodeEntities, plainText } from "../../src/core/plain-text.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const run = async (connector: string, tool: string, args: Record<string, unknown>, json: unknown, secrets?: Record<string, string>) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json }), ...(secrets ? { secrets } : {}) } as never);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { core, env: await core.registry.get(connector)!.module.tools![tool]!.handler(args, core.pipeline.context(connector, undefined, GET)) as any };
};

describe("what a tool leaves of an answer", () => {
  it("plainText drops tags and decodes references, and leaves a bare < alone", () => {
    expect(plainText("<b>코스피</b> &#39;A &amp; B&#39; 1 < 2")).toBe("코스피 'A & B' 1 < 2");
    expect(decodeEntities("&nope; &#0; &hellip;")).toBe("&nope; &#0; …");
  });

  it("result.plain: a search excerpt has no markup", async () => {
    const { env } = await run("wikivoyage", "search", { query: "Kyoto" }, { query: { search: [{ title: "Kyoto", snippet: '<span class="searchmatch">Kyoto&#039;s</span> sights', wordcount: 1, timestamp: "t", size: 9 }] } });
    expect(env.data).toEqual([{ title: "Kyoto", snippet: "Kyoto's sights", wordcount: 1, timestamp: "t" }]);
  });

  it("a bare number says its unit; treasury says its order", async () => {
    expect((await run("defillama", "tvl", { protocol: "aave" }, 12.5)).env).toMatchObject({ ok: true, data: 12.5, unit: "USD" });
    const { core, env } = await run("treasury", "dataset", { endpoint: "v2/a/b" }, { data: [{ record_date: "2001-01-31" }] });
    expect(env.order).toContain("newest first");
    expect(core.requests[0]!.url.searchParams.get("sort")).toBe("-record_date");
  });

  it("kbland_search keeps a complex's number, name and place, not the site's own search columns", async () => {
    const row = { COMPLEX_NO: "186", HSCM_NM: "은마", NEWADDRESS: "서울", HSCM_TAG: "a,b,c", COLLECTION: "CRW", OBJ_IDNFR: "K" };
    const { env } = await run("kbland", "search", { query: "은마" }, { dataHeader: { resultCode: "10000" }, dataBody: { data: { data: { HSCM: { data: [row], totcnt: "1" }, VILLA: { data: [row] } }, fltrMap: {} }, resultCode: 11000 } });
    const kept = { COMPLEX_NO: "186", HSCM_NM: "은마", NEWADDRESS: "서울" };
    expect(env.data.dataBody.data).toEqual({ data: { HSCM: { data: [kept], totcnt: "1" }, VILLA: { data: [kept] } } });
  });
});
