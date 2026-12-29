// The memory of how to work (design 2026-12-26-how-memory): lessons from slips that came back and the user's lines, in a file they may edit.
import { existsSync, readFileSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HowMemory, LESSONS_MAX, WISHES_MAX } from "../../src/core/how-memory.js";
import { tmpDir } from "../helpers/tmp-dir.js";

function made(): { m: HowMemory; s: { t: number; on: boolean; warned: string[] }; again: () => HowMemory; edit: (f: (x: string) => string) => void } {
  const s = { t: Date.parse("2026-12-28T00:00:00Z"), on: true, warned: [] as string[] }, dir = join(tmpDir("memory-"), "memory");
  const again = (): HowMemory => new HowMemory(dir, "browser", { on: () => s.on, now: () => s.t, warn: (x) => s.warned.push(x) });
  const m = again();
  let n = 0;
  return { m, s, again, edit: (f) => { writeFileSync(m.file, f(readFileSync(m.file, "utf8"))); const at = new Date(Date.now() + 5_000 * ++n); utimesSync(m.file, at, at); } };
}
const L = "When a click is refused, hover the menu first.";

describe("HowMemory", () => {
  it("a slip is asked about from its second conversation on; its lesson is a line, and survives a restart", () => {
    const { m, again } = made();
    expect(m.slip("k")).toBeUndefined();
    expect(existsSync(m.file)).toBe(false);
    const b = again();
    expect(b.slip("k")).toEqual({ kind: "new" });
    expect(b.told().lessons).toEqual([]);
    expect(b.learn("k", L)).toBeUndefined();
    expect(again().told().lessons).toEqual([L]);
    expect(readFileSync(m.file, "utf8")).toContain(`- ${L}\n`);
  });
  it("a lesson that was told and did not help is asked about again, and dropped at the third time", () => {
    const { m } = made();
    m.slip("k"); m.learn("k", L);
    expect(m.slip("k", false)).toBeUndefined();   // that conversation had not been told
    expect(m.slip("k", true)).toEqual({ kind: "fix", lesson: L });
    expect(m.slip("k", true)).toEqual({ kind: "fix", lesson: L });
    expect(m.slip("k", true)).toEqual({ kind: "new" });
    expect(m.told().lessons).toEqual([]);
  });
  it("nearly the same line takes the old one's place; the oldest goes when there are too many", () => {
    const { m, s } = made();
    m.learn("a", L); m.learn("b", "When a click is refused, hover the menu first and wait.");
    expect(m.told().lessons).toEqual(["When a click is refused, hover the menu first and wait."]);
    const many = ["alpha", "bravo", "carbon", "delta", "echoes", "foxtrot", "golf", "hotel", "india", "juliet"];
    for (const w of many) { s.t += 86_400_000; m.learn(w, `${w} needs ${w}1 before ${w}2`); }
    expect(m.told().lessons).toHaveLength(LESSONS_MAX);
    expect(m.told().lessons.join()).not.toContain("hover");
  });
  it("a second thing learned from the same slip stands beside the first; a line written anew does not close its slip", () => {
    const { m } = made();
    m.learn("k", L); m.learn("k", "After typing, look at the page again: numbers change.");
    expect(m.told().lessons).toHaveLength(2);
    m.slip("j"); m.learn("j", "Echo needs its name first.");
    m.forget("Echo needs", true);
    expect(m.slip("j")).toEqual({ kind: "new" });
  });
  it("nothing of one site, app or person, and nothing long", () => {
    const { m } = made();
    for (const l of ["Open https://a.example/x first", "On shop.example.com press twice", "Mail me@here.kr", "Use account 12345678"]) expect(m.learn("k", l), l).toMatch(/any site or app/);
    expect(m.learn("k", "x ".repeat(200))).toMatch(/at most 300/);
    expect(m.learn("k", "When kis get says tr_id is required, read describe(kis) for the path's tr_id.")).toBeUndefined();
  });
  it("a line the user deleted is not asked for again; one they changed stays as they wrote it", () => {
    const { m, edit, again } = made();
    m.slip("one"); m.learn("one", "alpha needs bravo"); m.slip("two"); m.learn("two", "carbon before delta");
    edit((x) => x.replace(/- alpha.*\n/, "").replace("- carbon before delta", "- carbon after delta"));
    expect(m.slip("one", true)).toBeUndefined();
    expect(m.slip("two", true)).toBeUndefined();
    expect(again().told().lessons).toEqual(["carbon after delta"]);
  });
  it("the user's lines: kept once, bounded, forgotten by their words, as a lesson is", () => {
    const { m } = made();
    expect(m.wish("Open tabs\nin the back.")).toBeUndefined();
    expect(m.wish("Open tabs in the back.")).toBeUndefined();
    expect(m.told().wishes).toEqual(["Open tabs in the back."]);
    for (let i = 1; i < WISHES_MAX; i++) m.wish(`rule ${i}.`);
    expect(m.wish("one more")).toMatch(/forget one first/);
    expect(m.wish("x".repeat(400))).toMatch(/at most 300/);
    m.learn("k", L);
    expect(m.forget("TABS IN")).toEqual(["Open tabs in the back."]);
    expect(m.forget("hover the menu")).toEqual([L]);
    expect(m.forget("nothing like it")).toEqual([]);
    expect(m.told().lessons).toEqual([]);
  });
  it("lines the code wrote before 2026-12-28 and the address book's are not told; the user's own are", () => {
    const { m } = made();
    mkdirSync(join(m.file, ".."), { recursive: true });
    writeFileSync(m.file, "# Browser memory\n\n## What the user asked for\n- Back tabs.\n\n## Slips that came back\n- browser failed: x. What worked next: browser snapshot -i (seen 4, last 2026-12-27)\n- my own line\n- Fees :: https://m.example/fees (used 2, last 2026-12-26)\n");
    writeFileSync(m.file.replace(".md", ".seen.json"), JSON.stringify({ k: { text: "browser failed: x", seen: 4, last: "2026-12-27", shown: true } }));
    expect(m.told()).toEqual({ wishes: ["Back tabs."], lessons: ["my own line"] });
    m.slip("k");
    expect(readFileSync(m.file, "utf8")).not.toMatch(/snapshot|m\.example/);
  });
  it("switched off nothing is kept or told", () => {
    const { m, s } = made();
    s.on = false;
    m.slip("k"); expect(m.slip("k")).toBeUndefined();
    expect(m.told()).toEqual({ wishes: [], lessons: [] });
    expect(existsSync(m.file)).toBe(false);
  });
});
