import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { areaNamed } from "../../connectors/valuemap.js";
import { mapDistricts, mapOffers, mapSight, mapSpelling, mapSpot, stationSaid } from "../../src/connectors/map-spot.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const at = (place_name: string, address_name: string, y: string, x: string) => ({ place_name, address_name, y, x });
const PLACES: Record<string, unknown[]> = {
  "코엑스": [at("코엑스", "서울 강남구 삼성동 159", "37.5118", "127.0591"), at("코엑스 아쿠아리움", "서울 강남구 삼성동 159", "37.5134", "127.0584")],
  "여의도 한강공원": [at("여의도한강공원", "서울 영등포구 여의도동 85", "37.5263", "126.9351")],
  "평촌학원가": [at("학원가사거리", "경기 안양시 동안구 평촌동 936", "37.3850", "126.9590"), at("러셀 평촌학원", "경기 안양시 동안구 호계동 1065-1", "37.3830", "126.9600")],
  "스타벅스": [at("스타벅스 더북한산점", "서울 은평구 진관동", "37.6554", "126.9475"), at("스타벅스 경주대릉원점", "경북 경주시 황남동", "35.8340", "129.2149")],
  "중앙공원": [at("중앙공원", "경기 성남시 분당구", "37.3770", "127.1230"), at("중앙공원", "경기 안양시 동안구", "37.3930", "126.9590")],
};
async function spot(asked: string, key = true) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...(key ? { secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" } } : {}), respond: (r) => {
    const q = r.url.searchParams.get("query")!;
    return { status: 200, json: { meta: {}, documents: r.url.pathname.endsWith("/address.json") ? [{ address_name: "서울 강남구 테헤란로 152", y: "37.5000", x: "127.0365" }] : PLACES[q] ?? [] } };
  } });
  return { found: await mapSpot(c.pipeline.context("naverland", undefined, { tool: "naverland_area_listings", session: TEST_SESSION, mode: "get" }), asked), requests: c.requests.length };
}

it("the place of just that name, an address, or the middle of what stands together", async () => {
  expect((await spot("코엑스")).found).toEqual({ name: "코엑스 (서울 강남구 삼성동 159, by Kakao Map)", y: 37.5118, x: 127.0591 });
  expect((await spot("여의도 한강공원")).found).toMatchObject({ y: 37.5263 });
  expect((await spot("테헤란로 152")).found).toMatchObject({ name: expect.stringContaining("테헤란로 152"), y: 37.5 });
  expect((await spot("평촌학원가")).found).toEqual({ name: expect.stringMatching(/^평촌학원가 \(the middle of 학원가사거리, 러셀 평촌학원; .*check that it is the place meant/), y: 37.384, x: 126.9595 });
});
it("nothing for a name of places far apart, an unknown one, or without a key", async () => {
  for (const q of ["스타벅스", "중앙공원", "없는곳이름"]) expect((await spot(q)).found, q).toBeUndefined();
  expect(await spot("코엑스", false)).toEqual({ found: undefined, requests: 0 });
});
it("a station by the city or the line said with it, never one that some word does not fit", async () => {
  const st = (name: string, line: string, address: string, y: string, x: string) => ({ ...at(name, address, y, x), category_name: `교통,수송 > ${line}` });
  const changwon = st("마산역", "기차,철도 > 기차역 > KTX정차역", "경남 창원시 마산회원구 합성동 764-3", "35.2361", "128.5770"), gimpo = st("마산역 김포골드라인", "지하철,전철 > 김포골드라인", "경기 김포시 마산동 641-3", "37.6406", "126.6440");
  const seoul = st("양평역 5호선", "지하철,전철 > 수도권5호선", "서울 영등포구 양평동2가 33-79", "37.5256", "126.8864"), gyeongui = st("양평역 경의중앙선", "지하철,전철 > 경의중앙선", "경기 양평군 양평읍 양근리 130-37", "37.4927", "127.4922");
  const flat = { ...at("양평역한라비발디1단지아파트", "경기 양평군 양평읍 양근리 797", "37.4984", "127.4917"), category_name: "부동산 > 주거시설 > 아파트" };
  Object.assign(PLACES, { "창원시 마산역": [changwon, gimpo], "김포 마산역": [changwon, gimpo], "경상남도 마산역": [gimpo, changwon], "서울 5호선 양평역": [seoul, gyeongui], "경의중앙선 양평역": [gyeongui, seoul], "양평군 양평역": [flat, gyeongui], "대구 마산역": [changwon, gimpo] });
  expect((await spot("창원시 마산역")).found).toEqual({ name: "마산역 (경남 창원시 마산회원구 합성동 764-3, by Kakao Map)", y: 35.2361, x: 128.577 });
  expect((await spot("마산역 김포")).found).toMatchObject({ y: 37.6406 }); expect((await spot("경상남도 마산역")).found).toMatchObject({ y: 35.2361 });
  expect((await spot("양평역 서울 5호선")).found).toMatchObject({ y: 37.5256 }); expect((await spot("양평역 경의중앙선")).found).toMatchObject({ y: 37.4927 });
  expect((await spot("양평군 양평역")).found).toMatchObject({ y: 37.4927 }); expect((await spot("대구 마산역")).found).toBeUndefined();
});
it("a university by its short name, with its other campuses; the shops of a name are offered, none is chosen", async () => {
  const school = (n: string, a: string, y: string, x: string) => ({ ...at(n, a, y, x), category_group_name: "학교" });
  Object.assign(PLACES, {
    "연세대": [school("연세대학교 신촌캠퍼스", "서울 서대문구 신촌동 134", "37.5658", "126.9386"), school("연세대학교 미래캠퍼스", "강원특별자치도 원주시 흥업면 매지리 1875", "37.2810", "127.9010"), at("연세대학교 정문", "서울 서대문구 신촌동 134", "37.5600", "126.9369")],
    "이대": [school("이화여자대학교", "서울 서대문구 대현동 11-1", "37.5618", "126.9468"), at("이대역 2호선", "서울 마포구 염리동 8-85", "37.5567", "126.9460")],
    "대전 성심당": [at("성심당 본점", "대전 중구 은행동 145-1", "36.3277", "127.4273"), at("성심당 DCC점", "대전 유성구 도룡동 4-19", "36.3750", "127.3920")],
  });
  expect((await spot("연세대")).found).toEqual({ name: "연세대학교 신촌캠퍼스 (서울 서대문구 신촌동 134, by Kakao Map; NOT 연세대학교 미래캠퍼스, 강원특별자치도 원주시 흥업면 매지리 1875: if that is meant, give its name as near)", y: 37.5658, x: 126.9386 });
  expect((await spot("이대")).found).toMatchObject({ y: 37.5618 }); expect((await spot("대전 성심당")).found).toBeUndefined();
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: () => ({ status: 200, json: { meta: {}, documents: PLACES["대전 성심당"] } }) });
  expect(await mapOffers(c.pipeline.context("disco", undefined, { tool: "disco_sales", session: TEST_SESSION, mode: "get" }), "대전 성심당 근처")).toContain("성심당 본점 (대전 중구 은행동 145-1), 성심당 DCC점");
});
it("a station of a shared name alone: the first one Kakao gives, with where it is and the cities of the others", async () => {
  const st = (name: string, line: string, address: string, y: string, x: string) => ({ ...at(name, address, y, x), category_name: `교통,수송 > ${line}` });
  Object.assign(PLACES, {
    "마산역": [st("마산역", "기차,철도 > 기차역", "경남 창원시 마산회원구 합성동 764-3", "35.2361", "128.5770"), st("마산역 김포골드라인", "지하철,전철 > 김포골드라인", "경기 김포시 마산동 641-3", "37.6406", "126.6440"), at("마산역 주차장", "경남 창원시 마산회원구 합성동 764-3", "35.2353", "128.5772")],
    "강남역": [st("강남역 2호선", "지하철,전철 > 수도권2호선", "서울 강남구 역삼동 858", "37.4979", "127.0276"), st("강남역 신분당선", "지하철,전철 > 신분당선", "서울 강남구 역삼동 821", "37.4967", "127.0280")],
  });
  expect((await spot("마산역")).found).toEqual({ name: '마산역 (경남 창원시 마산회원구 합성동 764-3, by Kakao Map; NOT the 마산역 of 김포시: if that is meant, near: "김포시 마산역")', y: 35.2361, x: 128.577 });
  expect((await spot("강남역")).found).toMatchObject({ name: "강남역 (서울 강남구 역삼동 858, by Kakao Map)" });
  // KB knows the one of 김포 only: it is said where that is, and where another stands.
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: () => ({ status: 200, json: { meta: {}, documents: PLACES["마산역"] } }) });
  const ctx = c.pipeline.context("kbland", undefined, { tool: "kbland_area_complexes", session: TEST_SESSION, mode: "get" });
  expect(await stationSaid(ctx, "마산역", { y: 37.6407, x: 126.6441 })).toBe(' (경기 김포시 마산동 641-3; NOT the 마산역 of 창원시: if that is meant, near: "창원시 마산역")');
  expect(await stationSaid(ctx, "대치초", { y: 37.5, x: 127 })).toBe("");
});

it("a sight or park that comes first is meant, not a complex with its name; the name of a complex stays one", async () => {
  const doc = (place_name: string, category_name: string, address_name: string) => ({ ...at(place_name, address_name, "37.5", "127.0"), category_name });
  const docs: Record<string, unknown[]> = {
    남산타워: [doc("YTN서울타워", "여행 > 관광,명소", "서울 용산구 용산동2가 산 1-3"), doc("남산소월타워", "부동산 > 빌딩", "서울 중구 남대문로5가")],
    "강릉 경포대": [doc("경포대", "여행 > 관광,명소 > 문화유적", "강원특별자치도 강릉시 저동 94")], "부산 경포대": [doc("경포대", "여행 > 관광,명소 > 문화유적", "강원특별자치도 강릉시 저동 94")],
    서울숲: [doc("서울숲", "여행 > 공원 > 도시근린공원", "서울 성동구 성수동1가 678-1")], 은마: [doc("은마아파트", "부동산 > 주거시설 > 아파트", "서울 강남구 대치동 316")],
    호수마을: [doc("호수마을", "여행 > 관광,명소", "경기 고양시"), doc("호수마을아파트", "부동산 > 주거시설 > 아파트", "경기 고양시")], 재미난밭: [doc("재미난밭", "여행 > 공원시설물", "경기 수원시")],
  };
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: (r) => ({ status: 200, json: { documents: docs[r.url.searchParams.get("query")!] ?? [] } }) });
  const sight = (q: string) => mapSight(c.pipeline.context("naverland", undefined, { tool: "naverland_area_listings", session: TEST_SESSION, mode: "get" }), q);
  expect(await sight("남산타워")).toEqual({ name: "YTN서울타워 (서울 용산구 용산동2가 산 1-3, by Kakao Map)", y: 37.5, x: 127 });
  expect(await sight("강릉 경포대")).toBeDefined(); expect(await sight("서울숲")).toBeDefined();
  for (const q of ["은마", "호수마을", "재미난밭", "부산 경포대", "없는곳"]) expect(await sight(q), q).toBeUndefined();
  const before = c.requests.length; expect(await sight("남산타워아파트")).toBeUndefined(); expect(c.requests.length).toBe(before);
});

it("a tool that goes by district is told the 동 a place stands in", async () => {
  const docs = [at("석촌호수 서호", "서울 송파구 잠실동 47", "37.5", "127.1"), at("석촌호수 동호", "서울 송파구 신천동 32", "37.5", "127.1"), at("석촌호수 아뜰리에", "서울 송파구 잠실동 47", "37.5", "127.1"), at("경포대", "강원특별자치도 강릉시 저동 94", "37.8", "128.9"), at("두물머리", "경기 양평군 양서면 양수리 산 1", "37.5", "127.3")];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: (r) => ({ status: 200, json: { documents: r.url.pathname.endsWith("/keyword.json") ? docs.filter((d) => d.place_name.startsWith(r.url.searchParams.get("query")!)) : [] } }) });
  const ctx = c.pipeline.context("disco", undefined, { tool: "disco_recent", session: TEST_SESSION, mode: "get" });
  expect((await mapDistricts(ctx, "석촌호수 근처")).map((p) => p.district)).toEqual(["서울 송파구 잠실동", "서울 송파구 신천동"]);
  expect(await mapDistricts(ctx, "경포대")).toEqual([{ place: "경포대", district: "강원특별자치도 강릉시 저동" }]); expect((await mapDistricts(ctx, "두물머리"))[0]!.district).toBe("경기 양평군 양서면 양수리");
  expect(await areaNamed(ctx, "석촌호수")).toMatchObject({ ok: false, error: expect.stringContaining("no district but a place"), next_steps: ['region: "서울 송파구 잠실동"', 'region: "서울 송파구 신천동"'] });
  expect(await areaNamed(ctx, "없는곳")).toMatchObject({ ok: false, error: expect.stringContaining("no district is called") });
});

it("a complex written a letter wrong is given as the map spells it; another name, another number or a shop is not", async () => {
  const doc = (place_name: string, category_name = "부동산 > 주거시설 > 아파트") => ({ ...at(place_name, "서울", "37.5", "127.0"), category_name });
  const docs: Record<string, unknown[]> = {
    잠실엘쓰: [doc("잠실엘스공인중개사사무소", "부동산 > 부동산서비스 > 부동산중개업"), doc("잠실엘스아파트")], 도곡랙슬: [doc("도곡렉슬아파트")], "래미안 대치펠리스": [doc("래미안대치팰리스1단지아파트")],
    은마아파트: [doc("은마아파트")], 푸른마을3단지: [doc("푸른마을5단지아파트")], 새한마을: [doc("새한빛마을주공아파트")], 도곡렉슬: [doc("도곡렉슬아파트")],
  };
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: (r) => ({ status: 200, json: { documents: docs[r.url.searchParams.get("query")!] ?? [] } }) });
  const right = (q: string) => mapSpelling(c.pipeline.context("naverland", undefined, { tool: "naverland_search", session: TEST_SESSION, mode: "get" }), q);
  expect(await right("잠실엘쓰")).toBe("잠실엘스"); expect(await right("도곡랙슬")).toBe("도곡렉슬"); expect(await right("래미안 대치펠리스")).toBe("래미안대치팰리스");
  for (const q of ["은마아파트", "푸른마을3단지", "새한마을", "도곡렉슬", "없는단지이름"]) expect(await right(q), q).toBeUndefined();
});
