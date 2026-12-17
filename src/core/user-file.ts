// Reads a file a user named by absolute path, with a size cap. Shared by the CLI commands (secret import, connector
// add) and the PC's `read_file` job, so both refuse the same way.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A refusal with a message fit to show the user as it is. */
export class UserFileError extends Error {}

/** The file's text, or throws UserFileError (relative path, larger than `maxBytes`, unreadable). */
export function readUserFile(path: string, what: string, maxBytes: number): string {
  if (!isAbsolute(path)) throw new UserFileError(`${what}: the path must be absolute.`);
  try {
    const size = statSync(path).size;
    if (size > maxBytes) throw new UserFileError(`${what}: ${path} is ${size} bytes, larger than ${maxBytes} bytes.`);
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof UserFileError) throw e;
    throw new UserFileError(`Cannot read ${path}: ${(e as NodeJS.ErrnoException).code ?? errorText(e)}.`);
  }
}
