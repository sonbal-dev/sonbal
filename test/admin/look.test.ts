// The sizes of DESIGN.md: a page that uses another one fails here.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DIR = new URL("../../src/admin/ui/", import.meta.url);
const SPACE = [0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80], TEXT = [12, 14, 16, 20, 28, 32], CORNER = [0, 4, 12, 16, 24, 99];
const css = readdirSync(DIR).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(new URL(f, DIR), "utf8")] as const);

/** The declarations of a property whose size is not in the list, as "file: declaration". */
const off = (property: RegExp, unit: "rem" | "px", allowed: number[]): string[] => css.flatMap(([file, text]) =>
  [...text.matchAll(property)].filter((m) => [...m[1]!.matchAll(unit === "rem" ? /(?<![\w.#])-?(\d*\.?\d+)rem/g : /(?<![\w.#])(\d+)px/g)].some((n) => !allowed.includes(Math.round(Number(n[1]) * (unit === "rem" ? 160 : 10)) / 10))).map((m) => `${file}: ${m[0]}`));

describe("the look of the admin pages (DESIGN.md)", () => {
  it("space comes from one scale", () => {
    expect(off(/(?<![\w-])(?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?:([^;}"`]+)/g, "rem", SPACE)).toEqual([]);
  });
  it("text has six sizes", () => { expect(off(/font-size:([^;}"`]+)/g, "rem", TEXT)).toEqual([]); });
  it("the fade above a phone's menu is only on pages that have the menu", () => {
    const frame = css.find(([f]) => f === "frame.ts")![1];
    expect([...frame.matchAll(/([^{}]*)\{mask:linear-gradient/g)].map((m) => m[1]!.trim())).toEqual(["body:not(.bare) main:not(:has(#rooms))"]);
  });
  it("corners have four sizes and the full round", () => { expect(off(/border-radius:([^;}"`]+)/g, "px", CORNER)).toEqual([]); });
});
