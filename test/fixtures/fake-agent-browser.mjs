// A stand-in for the agent-browser binary (B2 Task 15 tests). It records its argv, working folder and pid in the file
// named by FAKE_AB_LOG (one JSON line per run) and answers from the script file named by FAKE_AB_SCRIPT:
//   { "<verb>": [step, ...], "*": [step, ...] }
// The verb is the first word after `--idle-timeout <time>` (or after `--session <id>` when there is no such flag). Each
// run takes the next step of its verb's list (the last step repeats), else the next of "*", else a plain success.
// A step: { stdout?: string | object, stderr?: string, code?: number, delayMs?: number, hang?: true, signal?: string }.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const at = argv.indexOf("--idle-timeout");
const verb = at >= 0 ? argv[at + 2] : argv[argv.indexOf("--session") + 2];
const pid = process.pid;
appendFileSync(process.env.FAKE_AB_LOG, JSON.stringify({ argv, cwd: process.cwd(), pid, verb }) + "\n");

const scriptFile = process.env.FAKE_AB_SCRIPT;
const script = scriptFile && existsSync(scriptFile) ? JSON.parse(readFileSync(scriptFile, "utf8")) : {};
const used = `${scriptFile}.used`;
const counts = existsSync(used) ? JSON.parse(readFileSync(used, "utf8")) : {};
let key = Array.isArray(script[verb]) ? verb : Array.isArray(script["*"]) ? "*" : undefined;
let step = { stdout: { success: true, data: {}, error: null } };
if (key !== undefined) {
  const list = script[key];
  const n = counts[key] ?? 0;
  counts[key] = n + 1;
  writeFileSync(used, JSON.stringify(counts));
  step = list[Math.min(n, list.length - 1)];
}
if (step.stderr) process.stderr.write(step.stderr);
if (step.hang) setInterval(() => {}, 1000);
else {
  const finish = () => {
    if (step.signal) process.kill(process.pid, step.signal);
    const out = typeof step.stdout === "string" ? step.stdout : step.stdout === undefined ? "" : JSON.stringify(step.stdout);
    process.stdout.write(out + (out ? "\n" : ""), () => process.exit(step.code ?? 0));
  };
  if (step.delayMs) setTimeout(finish, step.delayMs); else finish();
}
