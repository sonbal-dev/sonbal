import { expect, it } from "vitest";
import { plainName } from "../../src/admin/service-words.js";

it("a service's name on the key page leaves out what only a developer reads, and puts a Korean office's own name first for a Korean reader", () => {
  const ko = (title: string) => plainName(title, "ko");
  expect(["OECD Data Explorer (SDMX)", "Yahoo Finance (unofficial endpoints)", "Bybit (v5 API)", "네이버페이 부동산 (단지·매물·실거래가·시세; unofficial, signed-in Chrome)"].map(ko))
    .toEqual(["OECD Data Explorer", "Yahoo Finance", "Bybit", "네이버페이 부동산"]);
  expect(["Public Data Portal (공공데이터포털, data.go.kr)", "KRX Data Marketplace OPEN API (한국거래소; ends 2027-01-29, use datagokr)"].map(ko)).toEqual(["공공데이터포털", "한국거래소"]);
  expect(ko("KOSIS (국가통계포털, 국가데이터처)")).toBe("KOSIS (국가통계포털)");   // a short name people know
  expect(plainName("Public Data Portal (공공데이터포털, data.go.kr)", "en")).toBe("Public Data Portal");
  expect(ko("DB Securities Open API (DB증권)")).toBe("DB증권");
  expect(ko("Kakao (Daum 검색·카카오맵 로컬)")).toBe("Kakao");
  expect(ko("Upbit")).toBe("Upbit");
});
