import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { inKorea, koreanPlace } from "../../src/connectors/place-name.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const ITEMS: Record<string, { q: string; at?: [number, number]; en?: string; own?: false }> = {
  독도: { q: "Q20317", at: [37.24, 131.87], en: "Liancourt Rocks" }, 강남구: { q: "Q1", at: [37.4967, 127.0275], en: "Gangnam District" }, 발리섬: { q: "Q2", at: [-8.34, 115.09], en: "Bali" },
  후쿠오카시: { q: "Q26600", at: [33.59, 130.4], en: "Fukuoka" }, 홍길동: { q: "Q3" }, 전주시: { q: "Q4", at: [35.82, 127.15], own: false },
};
async function core(down = false) {
  const asked: string[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
    asked.push(r.url.host);
    if (r.url.host.includes("geocoding")) {
      const n = r.url.searchParams.get("name")!, all: Record<string, object[]> = { 독도: [{ name: "독도", latitude: 34.43, longitude: 127.23, country_code: "KR" }], 강남구: [{ name: "강남구렁고개", latitude: 36.24, longitude: 126.93, country_code: "KR" }], 전주시: [{ name: "전주시", latitude: 35.82, longitude: 127.14, population: 650000, country_code: "KR" }] };
      return { status: 200, json: all[n] ? { results: all[n] } : {} };
    }
    if (down && /wiki(?:pedia|data)/.test(r.url.host)) return { status: 429, text: "too many" };
    if (r.url.host === "ko.wikipedia.org") return { status: 200, json: { query: { redirects: [{ from: "전주", to: "전주시" }], pages: r.url.searchParams.get("titles")!.split("|").map((t) => (t === "전주" ? "전주시" : t)).map((title) => (ITEMS[title] ? { title, pageprops: { wikibase_item: ITEMS[title]!.q }, ...(ITEMS[title]!.at && ITEMS[title]!.own !== false ? { coordinates: [{ lat: ITEMS[title]!.at![0], lon: ITEMS[title]!.at![1], primary: true }] } : {}), ...(ITEMS[title]!.en ? { langlinks: [{ lang: "en", title: ITEMS[title]!.en }] } : {}) } : title === "발리" || title === "후쿠오카" ? { title, pageprops: { disambiguation: "", wikibase_item: "Q9" } } : { title, missing: true })) } } };
    const it = Object.values(ITEMS).find((x) => r.url.pathname.includes(`/${x.q}/`));
    if (it) return { status: 200, json: it.at ? { P625: [{ value: { type: "value", content: { latitude: it.at[0], longitude: it.at[1] } } }] } : {} };
    return { status: 200, json: { query: { search: [{ title: r.url.searchParams.get("srsearch"), snippet: "" }] } } };
  } });
  return { c, asked, ctx: c.pipeline.context("openmeteo", undefined, GET), place: async (name: string) => { const r = await c.registry.get("openmeteo")!.module.tools!.place!.handler({ name }, c.pipeline.context("openmeteo", undefined, GET)); return { r, first: (r.data as Array<Record<string, unknown>>)[0] }; } };
}

it("a Korean name is the place everyone means by it, and nothing when it is no place", async () => {
  const { ctx, asked } = await core();
  expect(await koreanPlace(ctx, "독도")).toMatchObject({ title: "독도", latitude: 37.24, english: "Liancourt Rocks" });
  expect(await koreanPlace(ctx, "발리")).toMatchObject({ title: "발리섬" }); expect(await koreanPlace(ctx, "후쿠오카")).toMatchObject({ english: "Fukuoka" });
  expect(await koreanPlace(ctx, "홍길동")).toBeUndefined(); const n = asked.length; expect(await koreanPlace(ctx, "Kyoto")).toBeUndefined(); expect(asked).toHaveLength(n);
  expect([[37.24, 131.87], [33.4, 126.5], [34.4, 129.3], [35.68, 139.7], [39.5, 127.5]].map(([latitude, longitude]) => inKorea({ latitude: latitude!, longitude: longitude! }))).toEqual([true, true, false, false, false]);
});

it("the weather tools do not take another place of a like name, and go on as before when the names cannot be asked", async () => {
  const a = await core();
  expect((await a.place("독도")).first).toMatchObject({ latitude: 37.24, country_code: "KR" }); expect((await a.place("강남구")).first).toMatchObject({ name: "강남구", latitude: 37.4967 });
  expect((await a.place("발리")).first).toMatchObject({ name: "발리섬" }); expect((await a.place("전주")).first).toMatchObject({ name: "전주시", population: 650000 });
  const b = await core(true); expect((await b.place("독도")).first).toMatchObject({ latitude: 34.43 });
});

it("wikivoyage_search takes a Korean name", async () => {
  const { c } = await core(); const r = await c.registry.get("wikivoyage")!.module.tools!.search!.handler({ query: "후쿠오카" }, c.pipeline.context("wikivoyage", undefined, GET));
  expect(r).toMatchObject({ ok: true, data: [{ title: "Fukuoka" }], note: expect.stringContaining('searched "Fukuoka"') });
});

it("one call is enough for a place, and when the names cannot be asked the answer says it may be another place", async () => {
  const a = await core(); await koreanPlace(a.ctx, "독도"); expect(a.asked).toEqual(["ko.wikipedia.org"]);
  expect(await koreanPlace(a.ctx, "전주")).toMatchObject({ latitude: 35.82 }); expect(a.asked.at(-1)).toBe("www.wikidata.org");
  const b = await core(true); expect(await koreanPlace(b.ctx, "독도")).toBe("unanswered");
  expect((await b.place("독도")).r.note).toContain("this may be another place of a like name"); expect((await a.place("독도")).r).not.toHaveProperty("note");
});
