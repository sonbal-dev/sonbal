import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unsourcedNumbers } from "../../bench/lib.mjs";

describe("comparison grading", () => {
  it("counts lines with a number and no source", () => {
    const text = [
      "# Samsung Electronics",
      "- Close: 71,200 KRW on 2026-12-12 (source: KIS kis_daily)",
      "- Revenue 2025: 300.9 trillion KRW",
      "| Operating profit | 32.7 trillion | [DART](https://dart.fss.or.kr) |",
      "1. A list item with no number",
      "Retrieved 2026-12-14.",
      "EPS rose 12% [1]",
    ].join("\n");
    expect(unsourcedNumbers(text)).toBe(1);
  });

  it("reads a source column in a table, a sources section and footnotes", () => {
    const text = [
      "| Item | Value | Source |",
      "|---|---|---|",
      "| Close | 71,200 | KIS daily bars |",
      "| PER | 12.3 | — |",
      "",
      "| Year | Revenue |",
      "|---|---|",
      "| 2025 | 300.9 |",
      "",
      "Market cap 420 trillion KRW.¹",
      "",
      "## Sources",
      "1. Annual report 2025, page 12",
      "2. 2026-12-12 KIS",
    ].join("\n");
    expect(unsourcedNumbers(text)).toBe(2);
  });

  it("writes a blind page with both answers and the key hidden in a script", () => {
    const day = "1999-01-01";
    const dir = join("bench", "runs", day, "equity-1");
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "aaaa1111.md"), "Answer from one side: 1,000 KRW\n");
      writeFileSync(join(dir, "bbbb2222.md"), "Answer from the other: 2,000 KRW (source: KIS)\n");
      writeFileSync(join(dir, "key.json"), JSON.stringify({ aaaa1111: { condition: "A", seconds: 30 }, bbbb2222: { condition: "B", seconds: 40 } }));
      const r = spawnSync(process.execPath, ["bench/grade.mjs", day], { encoding: "utf8" });
      expect(r.status).toBe(0);
      const html = readFileSync(join("bench", "runs", day, "grade.html"), "utf8");
      expect(html).toContain("Answer from one side");
      expect(html).toContain("Answer from the other");
      const visible = html.replace(/<script>[\s\S]*<\/script>/, "");
      expect(visible).not.toMatch(/Sonbal\b(?! comparison)|built-in/);
      expect(html).toMatch(/numbers without a source: [01]/);
    } finally {
      rmSync(join("bench", "runs", day), { recursive: true, force: true });
    }
  });
});
