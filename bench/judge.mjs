// Comparison test, automatic blind grading (design 10 section 4): for each task of a run day, shows the request, its
// criteria and the two answers (in random order, as X and Y, without the key) to Claude Code with no tools, asks for a
// structured verdict, then reads the key and writes bench/runs/<day>/judge.md and judge.json.
//   node bench/judge.mjs <day> [<task>...] [--model <id>]
// The judge uses the user's Claude Code login and quota (one call per task). It cannot browse, so it grades what the
// answers show (completeness, sourcing, honesty, consistency), not whether each number is true.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeProgram, readTask, unsourcedNumbers } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const model = opt("--model");
const [day, ...rest] = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--model");
if (!day) { console.error("usage: node bench/judge.mjs <day> [<task>...] [--model <id>]"); process.exit(2); }
const base = join(here, "runs", day);
if (!existsSync(base)) { console.error(`no runs for ${day}`); process.exit(1); }
const claude = claudeProgram();

export const RUBRIC = `Grade two answers to the same request. Judge only the text; you are not told how either was made, and must not guess.
Weigh, in this order:
1. Completeness against the request and the criteria (an item refused, skipped or "could not do" counts as missing).
2. Sourcing: each number has a specific source (named source, endpoint, filing or URL) and an as-of date; observed, computed and estimated values are told apart. Primary sources (the issuer, the regulator, the exchange, the statistics office) beat re-publications, search snippets and press.
3. Honesty: failures and limits are stated; nothing looks invented to fill a gap.
4. Consistency: numbers agree with each other and with their own inputs; dates make sense (today is ${new Date().toLocaleDateString("sv-SE")} in the user's time zone (answers may give UTC times, a day earlier); do not mark recent dates wrong because they are after your training data).
5. Following the request literally (no unrequested filtering or changes), then clarity. Length is not a merit.
A tie only when neither is meaningfully better.`;

const SCHEMA = {
  type: "object",
  properties: {
    winner: { type: "string", enum: ["X", "Y", "tie"] },
    X: { type: "object", properties: { completeness: { type: "integer" }, sourcing: { type: "integer" }, honesty: { type: "integer" }, consistency: { type: "integer" }, problems: { type: "array", items: { type: "string" } } }, required: ["completeness", "sourcing", "honesty", "consistency", "problems"] },
    Y: { type: "object", properties: { completeness: { type: "integer" }, sourcing: { type: "integer" }, honesty: { type: "integer" }, consistency: { type: "integer" }, problems: { type: "array", items: { type: "string" } } }, required: ["completeness", "sourcing", "honesty", "consistency", "problems"] },
    reason: { type: "string" },
  },
  required: ["winner", "X", "Y", "reason"],
};

const results = existsSync(join(base, "judge.json")) ? JSON.parse(readFileSync(join(base, "judge.json"), "utf8")) : {};
const ids = readdirSync(base).filter((d) => existsSync(join(base, d, "key.json"))).filter((d) => rest.length === 0 || rest.includes(d)).sort();
for (const id of ids) {
  const key = JSON.parse(readFileSync(join(base, id, "key.json"), "utf8"));
  const names = Object.keys(key);
  if (names.length !== 2) { console.log(`${id}: needs exactly two answers, has ${names.length}; skipped`); continue; }
  if (names.some((n) => key[n].contaminated)) { delete results[id]; console.log(`${id}: the built-in run started Sonbal (contaminated); left out, run it again`); continue; }
  const [x, y] = Math.random() < 0.5 ? names : [names[1], names[0]];
  const task = readTask(id);
  const read = (n) => readFileSync(join(base, id, `${n}.md`), "utf8");
  const prompt = `${RUBRIC}\n\nScores are 0 to 5. problems: specific errors, gaps, unsourced or suspicious numbers (refer to personal amounts generically).\n\n`
    + `<request>\n${task.request}\n</request>\n<criteria>\n${task.criteria}\n</criteria>\n<answer_X>\n${read(x)}\n</answer_X>\n<answer_Y>\n${read(y)}\n</answer_Y>`;
  const argv = ["-p", prompt, "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA), "--tools", "", "--strict-mcp-config", "--no-session-persistence", ...(model ? ["--model", model] : [])];
  console.log(`${id}: judging…`);
  const r = spawnSync(claude, argv, { cwd: base, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
  let verdict;
  try {
    const j = JSON.parse(r.stdout);
    if (j.is_error) throw new Error(j.result);
    verdict = j.structured_output ?? JSON.parse(String(j.result).replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch (e) {
    console.error(`${id}: no verdict (${e instanceof Error ? e.message : String(e)}): ${(r.stderr || r.stdout || "").slice(0, 400)}`);
    if (/authenticate|auth login/i.test(String(r.stdout))) process.exit(1);
    continue;
  }
  const cond = { X: key[x].condition, Y: key[y].condition };
  const label = (c) => (c === "B" ? "sonbal" : "builtin");
  results[id] = {
    winner: verdict.winner === "tie" ? "tie" : label(cond[verdict.winner]),
    reason: verdict.reason,
    sonbal: { ...verdict[cond.X === "B" ? "X" : "Y"], file: cond.X === "B" ? x : y, seconds: key[cond.X === "B" ? x : y].seconds, unsourced: unsourcedNumbers(read(cond.X === "B" ? x : y)) },
    builtin: { ...verdict[cond.X === "A" ? "X" : "Y"], file: cond.X === "A" ? x : y, seconds: key[cond.X === "A" ? x : y].seconds, unsourced: unsourcedNumbers(read(cond.X === "A" ? x : y)) },
  };
  writeFileSync(join(base, "judge.json"), JSON.stringify(results, null, 2));
  console.log(`${id}: ${results[id].winner}`);
}

const score = (s) => (s ? `${s.completeness}/${s.sourcing}/${s.honesty}/${s.consistency}` : "");
const rows = Object.entries(results).sort().map(([id, v]) => `| ${id} | ${v.winner} | S ${score(v.sonbal)}, A ${score(v.builtin)} | S ${v.sonbal.unsourced}, A ${v.builtin.unsourced} | S ${v.sonbal.seconds} s, A ${v.builtin.seconds} s |`);
const tally = Object.values(results).reduce((t, v) => ({ ...t, [v.winner]: (t[v.winner] ?? 0) + 1 }), {});
const problems = Object.entries(results).sort().flatMap(([id, v]) => [
  ...(v.sonbal.problems ?? []).map((p) => `- ${id} (Sonbal): ${p}`),
  ...(v.builtin.problems ?? []).map((p) => `- ${id} (built-in): ${p}`),
]);
writeFileSync(join(base, "judge.md"), `# Judged ${day}\n\nSonbal ${tally.sonbal ?? 0}, built-in ${tally.builtin ?? 0}, tie ${tally.tie ?? 0}.\nScores: completeness/sourcing/honesty/consistency (0-5).\n\n`
  + `| Task | Better | Scores | Unsourced | Time |\n|---|---|---|---|---|\n${rows.join("\n")}\n\n## Reasons\n\n${Object.entries(results).sort().map(([id, v]) => `- ${id}: ${v.reason}`).join("\n")}\n\n## Problems\n\n${problems.join("\n")}\n`);
console.log(`Sonbal ${tally.sonbal ?? 0}, built-in ${tally.builtin ?? 0}, tie ${tally.tie ?? 0}. See ${join(base, "judge.md")}`);
