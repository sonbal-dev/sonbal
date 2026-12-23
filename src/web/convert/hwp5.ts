// HWP 5 (the older binary .hwp) to Markdown with @ohah/hwpjs (MIT), an optional module downloaded on first use (W2,
// design 3 section 9.3). Its reader runs as a child process of this Node under the permission model: it may read only
// its own folder and the one input file, and may not write files, start processes or threads, or (Node 25 and later)
// use the network. The module is new and from one maintainer: the pin, the integrity and the sandbox are what make it
// safe to run on files from the web.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { ensureModule, HWPJS } from "../../core/modules.js";
import { SonbalError } from "../../core/types.js";
import type { Converted } from "./index.js";

/** A document that takes longer than this to read is given up (a malformed file the reader loops on). */
export const HWP_TIMEOUT_MS = 60_000;
/** The reader's output is cut off past this (a document of thousands of pages). */
const MAX_OUTPUT_BYTES = 64 * 1048576;
/** Characters of the reader's own error message kept in ours. */
const ERROR_CHARS = 200;

/** The flag that turns the permission model on: `--permission` from Node 22.13 and 23.5, `--experimental-permission` before. */
export function permissionFlag(allowed: ReadonlySet<string> = process.allowedNodeEnvironmentFlags): string {
  return allowed.has("--permission") ? "--permission" : "--experimental-permission";
}

/** The child's arguments: the permission model, read access to the module and the input only, then the reader. */
export function readerArgs(moduleDir: string, input: string, flag = permissionFlag()): string[] {
  return [flag, `--allow-fs-read=${moduleDir}`, `--allow-fs-read=${input}`, join(moduleDir, "dist", "hwpjs.mjs"), "read", input, "--format", "markdown"];
}

/**
 * The reader's Markdown made plain: its object references (`hwpjs-object:` addresses, not web addresses) go, a table's
 * "[표 n]" label line and an image's placeholder with them, a linked text keeps its text; U+F0A0 (a symbol font's
 * space) and the "&#32;" the reader writes for a leading space become spaces; runs of blank lines become one.
 */
export function tidyHwpMarkdown(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]*\[[^\]\n]*\]\(hwpjs-object:[^)\s]*\)[ \t]*$/gm, "")
    .replace(/!\[[^\]\n]*\]\(hwpjs-object:[^)\s]*\)/g, "")
    .replace(/\[([^\]\n]*)\]\(hwpjs-object:[^)\s]*\)/g, "$1")
    .replace(/\uf0a0/g, " ")
    .replace(/&#32;/g, " ")
    // The blank lines a cell begins or ends with.
    .replace(/^\|.*\|[ \t]*$/gm, (l) => l.replace(/(\| ?)(?:<br>\s*)+/g, "$1").replace(/(?:\s*<br>)+(?= *\|)/g, ""))
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Runs the reader on `input`; resolves with its Markdown, rejects with its own error text. */
function runReader(moduleDir: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, readerArgs(moduleDir, input), { encoding: "utf8", timeout: HWP_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) { resolve(stdout); return; }
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      if (e.killed || e.signal === "SIGTERM") { reject(new SonbalError("upstream_error", `the HWP converter took longer than ${HWP_TIMEOUT_MS / 1000} s and was stopped`)); return; }
      if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") { reject(new SonbalError("bad_request", "the HWP document's text is larger than 64 MB")); return; }
      const said = stderr.replace(/\s+/g, " ").trim().slice(0, ERROR_CHARS);
      reject(new SonbalError("bad_request", `the HWP converter could not read this document${said ? ` (${said})` : ""}`));
    });
  });
}

/** Converts an HWP 5 file: the module installed first when needed (with a progress notice), the file read in the sandbox. */
export async function hwp5ToMarkdown(core: Core, bytes: Uint8Array, o: { onProgress?: (msg: string) => void } = {}): Promise<Converted> {
  return readHwp(await ensureModule(core, HWPJS, o.onProgress ? { onProgress: o.onProgress } : {}), bytes);
}

/** Reads `bytes` with the reader installed in `moduleDir`, from a temporary file only the reader may read. */
export async function readHwp(moduleDir: string, bytes: Uint8Array): Promise<Converted> {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.cli}-hwp-`));
  const input = join(dir, "document.hwp");
  try {
    writeFileSync(input, bytes);
    const markdown = tidyHwpMarkdown(await runReader(moduleDir, input));
    const notes = markdown ? [] : ["the HWP document has no text (it may hold only images or drawings)"];
    return { markdown, notes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
