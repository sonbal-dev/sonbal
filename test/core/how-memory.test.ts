// The memory of how to work (design 2026-12-26-how-memory): the user's lines and slips that came back, in a file they may edit.
import { existsSync, readFileSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HowMemory, WISHES_MAX } from "../../src/core/how-memory.js";
import { tmpDir } from "../helpers/tmp-dir.js";

function made(): { m: HowMemory; s: { t: number; on: boolean; warned: string[] }; again: () => HowMemory; edit: (f: (x: string) => string) => void } {
  const s = { t: Date.parse("2026-12-26T00:00:00Z"), on: true, warned: [] as string[] }, dir = join(tmpDir("memory-"), "memory");
  const again = (): HowMemory => new HowMemory(dir, "browser", { on: () => s.on, now: () => s.t, warn: (x) => s.warned.push(x) });
  const m = again();
  let n = 0;
  return { m, s, again, edit: (f) => { writeFileSync(m.file, f(readFileSync(m.file, "utf8"))); const at = new Date(Date.now() + 5_000 * ++n); utimesSync(m.file, at, at); } };
}

describe("HowMemory", () => {
  it("a slip is a line from its second conversation on, and survives a restart", () => {
    const { m, again } = made();
    m.slip("k", "a failed. Do: b");
    expect(m.told()).toEqual({ wishes: [], slips: [] });
    expect(existsSync(m.file)).toBe(false);
    const b = again();
    b.slip("k", "a failed. Do: c");
    expect(b.told().slips).toEqual(["a failed. Do: b"]);
    expect(again().told().slips).toEqual(["a failed. Do: b"]);
    expect(readFileSync(m.file, "utf8")).toContain("- a failed. Do: b (seen 2, last 2026-12-26)");
  });
  it("a line the user deleted does not come back; one they changed stays as they wrote it", () => {
    const { m, edit, again } = made();
    for (const k of ["one", "two"]) for (let i = 0; i < 2; i++) m.slip(k, `${k} failed`);
    edit((x) => x.replace(/- one failed.*\n/, "").replace("- two failed", "- two failed, my words"));
    m.slip("one", "one failed"); m.slip("two", "two failed");
    expect(m.told().slips).toEqual(["two failed, my words (seen 2, last 2026-12-26)"]);
    expect(again().told().slips).toHaveLength(1);
  });
  it("the user's lines: kept once, bounded, forgotten by their words", () => {
    const { m } = made();
    expect(m.wish("Open tabs\nin the back.")).toBeUndefined();
    expect(m.wish("Open tabs in the back.")).toBeUndefined();
    expect(m.told().wishes).toEqual(["Open tabs in the back."]);
    for (let i = 1; i < WISHES_MAX; i++) m.wish(`rule ${i}.`);
    expect(m.wish("one more")).toMatch(/forget one first/);
    expect(m.wish("x".repeat(400))).toMatch(/at most 300/);
    expect(m.forget("TABS IN")).toEqual(["Open tabs in the back."]);
    expect(m.forget("nothing like it")).toEqual([]);
  });
  it("few are told, the ones seen most first; one not seen for two months goes; the address book's old lines are not told", () => {
    const { m, s, again } = made();
    mkdirSync(join(m.file, ".."), { recursive: true });
    writeFileSync(m.file, "# Browser memory\n\n## m.example\n- Fees :: https://m.example/fees (used 2, last 2026-12-26)\n- search :: https://m.example/?q={words}\n");
    for (let i = 0; i < 9; i++) for (let n = 0; n <= i + 1; n++) m.slip(`k${i}`, `slip ${i}`);
    expect(m.told()).toEqual({ wishes: [], slips: ["slip 8", "slip 7", "slip 6", "slip 5", "slip 4", "slip 3"] });
    expect(readFileSync(m.file, "utf8")).not.toContain("m.example");
    s.t += 61 * 86_400_000;
    m.slip("new", "new");
    expect(again().told().slips).toEqual([]);
  });
  it("switched off nothing is kept or told", () => {
    const { m, s } = made();
    s.on = false;
    m.slip("k", "x"); m.slip("k", "x");
    expect(m.told()).toEqual({ wishes: [], slips: [] });
    expect(existsSync(m.file)).toBe(false);
  });
});
