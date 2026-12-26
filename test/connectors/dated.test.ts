import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { dated } from "../../src/connectors/dated.js";
import { ownTools } from "../../src/connectors/topics.js";

const on = (day: string) => new Date(`${day}T03:00:00Z`);   // noon in Seoul

it("the dates of a hint's example are counted from today, in Korean time", () => {
  expect(dated("{{Y}} {{Y-M-D}} {{YMD}} {{YM}} {{M}}", on("2026-12-26"))).toBe("2026 2026-12-26 20261226 202612 12");
  expect(dated("{{Y-M-D-31d}} {{YM+1m}} {{Y+1m}} {{YMD-1y}}", on("2026-12-26"))).toBe("2026-11-25 202701 2027 20251226");
  expect(dated("{{Y-M-D}}", new Date("2026-12-31T16:00:00Z"))).toBe("2027-01-01");
  expect(dated("{{Y-M-D-1m}} {{Y-M-D+2m}}", on("2026-12-31"))).toBe("2026-11-30 2027-02-28");
  // The last weekday before today, and the next Friday from tomorrow on: prices of a day, options of a week.
  expect(["2026-12-26", "2026-12-28", "2026-12-29"].map((d) => dated("{{YMD<}} {{Y-M-D>F}}", on(d)))).toEqual(["20261225 2027-01-01", "20261225 2027-01-01", "20261228 2027-01-01"]);
  expect(dated("{{Y-M-D>F}}", on("2027-01-01"))).toBe("2027-01-08");
});

it("a hint names this year's address in a new year too, and no example is left with a fixed day", () => {
  const all = () => true, hint = (q: string, day: string) => ownTools(q, all, on(day)).join("\n");
  expect(hint("요즘 독감 유행", "2026-12-26")).toContain("startYear=2026&endYear=2027");
  expect(hint("요즘 독감 유행", "2027-08-20")).toContain("startYear=2026&endYear=2027");
  expect(hint("요즘 독감 유행", "2027-09-10")).toContain("startYear=2027&endYear=2028");
  expect(hint("ECB December decision", "2027-01-05")).toContain("mopo/2026/html");   // no decision of 2027 yet
  expect(hint("ECB December decision", "2027-03-05")).toContain("mopo/2027/html");
  expect(hint("은행별 주택담보대출 금리", "2027-01-10")).toContain("year=2026&month=11&");
  const text = readFileSync("src/connectors/topics.ts", "utf8");
  expect([...text.matchAll(/(?:Date|DATE|date|_DT|_D[12]|Pd|From|To|Dt|start|end|year|month|Year)[A-Z_0-9]*(?:=|\\?": \\?"|: \\?")(20\d{2}[-\d]*)/g)].map((m) => m[0])).toEqual([]);
});
