import { expect, it } from "vitest";
import { newestKoreanClose } from "../../src/connectors/korean-close.js";

it("the newest close of a Korean share at Yahoo is told as not official, and no other", () => {
  const at = (iso: string) => ({ regularMarketTime: Date.parse(iso) / 1000 });
  expect(newestKoreanClose("000660.KS", at("2026-12-30T15:30:11+09:00"), "2026-12-30")).toMatch(/^the close of 2026-12-30 is not the official one/);
  expect(newestKoreanClose("247540.kq", at("2026-12-30T15:30:09+09:00"), "2026-12-30")).toBeDefined();
  for (const [s, t, d] of [["AAPL", "2026-12-30T15:30:11+09:00", "2026-12-30"], ["000660.KS", "2026-12-30T11:00:00+09:00", "2026-12-30"], ["000660.KS", "2026-12-30T15:30:11+09:00", "2026-11-26"]] as const) expect(newestKoreanClose(s, at(t), d), s + t + d).toBeUndefined();
  expect(newestKoreanClose("000660.KS", {}, "2026-12-30")).toBeUndefined();
});
