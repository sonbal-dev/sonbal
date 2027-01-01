import { expect, it } from "vitest";
import { startOf, toldIfEnded } from "../../src/connectors/ended.js";

const NOW = Date.UTC(2027, 0, 1);
const hint = (periods: unknown[], cycle?: string, end?: unknown): string => String((toldIfEnded({ ok: true } as never, { periods, cycle, end, now: NOW, next: "N" }) as { hints?: string[] }).hints?.[0] ?? "");

it("a series that stopped is told, one that only comes late is not", () => {
  expect(hint(["202404"], "Q")).toMatch(/^The newest period here is 202404, about 2 years ago/);
  expect(hint(["2022-01-20", "2022-01-21"])).toContain("2022-01-21, about 5 years ago");
  expect(hint(["2022-01-21"])).toContain("ended"); expect(hint(["202512"], "MM")).toContain("about 13 months"); expect(hint(["2023"], "Y")).toContain("ended");
  for (const [p, c] of [["202603", "Q"], ["202510", "Q"], ["202604", "M"], ["2024", "A"], ["202650", "WK"], ["20261224", "D"], ["2025S2", "S"]]) expect(hint([p], c), `${p} ${c}`).toBe("");
  expect(hint(["2026-10-01", "2026-11-01"])).toBe(""); expect(hint(["2024-01-01", "2025-01-01"])).toBe("");
});

it("an old period that was asked for is no news, and what is no period is left alone", () => {
  expect(hint(["201512"], "M", "201512")).toBe(""); expect(hint(["202212"], "M", "202612")).toContain("ended");
  expect(hint([undefined, "x"], "M")).toBe(""); expect(hint([], "M")).toBe("");
  expect(startOf("202404", "Q")).toBe(Date.UTC(2024, 9, 1)); expect(startOf("202404", "M")).toBe(Date.UTC(2024, 3, 1));
});
