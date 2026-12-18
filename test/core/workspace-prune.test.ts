import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pruneWorkspace } from "../../src/core/workspace-prune.js";
import { tmpHome } from "../helpers/tmp-home.js";

describe("workspace pruning", () => {
  it("removes files older than the cutoff at any depth and empty folders, and keeps the rest", async () => {
    const ws = tmpHome().workspace;
    const old = new Date(Date.now() - 40 * 86_400_000);
    mkdirSync(join(ws, "sub", "deep"), { recursive: true }); mkdirSync(join(ws, "keep"), { recursive: true });
    for (const f of ["a.json", "sub/deep/b.csv"]) { writeFileSync(join(ws, f), "x"); utimesSync(join(ws, f), old, old); }
    writeFileSync(join(ws, "new.md"), "x"); writeFileSync(join(ws, "keep", "c.txt"), "x");
    expect(await pruneWorkspace(ws, Date.now() - 30 * 86_400_000)).toBe(2);
    expect(existsSync(join(ws, "a.json"))).toBe(false);
    expect(existsSync(join(ws, "sub"))).toBe(false);
    expect(existsSync(join(ws, "new.md"))).toBe(true);
    expect(existsSync(join(ws, "keep", "c.txt"))).toBe(true);
    expect(existsSync(ws)).toBe(true);
  });
});
