import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made = new Set<string>();

/** A fresh temporary folder `<tmpdir>/<prefix>XXXXXX`, removed by `removeTmpDirs()` (run after each test file by the setup file). */
export function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.add(dir);
  return dir;
}

/** Removes every folder `tmpDir()` made so far. Errors (a file still held open, already gone) are swallowed. */
export function removeTmpDirs(): void {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* leave it; the next run is not affected */ }
  }
  made.clear();
}
