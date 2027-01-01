import { describe, expect, it } from "vitest";
import { byFewerWords, fewerSaid, isTheComplex, numberFirst, veryNameFirst } from "../../src/connectors/korean-names.js";

/** A site that finds a name only when it has every word of it. */
const site = (rows: string[]) => {
  const asked: string[] = [];
  return { asked, find: async (name: string) => { asked.push(name); const places = rows.filter((r) => name.split(/\s+/).every((w) => r.split(" ")[0]!.includes(w))); return { env: { ok: true }, total: places.length, places }; } };
};

describe("a complex by a name the site does not have", () => {
  it("is searched without the place, before the name or after it", async () => {
    const jamsil = ["파크리오 송파구 신천동", "잠실엘스 송파구 잠실동", "잠실리센츠 송파구 잠실동", "잠실트리지움 송파구 잠실동"];
    expect(await byFewerWords("파크리오 잠실", site(jamsil).find)).toMatchObject({ searched: "파크리오", dropped: "잠실", there: false, total: 1 });
    const gangnam = site(["은마 강남구 대치동", "은마 의정부시 의정부동", "강남한양 서초구 서초동"]);
    expect(await byFewerWords("강남 은마 아파트", gangnam.find)).toMatchObject({ searched: "은마", dropped: "강남", there: true, total: 2 });
    expect(gangnam.asked).toEqual(["강남 은마", "은마"]);
  });
  it("is searched without 아파트 and in the builder's other spelling", async () => {
    expect(await byFewerWords("은마아파트", site(["은마 강남구 대치동"]).find)).toMatchObject({ searched: "은마", there: true });
    expect(await byFewerWords("공덕 에스케이리더스뷰", site(["공덕SK리더스뷰 마포구 공덕동"]).find)).toMatchObject({ searched: "공덕 SK리더스뷰", there: true });
    expect(await byFewerWords("sk리더스뷰", site(["수성에스케이리더스뷰 수성구 두산동"]).find)).toMatchObject({ searched: "에스케이리더스뷰" });
  });
  it("a province stands in the address under its other name", async () => {
    for (const [said, place] of [["경남", "경상남도 창원시"], ["전라남도", "전남광주통합특별시 순천시"], ["전라북도", "전북특별자치도 군산시"], ["강원도", "강원특별자치도 원주시"], ["충청북도", "충북 청주시"]] as const)
      expect(await byFewerWords(`${said} 레이크파크`, site([`레이크파크 ${place}`]).find), said).toMatchObject({ dropped: said, there: true });
    expect(await byFewerWords("경남 레이크파크", site(["레이크파크 경상북도 포항시"]).find)).toMatchObject({ there: false });
  });
  it("is searched without what stands in brackets, by which the ministry tells parts of a complex", async () => {
    expect(await byFewerWords("철원군 세륭(가~마동)", site(["세륭 철원군 동송읍"]).find)).toMatchObject({ searched: "세륭", there: true });
    expect(await byFewerWords("산호그린빌(101~105동)아파트", site(["산호그린빌 철원군 철원읍"]).find)).toMatchObject({ searched: "산호그린빌", there: true });
  });
  it("is found without the kind of house or the block after its name, where one in that place begins so", async () => {
    const whole = (rows: string[]) => async (name: string) => { const places = rows.filter((r) => name.split(/\s+/).every((x) => r.includes(x))); return { env: { ok: true }, total: places.length, places }; };
    expect(await byFewerWords("만촌동 중앙빌라트", whole(["중앙빌라(865-1) 대구시 수성구 만촌동"]))).toMatchObject({ searched: "만촌동 중앙", there: true });
    expect(await byFewerWords("부평동 블루밍아파트A동", whole(["블루밍 인천시 부평구 부평동"]))).toMatchObject({ searched: "부평동 블루밍", there: true });
    expect((await byFewerWords("구산동 구산맨션", whole(["경남아너스빌 서울시 은평구 구산동"])))?.searched).not.toBe("구산동 구산");
    expect(await byFewerWords("재송동 더샾 센텀스타", whole(["더샵 센텀스타 부산시 해운대구 재송동"]))).toMatchObject({ searched: "재송동 더샵 센텀스타", there: true });
  });
  it("a complex of a 시범단지 is found where its name has no 시범, in that 동 only", async () => {
    const at = (rows: string[]) => async (name: string) => { const places = rows.filter((r) => name.split(/\s+/).every((x) => r.includes(x))); return { env: { ok: true }, total: places.length, places }; };
    expect(await byFewerWords("서현동 시범한양", at(["한양 경기도 성남시분당구 서현동"]))).toMatchObject({ searched: "서현동 한양", dropped: "시범", there: true });
    expect((await byFewerWords("서현동 시범한양", at(["한양 서울특별시 강남구 압구정동"])))?.searched).not.toBe("서현동 한양");
  });
  it("a whole address before the name: by the town and the name, or the name alone, never by the address alone", async () => {
    // A site that has the town in its index and no 리.
    const rural = (rows: string[]) => async (name: string) => { const w = name.split(/\s+/), places = rows.filter((r) => w.every((x) => r.includes(x))); return { env: { ok: true }, total: places.length, places }; };
    const haenam = rural(["금영 전남광주시 해남군 해남읍", "명지 전남광주시 해남군 해남읍"]);
    expect(await byFewerWords("해남군 해남읍 해리 금영", haenam)).toMatchObject({ searched: "해남 금영", dropped: "해남읍 해리", there: true, total: 1 });
    // The ministry writes 미소지음, Naver 미소지움.
    const spelt = async (name: string) => { const places = name === "홍천 신성미소" ? ["신성미소지움 강원도 홍천군 홍천읍"] : name === "홍천군 홍천읍 갈마곡리" ? ["태림 강원도 홍천군 홍천읍"] : []; return { env: { ok: true }, total: places.length, places }; };
    expect(await byFewerWords("홍천군 홍천읍 갈마곡리 신성미소지음", spelt)).toMatchObject({ searched: "홍천 신성미소", there: true, places: ["신성미소지움 강원도 홍천군 홍천읍"] });
    expect(await byFewerWords("창녕군 남지읍 남지리 남지동아더프라임", rural(["동아더프라임 경상남도 창녕군 남지읍"]))).toMatchObject({ searched: "창녕 동아더프라임", there: true });
    expect(await byFewerWords("함안 GS메트로자이", rural(["광려천메트로자이 경상남도 함안군 칠원읍"]))).toMatchObject({ searched: "함안 메트로자이", dropped: "GS", there: true });
    // One of that name in another town is not it.
    expect(await byFewerWords("홍천군 홍천읍 갈마곡리 한솔마을", async (n) => ({ env: { ok: true }, total: n === "한솔마을" ? 1 : 0, places: n === "한솔마을" ? ["한솔마을 경기도 성남시"] : [] }))).toBeUndefined();
  });
  it("a city and a new town before the name, or the new town written on to it", async () => {
    const at = (rows: string[]) => async (name: string) => { const places = rows.filter((r) => name.split(/\s+/).every((x) => r.includes(x))); return { env: { ok: true }, total: places.length, places }; };
    const suwon = at(["수원광교산스위첸 경기도 수원시 장안구 조원동", "자연앤힐스테이트 경기도 수원시 영통구 이의동"]);
    expect(await byFewerWords("수원 광교 자연앤힐스테이트", suwon)).toMatchObject({ searched: "자연앤힐스테이트", dropped: "수원 광교", there: true });
    expect(await byFewerWords("광교자연앤힐스테이트", suwon)).toMatchObject({ searched: "자연앤힐스테이트", dropped: "광교", there: false });
    // The same name in another city is not taken for it.
    expect((await byFewerWords("수원 광교 푸른마을", at(["푸른마을 부산시 북구 화명동"])))?.there).not.toBe(true);
  });
  it("the number of a part stands before or after the name", async () => {
    const bongseon = site(["한국아델리움(1단지) 남구 봉선동", "봉선3차한국아델리움 남구 봉선동", "향남한국아델리움13차 화성시 향남읍"]);
    const got = await byFewerWords("봉선동 한국아델리움3차", bongseon.find);
    expect(got).toMatchObject({ searched: "봉선 한국아델리움", dropped: "3차", there: true }); expect(fewerSaid("봉선동 한국아델리움3차", got!)).toContain('"3차" in its name is first');
    expect(numberFirst(["한국아델리움(1단지)", "향남13차", "봉선3차한국아델리움"], got!, (x) => x)[0]).toBe("봉선3차한국아델리움");
    expect((await byFewerWords("한국아델리움7차", bongseon.find))?.dropped).not.toBe("7차");
  });
  it("a 마을 is searched without the word", async () => {
    const ilsan = site(["강선(7단지삼환,유원) 고양시일산서구 주엽동", "일산강선 고양시일산서구 주엽동"]);
    expect(await byFewerWords("강선마을", ilsan.find)).toMatchObject({ searched: "강선", there: true, total: 2 });
    expect(await byFewerWords("없는마을", ilsan.find)).toBeUndefined();
  });
  it("is nothing when no word of it is known, and a failed search is told", async () => {
    expect(await byFewerWords("해운대자이2차1단지", site(["해운대자이2차 부산시 해운대구 우동"]).find)).toMatchObject({ searched: "해운대자이2차", dropped: "1단지", there: false });
    expect(await byFewerWords("초당마을중흥에스클래스리버티", site(["한강신도시초당마을중흥S클래스리버티 김포시 장기동"]).find)).toMatchObject({ searched: "초당마을중흥S클래스리버티", there: true });
    expect(await byFewerWords("초당마을중흥S-클래스리버티", site(["초당마을중흥에스클래스리버티 김포시 장기동"]).find)).toMatchObject({ searched: "초당마을중흥에스클래스리버티", there: true });
    expect(await byFewerWords("하안주공6단지", async (n) => ({ env: { ok: true }, total: n === "하안동 주공6단지" ? 1 : 0, places: n === "하안동 주공6단지" ? ["주공6단지 경기도 광명시 하안동"] : [] }))).toMatchObject({ searched: "하안동 주공6단지", there: true });
    expect(await byFewerWords("부산 화명주공", async (n) => ({ env: { ok: true }, total: n === "부산" ? 10_000 : 0, places: n === "부산" ? ["부산광안쌍용예가디오션 부산시 수영구 광안동"] : [] }))).toBeUndefined();
    expect(await byFewerWords("없는단지", site([]).find)).toBeUndefined();
    expect(await byFewerWords("없는 단지명", site(["은마 강남구"]).find)).toBeUndefined();
    expect(await byFewerWords("강남 은마", async () => ({ env: { ok: false, error: "x" }, total: 0, places: [] }))).toMatchObject({ env: { ok: false } });
  });
  it("says what was left out, and when the place was not found", () => {
    const f = { env: { ok: true }, total: 1, places: [], searched: "파크리오", dropped: "잠실" };
    expect(fewerSaid("파크리오 잠실", { ...f, there: false })).toContain('"잠실" is in no name or address found: another complex may be meant');
    expect(fewerSaid("송파 파크리오", { ...f, dropped: "송파", there: true })).toContain("see that the address is the one meant");
  });
});

it("a complex with a place's name in a longer one of its own is not that place", () => {
  for (const [asked, name] of [["은마", "은마"], ["은마아파트", "은마"], ["헬리오", "헬리오시티"], ["마래푸", "마포래미안푸르지오"], ["파크리오", "파크리오(주상복합)"]]) expect(isTheComplex(asked!, name!), asked).toBe(true);
  expect(isTheComplex("코엑스", "코엑스파크서울역(54-4,도시형)")).toBe(false);
});

it("a place written onto a name is taken off, only when the address found has it", async () => {
  const asked: string[] = [], find = async (name: string) => { asked.push(name); const places = name === "더샵센텀파크" ? ["더샵센텀파크1차 부산광역시 해운대구 재송동"] : name === "은마아파트" ? ["은마 서울특별시 강남구 대치동"] : name === "파크리오" ? ["파크리오 서울특별시 송파구 신천동"] : name === "안푸르지오" ? ["안푸르지오 경기도 안산시"] : []; return { env: { ok: true } as never, total: places.length, places }; };
  expect(await byFewerWords("부산더샵센텀파크", find)).toMatchObject({ searched: "더샵센텀파크", dropped: "부산", there: true });
  expect(await byFewerWords("은마아파트대치", find)).toMatchObject({ searched: "은마아파트", dropped: "대치", there: true });
  expect(await byFewerWords("파크리오잠실", find)).toBeUndefined();   // its address is 신천동
  expect(await byFewerWords("래미안푸르지오", find)).toBeUndefined();   // 안푸르지오 is not in a 래미
  asked.length = 0; expect(await byFewerWords("은마", find)).toBeUndefined(); expect(asked).toEqual([]);
});

it("the complex of the very name leads, the others stay in their order", () => {
  const first = (asked: string, names: string[]) => veryNameFirst(names, asked, (n) => n);
  expect(first("동탄역 롯데캐슬", ["동탄역롯데캐슬알바트로스", "동탄역롯데캐슬", "동탄역롯데캐슬(주상복합)"])).toEqual(["동탄역롯데캐슬", "동탄역롯데캐슬(주상복합)", "동탄역롯데캐슬알바트로스"]);
  expect(first("상계주공 7단지", ["상계주공(17단지)", "상계주공(7단지)"])[0]).toBe("상계주공(7단지)");
  expect(first("해운대 엘시티", ["해운대엘시티더레지던스(생활숙박시설)", "엘시티(주상복합)"])[0]).toBe("엘시티(주상복합)");
  expect(first("없는 이름", ["가", "나", ""])).toEqual(["가", "나", ""]);
});
