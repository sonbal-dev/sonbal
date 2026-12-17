// A new folder of this process's own in a shared parent (a temp folder): made by mkdtemp (a new name, never one made
// beforehand by someone else), narrowed to 0o700, then checked with lstat to be a plain folder owned by this user (nobody
// swapped it for a link meanwhile). B2 Task 14b made this for the downloads folder; browser_run's run folder uses it too.
import { lstatSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

/** Why a folder just made is not this user's own plain folder, or undefined when it is. */
export function ownFolderProblem(st: Pick<Stats, "isDirectory" | "isSymbolicLink" | "uid">, platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): string | undefined {
  if (st.isSymbolicLink()) return "it is a link";
  if (!st.isDirectory()) return "it is not a folder";
  if (platform !== "win32" && uid !== undefined && st.uid !== uid) return "another user owns it";
  return undefined;
}

/**
 * Whether a folder made earlier by makePrivateDir may be used again: it is still there and still this user's own plain
 * folder (a temp cleaner may have removed it, and another local user made one of the same name since).
 */
export function stillOwnFolder(dir: string, o: { lstat?: (p: string) => Pick<Stats, "isDirectory" | "isSymbolicLink" | "uid">; platform?: NodeJS.Platform; uid?: number } = {}): boolean {
  try {
    const st = (o.lstat ?? lstatSync)(dir);
    return ownFolderProblem(st, o.platform ?? process.platform, "uid" in o ? o.uid : process.getuid?.()) === undefined;
  } catch {
    return false;
  }
}

/**
 * Makes `<parent>/<prefix>XXXXXX` (the parent made if missing), 0o700, and checks it (ownFolderProblem). A folder that
 * fails the check is removed and the call throws, naming the folder and the reason. `mode` (e.g. 2770 for a folder shared
 * with a group) is set only after the check passed.
 */
export async function makePrivateDir(parent: string, prefix: string, mode = 0o700): Promise<string> {
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, prefix));
  let problem: string | undefined;
  try {
    await chmod(dir, 0o700).catch(() => undefined);
    problem = ownFolderProblem(await lstat(dir));
    if (problem === undefined && mode !== 0o700) await chmod(dir, mode);
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }
  if (problem !== undefined) {
    // Removing a link removes the link, not what it points to.
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`the folder ${dir} is not this user's own folder (${problem})`);
  }
  return dir;
}
