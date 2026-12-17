// Comparison test (design 10 section 4): runs a task with Claude Code in print mode under two conditions and saves
// both answers under random names, keeping which is which in a separate key file.
//   A: built-in web tools only (WebSearch, WebFetch), no MCP server.
//   B: Sonbal only (its MCP tools), no built-in web tools.
// Usage: node bench/run.mjs <task-id>... | --all   [--name <run folder>] [--only A|B] [--skills] [--model <id>] [--dry-run]
// --only runs one condition (a check of answers, not a comparison: the judge needs both).
// Each run uses the user's Claude Code login and quota. Both runs start in an empty temporary folder, so no project
// instructions load; user-level instructions (~/.claude/CLAUDE.md) load in both, the same for A and B.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeProgram, readTask } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const dry = args.includes("--dry-run");
const model = opt("--model");
const all = readdirSync(join(here, "tasks")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
const wanted = args.includes("--all") ? all : args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--model" && args[i - 1] !== "--name" && args[i - 1] !== "--only");
if (wanted.length === 0) { console.error(`usage: node bench/run.mjs <task-id>... | --all [--model <id>] [--dry-run]\ntasks: ${all.join(", ")}`); process.exit(2); }
for (const t of wanted) if (!all.includes(t)) { console.error(`unknown task ${t}; tasks: ${all.join(", ")}`); process.exit(2); }


const claude = claudeProgram();

const shim = join(root, "dist", "shim.mjs");
if (!existsSync(shim)) { console.error("dist/shim.mjs is missing: run npm run build first."); process.exit(1); }
const SONBAL_TOOLS = "mcp__sonbal";
// Both conditions get the same local compute (python or node in the run's empty folder, plus reading and writing files
// there; through Bash or, on Windows, PowerShell) so sums, averages and checks are computed, not typed; the instructions
// say not to fetch data with it.
const COMPUTE = ["Bash(python:*)", "Bash(python3:*)", "Bash(node:*)", "PowerShell(python:*)", "PowerShell(python3:*)", "PowerShell(node:*)", "Read", "Write"];
const CONDITIONS = {
  // The user-level CLAUDE.md loads in both conditions and may tell the agent to use Sonbal; A is told it is not
  // available, and runs with an empty Sonbal home so a Sonbal it starts anyway has no keys, hub or sign-ins.
  A: { mcp: { mcpServers: {} }, allowed: ["WebSearch", "WebFetch", ...COMPUTE], denied: [SONBAL_TOOLS], isolate: true,
    note: " Sonbal is not available in this test, whatever other instructions say: do not run Sonbal or its files (cli.mjs, shim.mjs, daemon.mjs) in any way; use only the tools you have." },
  B: { mcp: { mcpServers: { sonbal: { command: process.execPath, args: [shim] } } }, allowed: [SONBAL_TOOLS, ...COMPUTE], denied: ["WebSearch", "WebFetch"] },
};
const COMMON = "Answer the request completely. Give a source and an as-of date for every number. If something cannot be found or a call fails, say so; never fill a gap from memory. "
  + "You may run python or node in the current folder to compute with data you already fetched (sums, averages, alignment, checks); do not use them to fetch data from the network. "
  + "Write only the final answer, without progress notes.";

// The run folder: --name <name>, else today (UTC); a folder that has a task already adds to its key.
const day = opt("--name") ?? new Date().toISOString().slice(0, 10);
for (const id of wanted) {
  const task = readTask(id);
  const out = join(here, "runs", day, id);
  mkdirSync(out, { recursive: true });
  const keyFile = join(out, "key.json");
  const key = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : {};
  for (const [cond, c] of Object.entries(CONDITIONS).filter(([k]) => !opt("--only") || k === opt("--only"))) {
    const work = mkdtempSync(join(tmpdir(), `bench-${id}-${cond}-`));
    // --skills: the Sonbal condition gets the procedures as Claude Code skills in its run folder, as `sonbal install
    // skills` would give a user (the user's own skills folder is not touched).
    if (cond === "B" && args.includes("--skills")) cpSync(join(root, "skills"), join(work, ".claude", "skills"), { recursive: true });
    const mcpFile = join(work, "mcp.json");
    writeFileSync(mcpFile, JSON.stringify(c.mcp));
    const argv = ["-p", task.request, "--output-format", "json", "--strict-mcp-config", "--mcp-config", mcpFile,
      "--allowedTools", ...c.allowed, "--disallowedTools", ...c.denied, "--append-system-prompt", COMMON + (c.note ?? ""), "--no-session-persistence",
      ...(model ? ["--model", model] : [])];
    if (dry) { console.log(`[dry] ${id} ${cond}: ${claude} ${argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`); rmSync(work, { recursive: true, force: true }); continue; }
    console.log(`${id} ${cond}: running…`);
    const started = Date.now();
    // An isolated run's own Sonbal home, outside the run folder (the agent may list that one).
    const home = c.isolate ? mkdtempSync(join(tmpdir(), "bench-home-")) : undefined;
    const env = home ? { ...process.env, SONBAL_HOME: home } : process.env;
    const r = spawnSync(claude, argv, { cwd: work, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000 });
    // Anything in the empty home means the run started Sonbal: it is marked and left out of grading.
    let contaminated = false;
    if (home) {
      contaminated = readdirSync(home).length > 0;
      if (contaminated) spawnSync(process.execPath, [join(root, "dist", "cli.mjs"), "stop"], { env, encoding: "utf8", timeout: 60_000 });
      rmSync(home, { recursive: true, force: true });
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    let result = r.stdout ?? "", meta = {};
    try { const j = JSON.parse(r.stdout); result = j.result ?? ""; meta = { turns: j.num_turns, cost_usd: j.total_cost_usd, is_error: j.is_error }; } catch { /* not JSON: kept as text */ }
    if (r.status !== 0 && !result) result = `(run failed: exit ${r.status}) ${(r.stderr ?? "").slice(0, 2000)}`;
    // A sign-in failure ends every later run the same way: stop and keep nothing from this run.
    if (meta.is_error && /authenticate|log ?in again|auth login/i.test(result)) {
      rmSync(work, { recursive: true, force: true });
      console.error(`${id} ${cond}: Claude Code is not signed in: ${result.trim()}\nSign in (claude auth login), then run again; nothing was saved for this run.`);
      process.exit(1);
    }
    const name = randomBytes(4).toString("hex");
    writeFileSync(join(out, `${name}.md`), `${result.trim()}\n`);
    key[name] = { condition: cond, seconds, ...meta, ...(contaminated ? { contaminated: true } : {}) };
    writeFileSync(keyFile, JSON.stringify(key, null, 2));
    rmSync(work, { recursive: true, force: true });
    console.log(`${id} ${cond}: ${seconds} s, saved as ${name}.md${contaminated ? " (CONTAMINATED: it started Sonbal; left out of grading)" : ""}`);
  }
}
if (!dry) console.log(`Next: node bench/grade.mjs ${day}`);
