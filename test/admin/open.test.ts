// The URL opener: the real one starts the OS opener; <ENVPREFIX>_OPENER=fake (test-only) records the address instead.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeOpenedFile, OPENER_ENV, urlOpener } from "../../src/admin/open.js";
import { tmpHome } from "../helpers/tmp-home.js";

describe("fake opener (test-only)", () => {
  it(`is chosen by ${OPENER_ENV}=fake and appends each address to state/opened-fake.jsonl`, async () => {
    const p = tmpHome();
    const open = urlOpener(p, { [OPENER_ENV]: "fake" });
    expect(await open("http://127.0.0.1:1/a")).toBe(true);
    expect(await open("http://127.0.0.1:1/b")).toBe(true);
    const lines = readFileSync(fakeOpenedFile(p), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { url: string; ts: string });
    expect(lines.map((l) => l.url)).toEqual(["http://127.0.0.1:1/a", "http://127.0.0.1:1/b"]);
    expect(Number.isNaN(Date.parse(lines[0]!.ts))).toBe(false);
  });

  it("is not chosen without the variable (nothing is recorded)", () => {
    const p = tmpHome();
    const open = urlOpener(p, {});
    expect(typeof open).toBe("function");
    expect(existsSync(fakeOpenedFile(p))).toBe(false);
  });
});
