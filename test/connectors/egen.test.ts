// egen_open_now: only what is open now, the nearest first, and no page more than needed.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const row = (TITLE: string, DISTANCE2: number, OPERATIONYN = "Y") => ({ TITLE, DISTANCE2, OPERATIONYN, TOTAL_CNT: 40, TEL: "02-1", ADDRROAD: "길 1", TUESDAY: "09:00~18:00", WEDNESDAY: "09:00~22:00", CATEGORY2: "의원" });
async function run(args: Record<string, unknown>, pages: unknown[][]) {
  const forms: Array<Record<string, string>> = [], paths: string[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey123456" }, respond: (r) => {
    if (r.url.host.includes("kakao")) return { status: 200, json: { documents: r.url.searchParams.get("query") === "없는곳" ? [] : [{ place_name: "화곡역", address_name: "서울 강서구", x: "126.84", y: "37.54" }] } };
    paths.push(r.url.pathname); forms.push(Object.fromEntries(new URLSearchParams(r.body!)));
    return { status: 200, json: { list: pages[forms.length - 1] ?? [] } };
  } });
  const env = await c.registry.get("egen")!.module.tools!.open_now!.handler(args, c.pipeline.context("egen", undefined, { tool: "egen_open_now", session: TEST_SESSION, mode: "get" }));
  return { env, data: env.data as Record<string, any>, forms, paths };
}

describe("egen_open_now", () => {
  it("lists the open ones nearest first and stops at the first closed one", async () => {
    const full = Array.from({ length: 10 }, (_, i) => row(`p${i}`, 3 - i / 10));
    const { env, data, forms, paths } = await run({ lat: 37.5, lon: 126.8 }, [full, [row("near", 0.2), row("shut", 0.1, "N")], [row("never", 0)]]);
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(paths[0]).toBe("/egen/retrieve_pharmacy_list.do");
    expect(forms.map((f) => f.currentPageNum)).toEqual(["1", "2"]);
    expect(data).toMatchObject({ open_now: 11, of: 40 });
    expect(data.list[0]).toMatchObject({ name: "near", km: 0.2, hours_today: "09:00~22:00" });
    expect(JSON.stringify(data)).not.toContain("shut");
  });
  it("finds a place by its name, and a clinic by its department", async () => {
    const { data, forms } = await run({ place: "화곡역", kind: "hospital", department: "소아과" }, [[row("c", 1)]]);
    expect(forms[0]).toMatchObject({ lat: "37.54", lon: "126.84", prtcode: "D002" });
    expect(data.near).toContain("화곡역");
  });
  it("names the ones that open first when nothing is open now", async () => {
    const later = (n: string, km: number, hours: string) => ({ ...row(n, km, "N"), TUESDAY: hours, WEDNESDAY: hours, THURSDAY: hours });
    const { data, forms } = await run({ lat: 1, lon: 1 }, [[row("x", 1, "N")], [later("ten", 0.1, "10:00~18:00"), later("nine", 0.9, "09:00~18:00"), later("over", 0.2, "00:00~00:01"), later("none", 0.3, "")]]);
    expect(forms.at(-1)).toMatchObject({ order: "distance" });
    expect(data.opens_next.map((r: { name: string }) => r.name)).toEqual(["nine", "ten"]);
  });
  it("says what to do when nothing is open, and refuses what it cannot look up", async () => {
    expect((await run({ lat: 1, lon: 1 }, [[row("x", 1, "N")]])).env).toMatchObject({ ok: true, data: { open_now: 0, list: [] }, note: expect.stringMatching(/119/) });
    for (const a of [{}, { place: "없는곳" }, { lat: 1, lon: 1, km: 5 }, { lat: 1, lon: 1, kind: "hospital", department: "점집" }]) expect((await run(a, [])).env, JSON.stringify(a)).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
