// Moving a downloaded file the browser left (safe-move.ts, the B5 downloads TOCTOU): the file is opened without following a
// link, compared with the check that saw it, copied from the open file, and a link or rename that put another file at the
// destination is undone.
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyOpened, openChecked, placeOpened } from "../../../src/web/control/safe-move.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sonbal-safe-move-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Whether this system lets the test make a symbolic link (Windows needs a privilege or developer mode). */
function canSymlink(): boolean {
  try { symlinkSync(join(dir, "nothing"), join(dir, "probe")); rmSync(join(dir, "probe")); return true; } catch { return false; }
}

describe("openChecked", () => {
  it("a file swapped for another after its check is refused (dev and ino differ)", async () => {
    const src = join(dir, "guid");
    writeFileSync(src, "downloaded");
    const seen = lstatSync(src);
    // The swap: the checked file goes, another one takes its name.
    renameSync(src, join(dir, "aside"));
    writeFileSync(src, "secret of the daemon");
    await expect(openChecked(src, { seen })).rejects.toThrow("replaced after it was checked");
  });

  it("a file with a second name is refused when it must have one", async () => {
    const src = join(dir, "guid");
    writeFileSync(src, "x");
    linkSync(src, join(dir, "other"));
    await expect(openChecked(src, { single: true })).rejects.toThrow("hard link");
  });

  it("a link put in the file's place is not followed (O_NOFOLLOW) or is refused by the check", async (ctx) => {
    if (!canSymlink()) ctx.skip();
    const target = join(dir, "vault.bin");
    writeFileSync(target, "secret of the daemon");
    const src = join(dir, "guid");
    writeFileSync(src, "downloaded");
    const seen = lstatSync(src);
    rmSync(src);
    symlinkSync(target, src);
    await expect(openChecked(src, { seen })).rejects.toThrow();
  });
});

describe("copyOpened and placeOpened", () => {
  it("a copy reads the open file even when its name now points at another file", async () => {
    const src = join(dir, "guid");
    writeFileSync(src, "downloaded");
    const f = await openChecked(src, { seen: lstatSync(src) });
    try {
      renameSync(src, join(dir, "aside"));
      writeFileSync(src, "secret of the daemon");
      await copyOpened(f, join(dir, "out"));
    } finally { await f.fh.close(); }
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("downloaded");
  });

  it("a copy never replaces a file (EEXIST)", async () => {
    const src = join(dir, "guid");
    writeFileSync(src, "downloaded");
    writeFileSync(join(dir, "out"), "kept");
    const f = await openChecked(src);
    try { await expect(copyOpened(f, join(dir, "out"))).rejects.toMatchObject({ code: "EEXIST" }); } finally { await f.fh.close(); }
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("kept");
  });

  it("a link or rename that landed another file (the source swapped after the open) is undone and fails", async () => {
    for (const how of ["link", "rename"] as const) {
      const src = join(dir, `guid-${how}`);
      writeFileSync(src, "downloaded");
      const f = await openChecked(src, { seen: lstatSync(src) });
      try {
        renameSync(src, join(dir, `aside-${how}`));
        writeFileSync(src, "secret of the daemon");
        await expect(placeOpened(f, src, join(dir, `out-${how}`), how)).rejects.toThrow("replaced while it was being moved");
      } finally { await f.fh.close(); }
      expect(existsSync(join(dir, `out-${how}`))).toBe(false);
    }
  });

  it("the file itself is linked or renamed into place", async () => {
    for (const how of ["link", "rename"] as const) {
      const src = join(dir, `guid-${how}`);
      writeFileSync(src, `downloaded ${how}`);
      const f = await openChecked(src, { seen: lstatSync(src) });
      try { await placeOpened(f, src, join(dir, `out-${how}`), how); } finally { await f.fh.close(); }
      expect(readFileSync(join(dir, `out-${how}`), "utf8")).toBe(`downloaded ${how}`);
    }
  });
});
