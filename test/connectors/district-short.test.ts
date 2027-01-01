// Districts said without their ending: 안동 is 안동시 though 김해 has an 안동, and 고성 is two counties.
import { describe, expect, it } from "vitest";
import { districtShort, placesApart, regionsNamed } from "../../connectors/datagokr-regions.js";
import { todaysPlace } from "../../connectors/datagokr-dong.js";
import { askedSize, saidSize } from "../../src/connectors/korean-sizes.js";

describe("short names of districts", () => {
  it("are the district where its name ends like that of a 동", async () => {
    expect(["안동", "강동", "성동", "남동", "영동", "하동", "정읍", "구리"].map(districtShort)).toEqual(["경상북도 안동시", "서울특별시 강동구", "서울특별시 성동구", "인천광역시 남동구", "충청북도 영동군", "경상남도 하동군", "전북특별자치도 정읍시", "경기도 구리시"]);
    expect(await todaysPlace({} as never, "안동")).toBe("경상북도 안동시");
  });
  it("leave a 동, a place said in full and one with its city alone", () => {
    expect(["역삼동", "일산동", "김해 안동", "안동시", "강남", "기장읍"].map(districtShort)).toEqual(Array(6).fill(undefined));
  });
  it("are to be chosen when several provinces have one", () => {
    expect(placesApart("고성", regionsNamed("고성")).sort()).toEqual(["강원특별자치도 고성군", "경상남도 고성군"]);
    expect(placesApart("남구", regionsNamed("남구")).length).toBeGreaterThan(3);
    for (const one of ["서울", "수원시", "전국", "울산 남구"]) expect(placesApart(one, regionsNamed(one))).toEqual([]);
  });
});
describe("sizes as contracts round them", () => {
  const types = [{ id: 1, name: "112A", exclusive: 84.99, households: 10 }, { id: 2, name: "112B", exclusive: 84.8, households: 30 }, { id: 3, name: "82", exclusive: 59.96, households: 5 }] as never;
  it("85 is 84.99 and 84.8, 60 is 59.96", () => {
    const of = askedSize(types, 85, "area"); expect(of).toMatchObject({ kind: "size", types: [{ id: 2 }, { id: 1 }] });
    expect(askedSize(types, 60, "area")).toMatchObject({ kind: "size", types: [{ id: 3 }] });
    expect(saidSize(60, (askedSize(types, 60, "area") as unknown as { types: never }).types)).toBe("전용 59.96㎡");
  });
});
