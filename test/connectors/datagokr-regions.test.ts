import { expect, it } from "vitest";
import { dongApart, dongIn, fullName, newTown, newTownCode, inDong, namesBefore, REGIONS, regionsNamed } from "../../connectors/datagokr-regions.js";

const names = (text: string): string[] => regionsNamed(text).map((r) => r.name);

it("제주시 is the city, not the whole of 제주도", () => {
  expect(names("제주시")).toEqual(["제주시"]);
  expect(names("제주 제주시")).toEqual(["제주시"]);
  for (const whole of ["제주", "제주도", "제주특별자치도"]) expect(names(whole).sort(), whole).toEqual(["서귀포시", "제주시"]);
});
it("a province or a city of its own is found by each of its names", () => {
  for (const [said, province] of [["서울", "서울"], ["서울시", "서울"], ["부산시", "부산"], ["경기도", "경기"], ["강원도", "강원"], ["충남", "충청남"], ["세종시", "세종"]]) {
    const all = REGIONS.filter((r) => r.province.startsWith(province!));
    expect(regionsNamed(said!).map((r) => r.code).sort(), said).toEqual(all.map((r) => r.code).sort());
    expect(all.length, said).toBeGreaterThan(0);
  }
});
it("a 동 after its district is taken apart from it; a district or a city stays whole", () => {
  expect(dongIn("대구 수성구 범어동")).toEqual({ region: "대구 수성구", dong: "범어동" }); expect(dongIn("양평군 양평읍 양근리")).toEqual({ region: "양평군", dong: "양평읍 양근리" }); expect(dongIn("성남시 분당구 정자동")).toEqual({ region: "성남시 분당구", dong: "정자동" });
  for (const none of ["서울 마포구", "성남시 분당구", "범어동", "없는구 범어동"]) expect(dongIn(none), none).toBeUndefined();
  expect(dongApart({ region: "강남구 역삼동", dong: "논현동" })).toEqual({ region: "강남구 역삼동", dong: "논현동" }); expect(dongApart({ region: "11680", kind: "x" })).toEqual({ region: "11680", kind: "x" });
});
it("일산 is 일산동구 and 일산서구", () => {
  for (const said of ["일산", "고양 일산", "일산신도시"]) expect(names(said).sort(), said).toEqual(["고양시 일산동구", "고양시 일산서구"]);
  expect(names("울산 일산")).toEqual([]);
});
it("the 구 that a new one was made of, for a site that still has the old names", () => {
  expect(namesBefore("인천광역시 서해구")).toEqual(["인천 서구"]);
  expect(namesBefore("인천광역시 제물포구").sort()).toEqual(["인천 동구", "인천 중구"]);
  expect(namesBefore("서울특별시 강남구")).toEqual([]);
});

it("전남광주시, as Naver writes it, is 전남광주통합특별시", () => {
  expect(regionsNamed("전남광주시 서구").map((r) => r.code)).toEqual(["12240"]); expect(regionsNamed("전남광주시 여수시").map((r) => r.code)).toEqual(["12130"]);
});

it("the full name of one district or one 시, with its 동", () => {
  for (const [said, full] of [["경남 창원 성산구", "경상남도 창원시 성산구"], ["성남시분당구", "경기도 성남시 분당구"], ["강원도 춘천", "강원특별자치도 춘천시"], ["제주도 제주시", "제주특별자치도 제주시"], ["충남 천안", "충청남도 천안시"], ["충남 천안 서북구 불당동", "충청남도 천안시 서북구 불당동"], ["북구", undefined], ["서울", undefined], ["경기도 성남시 분당구", undefined], ["없는곳", undefined]] as const) expect(fullName(said), said).toBe(full);
});

it("a new town of several 동, or its part in a city", () => {
  expect(newTown("위례신도시")).toHaveLength(4); expect(newTown("하남 위례")).toEqual(["경기도 하남시 학암동"]); expect(newTown("성남시 위례")).toEqual(["경기도 성남시 수정구 창곡동"]); expect(newTown("파주 운정")).toHaveLength(5);
  // 평촌동 of 대전 and 운정동 of 강릉 are no new towns.
  expect(newTown("분당 판교")).toHaveLength(4); for (const d of newTown("광교")!) expect(newTownCode(d), d).toMatch(/^\d{10}$/);
  for (const other of ["대전 평촌", "강릉 운정", "서천 판교", "미사동", "판교동", "위례중앙로"]) expect(newTown(other), other).toBeUndefined();
});

it("several 동 with commas, each by its own rule", () => {
  for (const [written, said, is] of [["백현동", "판교동, 백현동", true], ["성수동2가", "왕십리동, 성수동", true], ["운중동", "판교동,백현동", false], ["양평읍 백안리", "양평읍", true]] as const) expect(inDong(written, said), `${written} ${said}`).toBe(is);
});
