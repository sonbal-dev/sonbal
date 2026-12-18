// Removes workspace files (saved answers, downloads) that nobody touched for files.workspace_keep_days days.
import { readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

/** Files (any depth) last modified before `cutoffMs` are deleted, then folders left empty; returns how many files went. */
export async function pruneWorkspace(dir: string, cutoffMs: number): Promise<number> {
  let n = 0;
  const walk = async (d: string, top: boolean): Promise<void> => {
    let names: string[];
    try { names = await readdir(d); } catch { return; }
    for (const name of names) {
      const p = join(d, name);
      try {
        const s = await stat(p);
        if (s.isDirectory()) await walk(p, false);
        else if (s.isFile() && s.mtimeMs < cutoffMs) { await unlink(p); n++; }
      } catch { /* in use or gone: left for next time */ }
    }
    if (!top) { try { if ((await readdir(d)).length === 0) await rmdir(d); } catch { /* not empty or gone */ } }
  };
  await walk(dir, true);
  return n;
}
