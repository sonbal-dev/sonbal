// A complex by the name people use, and which of two connectors of one company is its MCP server.
import { describe, expect, it } from "vitest";
import { isNamed, maybeMeant, properName, sameAt, sameLetters, unexplained } from "../../connectors/hogangnono.js";
import { titleOf } from "../../src/mcp/tools/find.js";

const naver = (...list: Array<[string, string]>) => ({ use: async () => ({ ok: true, data: { list: list.map(([complexName, legalDivisionName]) => ({ complexName, legalDivisionName })) } }) }) as never;
describe("names people say", () => {
  it("takes the one Naver offers, or the first whose name the letters run through", async () => {
    expect(await properName(naver(["올림픽파크포레온", "서울시 강동구 둔촌동"]), "둔촌주공")).toEqual({ name: "올림픽파크포레온", dong: "둔촌동" });
    expect(await properName(naver(["래미안대치팰리스", "서울시 강남구 대치동"], ["드림팰리스", "대전시 대덕구 비래동"]), "래대팰")).toEqual({ name: "래미안대치팰리스", dong: "대치동" });
  });
  it("guesses nothing when Naver offers several others, none, or fails", async () => {
    expect(await properName(naver(["드림팰리스", "대전시 대덕구 비래동"], ["미래팰리스", "서울시 동작구 대방동"]), "아리팍")).toBeUndefined();
    expect(await properName(naver(), "아리팍")).toBeUndefined();
    expect(await properName({ use: async () => { throw new Error("no tab"); } } as never, "아리팍")).toBeUndefined();
  });
  it("says what else may be meant when one complex is found with more before the words said", async () => {
    const olympic = naver(["동계올림픽선수촌", "강원도 평창군 대관령면"], ["올림픽선수기자촌", "서울시 송파구 방이동"]), found = [{ name: "평창올림픽선수촌", address: "강원특별자치도 평창군 대관령면 수하리 500" }];
    expect(await maybeMeant(olympic, "올림픽선수촌", found)).toMatch(/올림픽선수기자촌 \(서울시 송파구 방이동\)/);
    expect(await maybeMeant(olympic, "올림픽선수촌", found)).not.toContain("동계");
    expect(await maybeMeant(olympic, "평창올림픽선수촌", found)).toBeUndefined();
    expect(await maybeMeant(olympic, "올림픽선수촌", [...found, ...found])).toBeUndefined();
  });
  it("knows what of the words asked neither the name nor the address has", () => {
    const at = (name: string, address: string) => ({ name, address });
    expect(unexplained("풍년마을(현대)", at("현대", "충청남도 보령시 대천동 618-74"))).toBe("풍년마을"); expect(unexplained("송림마을3단지(우미이노스빌2차)", at("우미이노스빌", "전남광주통합특별시 여수시 선원동"))).toBe("송림마을");
    for (const [said, name, address] of [["대치 은마", "은마", "서울특별시 강남구 대치동 316"], ["은마아파트", "은마", "서울특별시 강남구 대치동"], ["송파 헬리오시티", "헬리오시티", "서울특별시 송파구 가락동"], ["올림픽선수기자촌1단지", "올림픽선수기자촌", "서울특별시 송파구 방이동"], ["엘스", "잠실엘스", "서울특별시 송파구 잠실동"], ["가락(1차)쌍용아파트", "가락쌍용1차", "서울특별시 송파구 가락동"]] as const) expect(unexplained(said, at(name, address)), said).toBeUndefined();
    expect(sameLetters("가락(1차)쌍용아파트", "가락쌍용2차")).toBe(false);
    expect(sameAt("시범단지삼성한신", "경기도 성남시 분당구 서현동 87", "분당 시범삼성한신")).toBe(true); expect(sameAt("시범단지삼성한신", "경기도 성남시 분당구 서현동 87", "분당 시범우성")).toBe(false);
  });
  it("a name of two letters counts at an end of a word, not inside it", () => {
    expect(isNamed("지이", "없는단지이름")).toBe(false);
    expect(["은마", "은마아파트", "대치은마", "대치동 은마"].every((s) => isNamed("은마", s))).toBe(true);
    expect(isNamed("리센츠", "잠실리센츠아파트")).toBe(true);
  });
  it("says which connector is an MCP server", () => {
    expect(titleOf({ kind: "mcp", title: "리치고" })).toBe("리치고 [MCP server]");
    expect(titleOf({ kind: "mcp", title: "Linear MCP" })).toBe("Linear MCP");
    expect(titleOf({ kind: "http", title: "리치고 웹사이트" })).toBe("리치고 웹사이트");
  });
});
