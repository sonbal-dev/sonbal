// Research procedures (design 10 section 2): skills/<name>/SKILL.md, shipped beside the bundle (dist/skills, server/skills
// in the MCPB) and read on first use. The same files are Claude skills (`sonbal install skills` copies them) and the
// help topics "procedure" and "procedure-<name>" for clients without skills.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Procedure { name: string; skill: string; description: string; body: string; file: string }

/** skills/ beside the bundle, else <repo>/skills when running from source. */
export function skillsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const beside = join(here, "skills");
  return existsSync(beside) || basename(dirname(here)) !== "src" ? beside : join(here, "..", "..", "skills");
}

let cache: { dir: string; list: Procedure[] } | undefined;

/** The procedures of `dir`: folders named sonbal-<name> holding a SKILL.md with name and description in its front matter. */
export function procedures(dir = skillsDir()): Procedure[] {
  if (cache?.dir === dir) return cache.list;
  const list: Procedure[] = [];
  let names: string[] = [];
  try { names = existsSync(dir) ? readdirSync(dir).sort() : []; } catch { names = []; }
  for (const n of names) {
    const file = join(dir, n, "SKILL.md");
    if (!n.startsWith("sonbal-") || !existsSync(file)) continue;
    const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const m = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text);
    if (!m) continue;
    const field = (k: string): string => new RegExp(`^${k}:\\s*(.*)$`, "m").exec(m[1]!)?.[1]?.trim() ?? "";
    list.push({ name: n.slice("sonbal-".length), skill: n, description: field("description"), body: m[2]!.trim(), file });
  }
  cache = { dir, list };
  return list;
}

/** The help topics: "procedure" (the list) and "procedure-<name>" (one body). */
export function procedureTopics(dir = skillsDir()): Record<string, string> {
  const list = procedures(dir);
  if (list.length === 0) return {};
  const index = `# Research procedures\n\nStep-by-step procedures for common tasks; read one with help("procedure-<name>"). `
    + `In Claude Code they are also skills (\`sonbal install skills\`).\n\n`
    + list.map((p) => `- procedure-${p.name}: ${p.description}`).join("\n") + "\n";
  return { procedure: index, ...Object.fromEntries(list.map((p) => [`procedure-${p.name}`, `${p.body}\n`])) };
}
