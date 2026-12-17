// Comparison test grading (design 10 section 4): writes bench/runs/<day>/grade.html, which shows each task's two answers
// in random order without saying which tool made them, and counts numbers without a source in each answer. The user
// picks; the page then shows which was which and the line to paste into bench/results.md.
//   node bench/grade.mjs <day>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unsourcedNumbers } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const day = process.argv[2];
if (!day) { console.error("usage: node bench/grade.mjs <day>"); process.exit(2); }
const base = join(here, "runs", day);
if (!existsSync(base)) { console.error(`no runs for ${day}`); process.exit(1); }
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const tasks = [];
for (const id of readdirSync(base).sort()) {
  const keyFile = join(base, id, "key.json");
  if (!existsSync(keyFile)) continue;
  const key = JSON.parse(readFileSync(keyFile, "utf8"));
  const names = Object.keys(key);
  if (names.length < 2) continue;
  const shuffled = names.map((n) => [Math.random(), n]).sort((a, b) => a[0] - b[0]).map(([, n]) => n);
  const answers = shuffled.map((n) => { const text = readFileSync(join(base, id, `${n}.md`), "utf8"); return { name: n, text, unsourced: unsourcedNumbers(text), ...key[n] }; });
  const task = readFileSync(join(here, "tasks", `${id}.md`), "utf8").replace(/\r\n/g, "\n");
  tasks.push({ id, task: task.replace(/^---[\s\S]*?---\n+/, ""), criteria: /^criteria:\s*(.*)$/m.exec(task)?.[1] ?? "", answers });
}
const data = JSON.stringify(tasks.map((t) => ({ id: t.id, answers: t.answers.map((a) => ({ condition: a.condition, seconds: a.seconds, unsourced: a.unsourced })) })));
const html = `<!doctype html><meta charset="utf-8"><title>Sonbal comparison ${day}</title>
<style>body{font:14px system-ui;margin:24px;max-width:1400px}section{border-top:2px solid #888;margin-top:28px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px}
pre{white-space:pre-wrap;background:#f6f6f6;padding:12px;max-height:600px;overflow:auto}.reveal{display:none;font-weight:600}button{margin:4px}</style>
<h1>Comparison ${day}</h1><p>Read each pair and pick the better answer before revealing. The tool behind each answer is hidden.</p>
${tasks.map((t, ti) => `<section><h2>${esc(t.id)}</h2><p><b>Request:</b> ${esc(t.task)}</p><p><b>Criteria:</b> ${esc(t.criteria)}</p><div class="pair">
${t.answers.map((a, ai) => `<div><h3>Answer ${ai + 1} <small>(numbers without a source: ${a.unsourced})</small></h3><pre>${esc(a.text)}</pre></div>`).join("")}</div>
<button onclick="pick(${ti},0)">Answer 1 is better</button><button onclick="pick(${ti},1)">Answer 2 is better</button><button onclick="pick(${ti},-1)">Tie</button>
<p class="reveal" id="r${ti}"></p></section>`).join("")}
<script>const D=${data};function pick(t,w){const a=D[t].answers;const won=w<0?"tie":a[w].condition==="B"?"Sonbal":"built-in";
document.getElementById("r"+t).style.display="block";document.getElementById("r"+t).textContent=a.map((x,i)=>"Answer "+(i+1)+" = "+(x.condition==="B"?"Sonbal":"built-in")+" ("+x.seconds+" s, unsourced "+x.unsourced+")").join("; ")+". Results line: | "+D[t].id+" | "+won+" | "+a.map(x=>(x.condition==="B"?"S":"A")+" "+x.unsourced).join(", ")+" | "+a.map(x=>(x.condition==="B"?"S":"A")+" "+x.seconds+" s").join(", ")+" |";}</script>`;
writeFileSync(join(base, "grade.html"), html);
console.log(`Open ${join(base, "grade.html")}`);
