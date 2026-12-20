import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tmpDir } from "../helpers/tmp-dir.js";

// scripts/catalog_limits.py: per-API limits for the API lists (design 2026-12-21).
const SCRIPT = join(__dirname, "..", "..", "scripts", "catalog_limits.py");
const py = (...args: string[]): unknown => JSON.parse(execFileSync("python", ["-I", "-X", "utf8", SCRIPT, ...args], { encoding: "utf8" }));

describe("catalog_limits.py", () => {
  it("reads DB's TPS column by TR code; a dash is no limit", () => {
    const dir = tmpDir("cl-");
    const md = join(dir, "matrix.md");
    writeFileSync(md, [
      "### 공통", "", "| API 명 | TR 코드 | 메서드 | 모의투자 | TPS |", "|---|---|---|:---:|:---:|",
      "| [접근토큰 발급](../x.py) | `token` | [`token_issue`](../y.py#L1) | ⭕ | - |",
      "| [관심그룹 종목조회](../x.py) | `MCJDD88841` | [`inquire_issue_groups`](../y.py#L42) | ❌ | 3 |",
      "| [주문](../x.py) | `CSPAT00601` | [`kr_stock_order`](../y.py#L9) | ⭕ | 10 |",
    ].join("\n"), "utf8");
    expect(py("dbsec-tps", md)).toEqual({ CSPAT00601: "10/s", MCJDD88841: "3/s" });
  });

  it("names the functions whose own limit changed, for the weekly refresh summary", () => {
    const dir = tmpDir("cl-");
    const e = (id: string, limit?: string) => ({ id, method: "POST", path: `/p/${id}`, name: id, group: "g", fields: {}, ...(limit ? { limit } : {}) });
    const oldF = join(dir, "old.json"); const newF = join(dir, "new.json");
    writeFileSync(oldF, JSON.stringify({ apis: [e("A", "2/s"), e("B"), e("C", "5/s"), e("D", "1/s")] }), "utf8");
    writeFileSync(newF, JSON.stringify({ apis: [e("A", "3/s"), e("B", "2/s"), e("C", "5/s"), e("D")] }), "utf8");
    expect(py("changes", oldF, newF)).toEqual(["`A` 2/s -> 3/s", "`B` none -> 2/s", "`D` 1/s -> none"]);
  });
});
