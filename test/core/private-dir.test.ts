// makePrivateDir (the final review's I3, shared with B2 Task 14b's download folder): a new folder by mkdtemp, 0o700,
// checked to be this user's own plain folder.
import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { makePrivateDir, ownFolderProblem, stillOwnFolder } from "../../src/core/private-dir.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const stats = (o: { dir?: boolean; link?: boolean; uid?: number }) => ({ isDirectory: () => o.dir ?? true, isSymbolicLink: () => o.link ?? false, uid: o.uid ?? 1000 });

describe("makePrivateDir", () => {
  it("makes a new folder under the parent (made if missing) each time, named by the prefix, 0o700 off Windows", async () => {
    const parent = join(tmpDir("private-dir-"), "not-yet");
    const a = await makePrivateDir(parent, "sonbal-run-");
    const b = await makePrivateDir(parent, "sonbal-run-");
    expect(a).not.toBe(b);
    for (const d of [a, b]) {
      expect(dirname(d)).toBe(parent);
      expect(basename(d)).toMatch(/^sonbal-run-.{6}$/);
      expect(lstatSync(d).isDirectory()).toBe(true);
      if (process.platform !== "win32") expect(statSync(d).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(parent).sort()).toEqual([basename(a), basename(b)].sort());
  });

  it("stillOwnFolder: a folder made earlier is reused only while it is still this user's own plain folder", async () => {
    const dir = await makePrivateDir(tmpDir("private-dir-again-"), "sonbal-run-");
    expect(stillOwnFolder(dir)).toBe(true);
    expect(stillOwnFolder(join(dir, "gone"))).toBe(false);
    const lstat = () => stats({ uid: 1001 });
    expect(stillOwnFolder(dir, { lstat, platform: "linux", uid: 1000 })).toBe(false);
    expect(stillOwnFolder(dir, { lstat: () => stats({ link: true }), platform: "linux", uid: 1001 })).toBe(false);
    expect(stillOwnFolder(dir, { lstat: () => stats({ uid: 1000 }), platform: "linux", uid: 1000 })).toBe(true);
  });

  it("ownFolderProblem: a link, a non-folder and (off Windows) another user's folder are refused", () => {
    expect(ownFolderProblem(stats({}), "linux", 1000)).toBeUndefined();
    expect(ownFolderProblem(stats({ link: true }), "linux", 1000)).toBe("it is a link");
    expect(ownFolderProblem(stats({ dir: false }), "linux", 1000)).toBe("it is not a folder");
    expect(ownFolderProblem(stats({ uid: 1001 }), "linux", 1000)).toBe("another user owns it");
    expect(ownFolderProblem(stats({ uid: 1001 }), "win32", 1000)).toBeUndefined();
    expect(ownFolderProblem(stats({ uid: 1001 }), "linux", undefined)).toBeUndefined();
  });
});
