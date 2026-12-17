// Shared by bench/run.mjs, bench/grade.mjs, bench/judge.mjs and their tests.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const SOURCE_MARK = /https?:\/\/|\]\(|\bsources?\b|출처|근거|\[\^?\d+\]|[¹²³⁴⁵⁶⁷⁸⁹]|\bvia\b|\b(?:GET|POST) \/|endpoint|\bAPI\b|공시|접수번호|release no|accession/i;
const SOURCE_HEADING = /^(?:#{1,6}\s*|\*\*)?\s*(?:sources?|references?|출처|참고(?:\s*자료)?|근거)\b/i;
const SOURCE_COLUMN = /source|출처|근거|endpoint|reference|from|via/i;
const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const isSeparator = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/**
 * Lines that state a number with nothing naming where it came from. A number counts as sourced when its line has a
 * link, URL, footnote marker or source word; when it is a table row whose source column is filled; or when it sits in a
 * "Sources" / "출처" section (those lines are the sources themselves). Dates, list markers, headings and code are not
 * numbers here.
 */
export function unsourcedNumbers(text) {
  const lines = text.split(/\r?\n/);
  let n = 0, inSources = false, inCode = false, sourceCol = -1;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*```/.test(raw)) { inCode = !inCode; continue; }
    if (inCode) continue;
    if (/^\s*#{1,6}\s/.test(raw) || /^\s*\*\*[^*]+\*\*\s*:?\s*$/.test(raw)) { inSources = SOURCE_HEADING.test(raw.replace(/^\s*#+\s*/, "")); sourceCol = -1; continue; }
    if (SOURCE_HEADING.test(raw.trim()) && raw.trim().length < 40) { inSources = true; continue; }
    const isRow = /^\s*\|.*\|\s*$/.test(raw);
    if (isRow && i + 1 < lines.length && isSeparator(lines[i + 1])) {   // a table header
      sourceCol = cells(raw).findIndex((c) => SOURCE_COLUMN.test(c));
      i++;
      continue;
    }
    if (!isRow) sourceCol = -1;
    if (inSources) continue;
    const line = raw.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").replace(/\b\d{4}-\d{2}(?:-\d{2})?(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\b/g, "").replace(/\b\d{4}년\s*\d{1,2}월(?:\s*\d{1,2}일)?/g, "");
    if (!/\d/.test(line.replace(/\[\^?\d+\]/g, ""))) continue;
    if (SOURCE_MARK.test(raw)) continue;
    if (isRow && sourceCol >= 0) { const c = cells(raw)[sourceCol]; if (c && !/^[-–—]?$/.test(c)) continue; }
    n++;
  }
  return n;
}

/**
 * The claude program to start without a shell (a shell would join the request text unquoted): BENCH_CLAUDE, else on
 * Windows the claude.exe that npm's claude.cmd runs, else "claude" from PATH.
 */
export function claudeProgram() {
  if (process.env.BENCH_CLAUDE) return process.env.BENCH_CLAUDE;
  if (process.platform !== "win32") return "claude";
  for (const dir of (process.env.PATH ?? "").split(";")) {
    if (!dir) continue;
    for (const exe of [join(dir, "claude.exe"), join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")]) if (existsSync(exe)) return exe;
  }
  console.error("claude.exe was not found on PATH; set BENCH_CLAUDE to its full path."); process.exit(1);
}

export function readTask(id) {
  const text = readFileSync(join(here, "tasks", `${id}.md`), "utf8").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${id}.md has no front matter`);
  const field = (k) => new RegExp(`^${k}:\\s*(.*)$`, "m").exec(m[1])?.[1]?.trim() ?? "";
  return { id, procedure: field("procedure"), criteria: field("criteria"), request: m[2].trim() };
}
