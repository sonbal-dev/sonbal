// The upload and file rules on B1's local-file guard (B2 Task 13a; 7.5, J11, J15, gap 6, P15): the Sonbal home is
// refused except its workspace, relative paths name workspace files, browser.upload_dirs narrows uploads, a missing file
// is said to be missing.
import { linkSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localPathBlocked, localPathNextSteps, localPathRefusal, localPathRefusalOf, REAL_FS, resolveLocalPath, type LocalFileRule } from "../../../src/web/control/local-files.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const HOME_W = "C:\\Users\\u\\.sonbal";
const win: LocalFileRule = { home: HOME_W, workspace: `${HOME_W}\\workspace`, fileUrls: "allow", platform: "win32" };
const nix: LocalFileRule = { home: "/home/u/.sonbal", workspace: "/home/u/.sonbal/workspace", fileUrls: "allow", platform: "linux" };
const up = { purpose: "upload" } as const;

describe("localPathRefusal for uploads, by the strings (no file system)", () => {
  it("a file in the workspace is allowed; B1's rule without a purpose still refuses it", () => {
    expect(localPathRefusal(`${HOME_W}\\workspace\\downloads\\report.pdf`, { ...win, ...up })).toBeUndefined();
    expect(localPathRefusal("/home/u/.sonbal/workspace/report.pdf", { ...nix, ...up })).toBeUndefined();
    expect(localPathRefusal(`${HOME_W}\\workspace\\a.txt`, { ...win, purpose: "file" })).toBeUndefined();
    expect(localPathBlocked(`${HOME_W}\\workspace\\report.pdf`, win)).toBe(true);
  });

  it("the rest of the home and the master key file are refused, with the reason", () => {
    for (const p of [`${HOME_W}\\vault\\secrets.db`, `${HOME_W}\\state\\kv\\x.json`, `${HOME_W}\\config.yaml`, HOME_W, `${HOME_W}\\audit\\2026-11-29.jsonl`]) {
      expect(localPathRefusal(p, { ...win, ...up }), p).toMatch(/inside the Sonbal home/);
    }
    expect(localPathRefusal("/run/secrets/key", { ...nix, ...up, masterKeyFile: "/run/secrets/key" })).toMatch(/master key file/);
    expect(localPathRefusal("/proc/self/environ", { ...nix, ...up })).toMatch(/\/proc/);
    expect(localPathBlocked(`${HOME_W}\\vault\\master.key`, { ...win, ...up })).toBe(true);
  });

  it("the home in another case on win32, and .. from the workspace into the home, are refused", () => {
    expect(localPathRefusal("c:\\USERS\\u\\.SONBAL\\Vault\\master.key", { ...win, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal(`${HOME_W}\\workspace\\..\\vault\\master.key`, { ...win, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal(`${HOME_W}\\workspace\\sub\\..\\..\\state\\x`, { ...win, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal("/home/u/.sonbal/workspace/../vault/master.key", { ...nix, ...up })).toMatch(/inside the Sonbal home/);
    // The workspace's own name folds case too; a sibling whose name only starts like it does not.
    expect(localPathRefusal("c:\\users\\u\\.sonbal\\WORKSPACE\\a.txt", { ...win, ...up })).toBeUndefined();
    expect(localPathRefusal(`${HOME_W}\\workspace-old\\a.txt`, { ...win, ...up })).toMatch(/inside the Sonbal home/);
    // Linux names a file in one case only: the workspace in another case is another folder of the home.
    expect(localPathRefusal("/home/u/.sonbal/Workspace/a.txt", { ...nix, ...up })).toMatch(/inside the Sonbal home/);
  });

  it("a relative path is resolved in the workspace (and checked there); at the gate it stays refused", () => {
    expect(resolveLocalPath("downloads\\report.pdf", win)).toBe(`${HOME_W}\\workspace\\downloads\\report.pdf`);
    expect(resolveLocalPath("report.pdf", nix)).toBe("/home/u/.sonbal/workspace/report.pdf");
    expect(resolveLocalPath("D:\\up\\a.txt", win)).toBe("D:\\up\\a.txt");
    // Not plain relative: drive-relative and rooted-without-drive Windows forms are not resolved.
    expect(resolveLocalPath("D:a.txt", win)).toBeUndefined();
    expect(resolveLocalPath("\\a.txt", win)).toBeUndefined();
    expect(resolveLocalPath("a.txt", { ...win, workspace: undefined })).toBeUndefined();
    expect(localPathRefusal("report.pdf", { ...win, ...up })).toBeUndefined();
    expect(localPathRefusal("../vault/master.key", { ...win, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal("..\\..\\.sonbal\\vault\\master.key", { ...win, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal("report.pdf", { ...win, ...up, relative: "refuse" })).toMatch(/relative path/);
    expect(localPathRefusal("D:a.txt", { ...win, ...up })).toMatch(/relative path/);
    expect(localPathRefusal("report.pdf", win)).toMatch(/relative path/);
  });

  it("with browser.upload_dirs set only those folders are allowed, the workspace only when listed", () => {
    const dirs = { ...win, ...up, uploadDirs: ["D:\\uploads"] };
    expect(localPathRefusal("D:\\uploads\\a.txt", dirs)).toBeUndefined();
    expect(localPathRefusal("d:\\UPLOADS\\deep\\b.txt", dirs)).toBeUndefined();
    expect(localPathRefusal("D:\\uploads-old\\a.txt", dirs)).toMatch(/browser\.upload_dirs/);
    expect(localPathRefusal("D:\\other\\a.txt", dirs)).toMatch(/browser\.upload_dirs/);
    expect(localPathRefusal(`${HOME_W}\\workspace\\a.txt`, dirs)).toMatch(/browser\.upload_dirs/);
    expect(localPathRefusal("a.txt", dirs)).toMatch(/browser\.upload_dirs/);
    const listed = { ...dirs, uploadDirs: ["D:\\uploads", `${HOME_W}\\workspace`] };
    expect(localPathRefusal(`${HOME_W}\\workspace\\a.txt`, listed)).toBeUndefined();
    // Listing the home does not open it: the home stays refused.
    expect(localPathRefusal(`${HOME_W}\\vault\\master.key`, { ...dirs, uploadDirs: [HOME_W] })).toMatch(/inside the Sonbal home/);
    // An empty list is no limit; upload_dirs is about uploads only, not the files the daemon reads.
    expect(localPathRefusal("D:\\other\\a.txt", { ...dirs, uploadDirs: [] })).toBeUndefined();
    expect(localPathRefusal("D:\\other\\a.txt", { ...dirs, purpose: "file" })).toBeUndefined();
  });

  it("B1's Windows forms still fail closed for uploads", () => {
    for (const p of ["\\\\server\\share\\a.txt", "\\\\?\\C:\\a.txt", "D:\\a.txt::$DATA", "D:\\a.txt.", "D:\\dir \\a.txt"]) {
      expect(localPathRefusal(p, { ...win, ...up }), p).toBeDefined();
    }
  });
});

describe("localPathRefusal for uploads against the real file system", () => {
  /** A home with a vault, state and a workspace file, and a plain file and a key file outside it. */
  function layout(): { base: string; home: string; ws: string; key: string; plain: string; rule: LocalFileRule } {
    const base = realpathSync.native(tmpDir("upload-"));
    const home = join(base, ".sonbal");
    const ws = join(home, "workspace");
    for (const d of ["vault", "state", "workspace"]) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, "vault", "master.key"), "SECRET");
    writeFileSync(join(home, "vault", "secrets.db"), "SECRETS");
    writeFileSync(join(home, "state", "x.json"), "{}");
    writeFileSync(join(ws, "report.pdf"), "%PDF");
    const key = join(base, "key.txt");
    writeFileSync(key, "SECRET2");
    const plain = join(base, "plain.txt");
    writeFileSync(plain, "hi");
    return { base, home, ws, key, plain, rule: { home, workspace: ws, masterKeyFile: key, fileUrls: "allow", platform: process.platform, fs: REAL_FS } };
  }

  it("a downloaded file in the workspace and a plain file are allowed; the vault, state and key file are refused", () => {
    const l = layout();
    expect(localPathRefusal(join(l.ws, "report.pdf"), { ...l.rule, ...up })).toBeUndefined();
    expect(localPathRefusal("report.pdf", { ...l.rule, ...up })).toBeUndefined();
    expect(localPathRefusal(l.plain, { ...l.rule, ...up })).toBeUndefined();
    expect(localPathRefusal(join(l.home, "vault", "secrets.db"), { ...l.rule, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal(join(l.home, "state", "x.json"), { ...l.rule, ...up })).toMatch(/inside the Sonbal home/);
    expect(localPathRefusal(l.key, { ...l.rule, ...up })).toMatch(/master key file/);
  });

  it("a link or junction from the workspace into the vault, and a hard link of a master key file in it, are refused", () => {
    const l = layout();
    const link = join(l.ws, "innocent");
    symlinkSync(join(l.home, "vault"), link, process.platform === "win32" ? "junction" : "dir");
    expect(localPathRefusal(join(link, "secrets.db"), { ...l.rule, ...up })).toMatch(/link from the workspace into the rest of the Sonbal home/);
    expect(localPathRefusal("innocent/master.key", { ...l.rule, ...up })).toMatch(/link from the workspace/);
    // B1's identity check of the key files stays: a hard link of one is the key file, wherever it is.
    const hardKey = join(l.ws, "copy.key");
    linkSync(join(l.home, "vault", "master.key"), hardKey);
    expect(localPathRefusal(hardKey, { ...l.rule, ...up })).toMatch(/master key file \(a hard link of it\)/);
    // Other hard links are not refused (default allow; a page cannot make one): home files other than the key files are
    // protected by their path, as everywhere else on the PC.
    const hard = join(l.ws, "copy.db");
    linkSync(join(l.home, "vault", "secrets.db"), hard);
    expect(localPathRefusal(hard, { ...l.rule, ...up })).toBeUndefined();
    // A link from elsewhere into the workspace names a workspace file: allowed.
    const into = join(l.base, "to-ws");
    symlinkSync(l.ws, into, process.platform === "win32" ? "junction" : "dir");
    expect(localPathRefusal(join(into, "report.pdf"), { ...l.rule, ...up })).toBeUndefined();
  });

  it("a missing file says no such file; a folder is not a file", () => {
    const l = layout();
    expect(localPathRefusal(join(l.ws, "gone.pdf"), { ...l.rule, ...up })).toBe("no such file");
    expect(localPathRefusal("gone.pdf", { ...l.rule, purpose: "file" })).toBe("no such file");
    expect(localPathRefusal(join(l.base, "gone.txt"), { ...l.rule, ...up })).toBe("no such file");
    expect(localPathRefusal(l.base, { ...l.rule, ...up })).toMatch(/folder/);
    // A missing file in the vault is refused for being there, not for being missing.
    expect(localPathRefusal(join(l.home, "vault", "gone"), { ...l.rule, ...up })).toMatch(/inside the Sonbal home/);
  });

  it("upload_dirs is checked by the real path: a link inside a listed folder that leads out is refused", () => {
    const l = layout();
    const allowed = join(l.base, "allowed");
    const outside = join(l.base, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    writeFileSync(join(allowed, "a.txt"), "a");
    writeFileSync(join(outside, "b.txt"), "b");
    symlinkSync(outside, join(allowed, "door"), process.platform === "win32" ? "junction" : "dir");
    const rule = { ...l.rule, ...up, uploadDirs: [allowed] };
    expect(localPathRefusal(join(allowed, "a.txt"), rule)).toBeUndefined();
    expect(localPathRefusal(join(allowed, "door", "b.txt"), rule)).toMatch(/browser\.upload_dirs/);
    expect(localPathRefusal(join(outside, "b.txt"), rule)).toMatch(/browser\.upload_dirs/);
  });
});

describe("a ~ path and what to do next", () => {
  it("a path starting with ~ is not taken for a workspace file: it is refused, saying ~ is not expanded", () => {
    for (const p of ["~", "~/a.txt", "~\\a.txt"]) {
      expect(resolveLocalPath(p, nix), p).toBeUndefined();
      expect(localPathRefusal(p, { ...nix, ...up }), p).toMatch(/~ is not expanded/);
    }
    // A name that only starts with ~ is a plain relative name.
    expect(resolveLocalPath("~draft.txt", nix)).toBe("/home/u/.sonbal/workspace/~draft.txt");
  });

  it("each refusal comes with next steps; copying into the workspace is offered only where it applies", () => {
    const steps = (path: string, o: Parameters<typeof localPathRefusalOf>[1]): string[] => {
      const r = localPathRefusalOf(path, o);
      expect(r, path).toBeDefined();
      return localPathNextSteps(r!, path, o);
    };
    const ws = `${HOME_W}\\workspace`;
    // The home, the key file: another file, never a copy of it.
    for (const p of [`${HOME_W}\\vault\\secrets.db`, `${HOME_W}\\workspace\\..\\state\\x`]) {
      const s = steps(p, { ...win, ...up });
      expect(s.join(" "), p).toMatch(/Use another file/);
      expect(s.join(" "), p).not.toMatch(/[Cc]opy/);
    }
    // A share or stream form: copy it into the workspace.
    expect(steps("\\\\server\\share\\a.txt", { ...win, ...up }).join(" ")).toContain(`Copy the file into the workspace folder (${ws})`);
    // A relative path at the gate: the full path it would name.
    expect(steps("report.pdf", { ...win, ...up, relative: "refuse" }).join(" ")).toContain(`${ws}\\report.pdf`);
    // Outside upload_dirs: copy into a listed folder; the workspace when it is listed.
    const dirs = { ...win, ...up, uploadDirs: ["D:\\uploads"] };
    expect(steps("D:\\other\\a.txt", dirs).join(" ")).toContain("Copy the file into one of browser.upload_dirs (D:\\uploads)");
    expect(steps("D:\\other\\a.txt", { ...dirs, uploadDirs: ["D:\\uploads", ws] }).join(" ")).toContain(`Copy the file into the workspace folder (${ws})`);
    expect(steps("D:\\other\\a.txt", dirs).join(" ")).toMatch(/only the user changes browser\.upload_dirs/);
  });
});

describe("uploads from a network folder", () => {
  const home = "C:\\Users\\u\\.sonbal";
  const rule = { home, workspace: `${home}\\workspace`, fileUrls: "allow" as const, platform: "win32" as const, purpose: "upload" as const, networkFiles: "private" as const, ownHosts: () => ["main"],
    // A server is never asked: a call here would hold the daemon up while it is off.
    fs: { realpath: (): string => { throw new Error("asked"); }, identity: () => { throw new Error("asked"); }, entry: () => { throw new Error("asked"); } } };
  it("goes by the words of the path only, and by browser.upload_dirs", () => {
    expect(localPathRefusal("\\\\nas\\share\\a.txt", rule)).toBeUndefined();
    expect(localPathRefusal("\\\\files.example.com\\x\\a.txt", rule)).toContain("browser.network_files");
    expect(localPathRefusal("\\\\main\\C$\\a.txt", rule)).toContain("this computer");
    expect(localPathRefusal("\\\\nas\\share\\a.txt", { ...rule, uploadDirs: ["\\\\nas\\share"] })).toBeUndefined();
    expect(localPathRefusal("\\\\nas\\other\\a.txt", { ...rule, uploadDirs: ["\\\\nas\\share"] })).toContain("browser.upload_dirs");
  });
});
