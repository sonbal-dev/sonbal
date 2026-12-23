import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HWPJS } from "../../src/core/modules.js";
import { permissionFlag, readerArgs, readHwp, tidyHwpMarkdown } from "../../src/web/convert/hwp5.js";
import { tmpDir } from "../helpers/tmp-dir.js";

/** The converter installed as a dev dependency: the same pinned version the daemon downloads. */
const MODULE = resolve("node_modules/@ohah/hwpjs");

/** An HWP 5 file made by the converter itself from `text` (no third-party document in the repository). */
function makeHwp(text: string): Uint8Array {
  const dir = tmpDir("sonbal-hwp-");
  writeFileSync(join(dir, "in.txt"), text);
  execFileSync(process.execPath, [join(MODULE, "dist", "hwpjs.mjs"), "create", "--format", "hwp5", "--output", join(dir, "out.hwp"), "--text-file", join(dir, "in.txt"), "--allow-stale-layout"]);
  return new Uint8Array(readFileSync(join(dir, "out.hwp")));
}

describe("HWP 5 conversion", () => {
  it("the dev dependency the tests run is the version and tarball the daemon downloads", () => {
    const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as { packages: Record<string, { version: string; resolved: string; integrity: string }> };
    expect(lock.packages["node_modules/@ohah/hwpjs"]).toMatchObject({ version: HWPJS.version, resolved: HWPJS.tarball, integrity: HWPJS.integrity });
  });

  it("tidies the reader's Markdown: object references go, linked text stays, symbol-font and entity spaces become spaces", () => {
    const md = [
      "", "", "[표 1](hwpjs-object:abc/hwp5/s0/table/13)", "",
      "| a | ![이미지 2](hwpjs-object:abc/hwp5/s0/image/20) 보도자료 |", "| --- | --- |", "", "", "",
      "재외동포청인천시 [각주](hwpjs-object:abc/hwp5/s0/note/1)", "&#32;   ※ 경력", "",
    ].join("\r\n");
    expect(tidyHwpMarkdown("| <br><br>국세청 | 가<br>나 <br> |\n| --- | --- |")).toBe("| 국세청 | 가<br>나 |\n| --- | --- |");
    expect(tidyHwpMarkdown(md)).toBe("| a |  보도자료 |\n| --- | --- |\n\n재외동포청 인천시 각주\n    ※ 경력");
  });

  it("runs the reader under the permission model, reading only its own folder and the input", () => {
    const args = readerArgs("/m/hwpjs", "/t/document.hwp", "--permission");
    expect(args).toEqual(["--permission", "--allow-fs-read=/m/hwpjs", "--allow-fs-read=/t/document.hwp", join("/m/hwpjs", "dist", "hwpjs.mjs"), "read", "/t/document.hwp", "--format", "markdown"]);
    expect(args.some((a) => /allow-(fs-write|child-process|worker|net|addons|wasi)/.test(a))).toBe(false);
    expect(permissionFlag(new Set(["--permission"]))).toBe("--permission");
    expect(permissionFlag(new Set(["--experimental-permission"]))).toBe("--experimental-permission");
  });

  it("reads a real HWP 5 file in the sandbox", async () => {
    const r = await readHwp(MODULE, makeHwp("전력거래소 법률고문 위촉 공모\n\nSonbal reads HWP 5 files.\n"));
    expect(r.markdown).toContain("전력거래소 법률고문 위촉 공모");
    expect(r.markdown).toContain("Sonbal reads HWP 5 files.");
    expect(r.markdown).not.toContain("hwpjs-object:");
    expect(r.notes).toEqual([]);
  }, 60_000);

  it("a file the reader cannot read is a bad_request with the reader's own words", async () => {
    const e = await readHwp(MODULE, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4])).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect((e as Error).message).toMatch(/^the HWP converter could not read this document/);
  }, 60_000);
});
