// Moving a downloaded file the browser left (B5 final review, the downloads TOCTOU). When the browser runs as another user
// (run-as.ts) it can write the download folder, so between a check of the file (lstat) and its move it could put a link (or
// another file) in its place, and a copy would then read whatever the link names with the daemon's rights. So the file is
// opened without following a link (O_NOFOLLOW where the system has it), the opened file is checked (fstat: a plain file, the
// same device and inode the check saw), a copy reads from that open file, and a link or rename is checked afterwards (what
// landed at the destination must be the opened file, else it is removed).
import { constants, type Stats } from "node:fs";
import { link, lstat, open, rename, unlink, type FileHandle } from "node:fs/promises";

/** O_NOFOLLOW where the system has it (not on Windows, where the browser never runs as another user). */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const COPY_CHUNK = 1 << 20;

/** A file opened for its move: the handle and what fstat said of it. */
export interface OpenedFile { fh: FileHandle; st: Stats }

/**
 * Opens `path` for reading without following a link, and checks the open file: a plain file, with one name when `single`, and
 * the same device and inode as `seen` (an earlier lstat) when given. Throws (with why) otherwise; the caller closes `fh`.
 */
export async function openChecked(path: string, o: { seen?: Pick<Stats, "dev" | "ino">; single?: boolean } = {}): Promise<OpenedFile> {
  const fh = await open(path, constants.O_RDONLY | NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error("it is not a plain file");
    if (o.single === true && st.nlink !== 1) throw new Error("it has another name (a hard link)");
    if (o.seen !== undefined && (st.dev !== o.seen.dev || st.ino !== o.seen.ino)) throw new Error("it was replaced after it was checked");
    return { fh, st };
  } catch (e) {
    await fh.close().catch(() => undefined);
    throw e;
  }
}

/** Copies the open file into `dest`, a new file (fails with EEXIST on a name that exists; never follows a link there). */
export async function copyOpened(from: OpenedFile, dest: string): Promise<void> {
  const out = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(COPY_CHUNK);
    for (let pos = 0; ;) {
      const { bytesRead } = await from.fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      await out.write(buf, 0, bytesRead);
      pos += bytesRead;
    }
    await out.close();
  } catch (e) {
    await out.close().catch(() => undefined);
    await unlink(dest).catch(() => undefined);
    throw e;
  }
}

/**
 * Puts the open file `from` (opened from `src`) at `dest`: a hard link (`how: "link"`; fails with EEXIST on a name that
 * exists, any other failure copies from the open file) or a rename (`how: "rename"`; another volume copies from the open
 * file). A link or rename that put another file there (the source was swapped after it was opened) is undone and throws.
 * The source's removal is the caller's.
 */
export async function placeOpened(from: OpenedFile, src: string, dest: string, how: "link" | "rename"): Promise<void> {
  try {
    if (how === "link") await link(src, dest);
    else await rename(src, dest);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || (how === "rename" && code !== "EXDEV")) throw e;
    await copyOpened(from, dest);
    return;
  }
  const at = await lstat(dest).catch(() => undefined);
  if (at === undefined || at.dev !== from.st.dev || at.ino !== from.st.ino) {
    await unlink(dest).catch(() => undefined);
    throw new Error("the file was replaced while it was being moved; nothing was moved");
  }
}
