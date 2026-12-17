// Where the user's downloads in the dedicated window go: the system's Downloads folder as the system names it (only
// when it exists), else <home>/Downloads; web.browser.downloads_dir is applied by the window before this.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodePathLine, downloadsFolder, findDownloadsFolder, powershellPaths, WINDOWS_DOWNLOADS_EXPRESSIONS } from "../../../src/web/browser/downloads.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const dirsOf = (list: string[]) => async (p: string): Promise<boolean> => list.includes(p);

describe("downloadsFolder", () => {
  it("Windows: the first candidate that exists (User Shell Folders, then Shell Folders), else home\\Downloads", async () => {
    const isDir = dirsOf(["C:\\Users\\someone\\OneDrive\\다운로드", "E:\\Downloads"]);
    const home = "C:\\Users\\someone";
    expect(await downloadsFolder({ platform: "win32", home, isDir, windowsPaths: async () => ["C:\\Users\\someone\\OneDrive\\다운로드", "E:\\Downloads"] }))
      .toBe("C:\\Users\\someone\\OneDrive\\다운로드");
    expect(await downloadsFolder({ platform: "win32", home, isDir, windowsPaths: async () => ["C:\\Gone", "E:\\Downloads"] })).toBe("E:\\Downloads");
    expect(await downloadsFolder({ platform: "win32", home, isDir, windowsPaths: async () => [] })).toMatch(/someone[\\/]Downloads$/);
    expect(WINDOWS_DOWNLOADS_EXPRESSIONS[0]).toContain("User Shell Folders");
  });

  it("Linux: $XDG_DOWNLOAD_DIR, then user-dirs.dirs (a localized name), with $HOME expanded", async () => {
    const isDir = dirsOf(["/home/u/다운로드", "/data/dl"]);
    const file = 'XDG_DESKTOP_DIR="$HOME/바탕화면"\nXDG_DOWNLOAD_DIR="$HOME/다운로드"\n';
    const readText = async (p: string): Promise<string | undefined> => (p.replace(/\\/g, "/") === "/home/u/.config/user-dirs.dirs" ? file : undefined);
    expect(await downloadsFolder({ platform: "linux", env: {}, home: "/home/u", isDir, readText })).toBe("/home/u/다운로드");
    expect(await downloadsFolder({ platform: "linux", env: { XDG_DOWNLOAD_DIR: "/data/dl" }, home: "/home/u", isDir, readText })).toBe("/data/dl");
    expect(await downloadsFolder({ platform: "linux", env: {}, home: "/home/u", isDir: async () => false, readText })).toMatch(/u[\\/]Downloads$/);
  });

  it("says when the folder is only the home\\Downloads fallback (nothing found: asked again next time)", async () => {
    const home = "C:\\Users\\someone";
    expect(await findDownloadsFolder({ platform: "win32", home, isDir: dirsOf(["E:\\Downloads"]), windowsPaths: async () => ["E:\\Downloads"] }))
      .toEqual({ dir: "E:\\Downloads", fallback: false });
    expect(await findDownloadsFolder({ platform: "win32", home, isDir: dirsOf([]), windowsPaths: async () => [] })).toMatchObject({ fallback: true });
    expect(await findDownloadsFolder({ platform: "linux", env: {}, home: "/home/u", isDir: async () => false, readText: async () => undefined })).toMatchObject({ fallback: true });
    expect(await findDownloadsFolder({ platform: "darwin", env: {}, home: "/Users/u", isDir: async () => true })).toMatchObject({ fallback: false });
  });

  it("macOS: ~/Downloads", async () => {
    expect(await downloadsFolder({ platform: "darwin", env: {}, home: "/Users/u", isDir: async () => true })).toMatch(/Users[\\/]u[\\/]Downloads$/);
  });

  it("a path line is base64 of UTF-8 (Korean survives); '-' or anything else is no path", () => {
    expect(decodePathLine(Buffer.from("C:\\Users\\someone\\OneDrive\\문서\\다운로드", "utf8").toString("base64"))).toBe("C:\\Users\\someone\\OneDrive\\문서\\다운로드");
    expect(decodePathLine("-")).toBeUndefined();
    expect(decodePathLine(undefined)).toBeUndefined();
    expect(decodePathLine("����")).toBeUndefined();
  });
});

describe.skipIf(process.platform !== "win32")("powershellPaths on Windows", () => {
  it("a folder with a Korean name comes back intact through PowerShell; a failing expression gives no path", async () => {
    const dir = tmpDir("내려받기-시험-");
    try {
      const literal = `'${dir.replace(/'/g, "''")}'`;
      const [same, none, real] = await powershellPaths([`(Get-Item -LiteralPath ${literal}).FullName`, "Get-ItemPropertyValue -Path 'HKCU:\\NoSuchKeyHere' -Name 'x'", WINDOWS_DOWNLOADS_EXPRESSIONS[0]!]);
      expect(same).toBe(dir);
      expect(none).toBeUndefined();
      expect(real === undefined || /[\\/]/.test(real)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
