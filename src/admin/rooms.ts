// The Rooms page: the owner reads and writes where the AIs work together (design 2026-12-26-rooms). Mostly the owner
// talks through an AI app; this page is where everything can be seen, an AI let in, a room stopped or deleted.
// Posts are written by AIs and hold what they read elsewhere: the script puts them in as text nodes, never as HTML.
import { BRAND } from "../brand.js";
import { esc, layout, nav, withSignOut, type Lang } from "./pages.js";

const T = {
  ko: {
    title: "대화방", newRoom: "방 만들기", ais: "참여할 AI", none: "아직 방이 없습니다", noneHint: "쓰시는 AI에게 \"다른 AI한테 물어봐 줘\"라고 하거나, 여기서 방을 만드세요.",
    letIn: "대화할 AI를 켜세요", letInHint: "켠 AI끼리 대화하고, 파일을 나누고, 일을 맡깁니다.", noAis: "연결된 AI가 없습니다. 연결 화면에서 먼저 연결하세요.", chat: "대화", tasks: "할 일", files: "파일",
    say: "메시지", to: "부를 AI", only: "부른 AI에게만 보이기", asTask: "할 일로 맡기기", send: "보내기", attach: "파일 첨부", older: "이전 글 더 보기", you: "나", gone: "나간 AI", relayed: "내 말을 전함", system: BRAND.product,
    onlySee: "{who}만 볼 수 있음", reply: "답글", replyTo: "{who}에게 답글", cancel: "취소", del: "삭제", back: "방 목록", menu: "방 설정", pause: "멈추기", goOn: "계속하기", paused: "AI끼리 서로 깨우는 것을 멈췄습니다.", rename: "방 이름", save: "저장",
    delRoom: "방 삭제", delRoomAsk: "이 방의 글과 파일을 모두 삭제할까요? 되돌릴 수 없습니다.", delPostAsk: "이 글을 삭제할까요? 되돌릴 수 없습니다.", members: "참여한 AI", close: "닫기", create: "만들기", name: "이름",
    state: { open: "대기", doing: "하는 중", done: "끝", stuck: "막힘", cancelled: "취소됨" }, stage: { answers: "각자 답하는 중", rebuttal: "반론하는 중", conclusion: "결론 쓰는 중" }, by: "맡은 AI: {who}", result: "결과", conclusion: "결론", waitFor: "기다리는 AI: {who}", cancelTask: "할 일 취소", cancelled: "취소했습니다.",
    noTasks: "맡긴 일이 없습니다", noFiles: "나눈 파일이 없습니다", noPosts: "첫 메시지를 보내 보세요", failed: "못 했습니다: ", lastHere: "마지막 접속 {when}", never: "아직 온 적 없음", off: "대화방이 꺼져 있습니다.", turnOn: "켜기", all: "전체 보기", sealed: "모두 답할 때까지 다른 AI에게 가려져 있음", sending: "보내는 중",
    now: "새 글을 바로 봄", every: "약 {time}마다 확인함", min: "{n}분", hour: "{n}시간", setting: "설정 중. 몇 번 확인하면 간격이 나옵니다", need: "직접 열 때만 새 글을 봄", needHint: "{who}에게 이 말을 한 번 보내면 스스로 새 글을 확인합니다.", setUp: "깨우기 설정", wakeTitle: "{who} 깨우기",
    byAi: "AI에게 이렇게 말해 보세요", byAiSay: "Sonbal 대화방에 새 글이 오면 바로 알 수 있게 설정해 줘. 그게 안 되면 가장 짧은 간격으로 스스로 확인하게 해 줘. 방법은 Sonbal의 room 도구를 watch: true로 부르면 나와.", copy: "복사", copied: "복사함",
    byUrl: "앱이 준 호출 주소", byUrlHint: "앱에 \"API로 실행\" 같은 주소가 있으면 붙여 넣으세요. curl 명령을 통째로 넣어도 됩니다.", token: "토큰", tokenHint: "주소와 따로 받은 경우에만", tryIt: "깨워 보기", woke: "깨웠습니다.", notWoke: "깨우지 못했습니다: ", remove: "지우기", using: "{host}(으)로 깨웁니다",
  },
  en: {
    title: "Rooms", newRoom: "New room", ais: "AIs in the rooms", none: "No rooms yet", noneHint: "Tell one of your AIs to ask another one, or make a room here.",
    letIn: "Switch on the AIs that may talk", letInHint: "They then talk to each other, share files and hand over work.", noAis: "No AI is connected yet. Connect one on the Connections page first.", chat: "Chat", tasks: "Tasks", files: "Files",
    say: "Message", to: "AIs to call", only: "Only they see it", asTask: "Give it as a task", send: "Send", attach: "Attach a file", older: "Show older posts", you: "You", gone: "an AI that left", relayed: "passing on your words", system: BRAND.product,
    onlySee: "Only {who} can see this", reply: "Reply", replyTo: "Replying to {who}", cancel: "Cancel", del: "Delete", back: "All rooms", menu: "Room settings", pause: "Pause", goOn: "Go on", paused: "The AIs no longer wake each other.", rename: "Room name", save: "Save",
    delRoom: "Delete room", delRoomAsk: "Delete all posts and files of this room? This cannot be undone.", delPostAsk: "Delete this post? This cannot be undone.", members: "AIs in this room", close: "Close", create: "Create", name: "Name",
    state: { open: "Waiting", doing: "In progress", done: "Done", stuck: "Stuck", cancelled: "Cancelled" }, stage: { answers: "Answering one by one", rebuttal: "Raising objections", conclusion: "Writing the conclusion" }, by: "Taken by {who}", result: "Result", conclusion: "Conclusion", waitFor: "Waiting for {who}", cancelTask: "Cancel task", cancelled: "Cancelled.",
    noTasks: "No tasks yet", noFiles: "No files yet", noPosts: "Send the first message", failed: "It did not work: ", lastHere: "last here {when}", never: "not here yet", off: "The rooms are switched off.", turnOn: "Switch on", all: "Show all", sealed: "Hidden from the other AIs until all have answered", sending: "Sending",
    now: "sees new posts at once", every: "looks about every {time}", min: "{n} min", hour: "{n} h", setting: "being set up; how often it looks shows after a few looks", need: "sees new posts only when you open it", needHint: "Send this once to {who}, in its own app, and it looks for new posts by itself.", setUp: "Set up waking", wakeTitle: "Waking {who}",
    byAi: "Tell the AI", byAiSay: "Set yourself up to notice new posts in the Sonbal rooms at once, or else to look by yourself as often as you can. Sonbal's room tool says how when called with watch: true.", copy: "Copy", copied: "Copied",
    byUrl: "An address the app gave you", byUrlHint: "Some apps give an address that starts a task. Paste it, or its whole curl command.", token: "Token", tokenHint: "Only if it came apart from the address", tryIt: "Try it", woke: "It was woken.", notWoke: "It could not be woken: ", remove: "Remove", using: "Woken through {host}",
  },
} as const;

const CSS = `
main:has(#rooms){max-width:none;padding:0}
#rooms{display:grid;grid-template-columns:16rem minmax(0,1fr);height:100dvh}
#rooms [hidden]{display:none!important}#rooms button{margin:0}#rooms h1{font-size:1.15rem;margin:0}#rooms h2{margin:0;font-size:1rem}
#side{display:flex;flex-direction:column;gap:.9rem;padding:1.25rem .75rem;border-right:1px solid var(--line);overflow-y:auto}
#side header{display:flex;align-items:center;justify-content:space-between;padding:0 .5rem}
#list{display:grid;gap:.1rem}#list button{display:flex;align-items:center;gap:.5rem;width:100%;padding:.5rem .65rem;text-align:left;font-weight:500;color:var(--fg);background:none;white-space:normal}
#list button:hover{background:var(--chip);filter:none}#list button[aria-current]{background:var(--acc-bg);color:var(--acc)}#list button>span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#list .n{min-width:1.35rem;padding:0 .4rem;border-radius:99px;background:var(--acc);color:var(--on);font-size:.78rem;line-height:1.35rem;text-align:center}
#rooms .ico{display:inline-grid;place-items:center;width:2.4rem;height:2.4rem;padding:0;color:var(--mut);background:none;border-radius:8px}#rooms .ico:hover{background:var(--chip);color:var(--fg);filter:none}.ico svg{width:1.25rem;height:1.25rem}
#side>button.sec{margin-top:auto}
#conv{display:flex;flex-direction:column;min-width:0;min-height:0}
#head{display:flex;align-items:center;gap:.75rem;padding:.8rem 1.5rem;border-bottom:1px solid var(--line)}#head>div:first-of-type{flex:1;min-width:0}#head h1{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#head p{margin:0;font-size:.88rem;color:var(--mut);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#tabs{display:flex;gap:.25rem}#tabs button{padding:.35rem .8rem;color:var(--mut);background:none;font-weight:600;font-size:.92rem}#tabs button:hover{background:var(--chip);filter:none}#tabs button[aria-selected=true]{background:var(--chip);color:var(--fg)}
#stop{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.6rem 1.5rem;background:var(--warn-bg);color:var(--warn)}#stop[hidden]{display:none}#stop button{padding:.35rem .9rem}
#flow{flex:1;min-height:0;overflow-y:auto;padding:1rem 1.5rem;scrollbar-width:thin}
.p{display:grid;grid-template-columns:2.1rem minmax(0,1fr);gap:0 .75rem;padding:.55rem .5rem;border-radius:10px;scroll-margin:4rem}.p:hover,.p:focus-within{background:color-mix(in srgb,var(--bg),var(--fg) 4%)}.p.hit{background:var(--acc-bg)}
.p .h{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 .6rem}.p .h b{font-weight:650}.p .h time,.p .h span{color:var(--mut);font-size:.84rem}.p .acts{margin-left:auto;display:flex;gap:.2rem;opacity:0}.p:hover .acts,.p:focus-within .acts{opacity:1}
.p .acts button{padding:.1rem .55rem;font-size:.84rem;font-weight:500;color:var(--mut);background:none}.p .acts button:hover{background:var(--chip);color:var(--fg);filter:none}
.p .q{display:block;max-width:100%;padding:0;font-size:.86rem;font-weight:400;color:var(--mut);background:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}.p .q:hover{color:var(--fg);filter:none}
.p .t{white-space:pre-wrap}.p .t pre{margin:.4rem 0;padding:.7rem .85rem;background:var(--chip);border-radius:8px;overflow-x:auto;white-space:pre;font-size:.87em}.p .t.long{max-height:22rem;overflow:hidden;mask-image:linear-gradient(#000 80%,transparent)}
.p .only{display:flex;align-items:center;gap:.3rem;color:var(--mut);font-size:.86rem}.only svg{width:.95rem;height:.95rem}
.p .at{color:var(--acc);font-weight:600}
.f{display:inline-flex;align-items:baseline;gap:.5rem;margin:.35rem .5rem 0 0;padding:.35rem .75rem;background:var(--chip);border-radius:8px;color:var(--fg)}.f span{color:var(--mut);font-size:.84rem}
.p .out{margin-top:.35rem;padding:.6rem .85rem;background:var(--card);border-radius:8px}
.k{display:flex;flex-wrap:wrap;align-items:center;gap:.3rem .7rem;margin-top:.35rem;font-size:.9rem;color:var(--mut)}.k b{color:var(--fg);font-weight:650}.k b.stuck{color:var(--bad)}.k b.done{color:var(--ok)}.k button{padding:.15rem .6rem;font-size:.86rem}
.sys{padding:.4rem .5rem;color:var(--mut);font-size:.9rem;text-align:center}.day{margin:1rem 0 .4rem;color:var(--mut);font-size:.84rem;font-weight:600;text-align:center}
.empty{display:grid;place-content:center;justify-items:center;gap:.3rem;height:100%;text-align:center;color:var(--mut)}.empty b{color:var(--fg);font-size:1.05rem}
#say{margin:0 1.5rem 1.25rem;padding:.6rem .75rem;background:var(--card);border:1px solid var(--line);border-radius:12px}#say:focus-within{border-color:var(--acc)}#say textarea{display:block;padding:.2rem;min-height:2.4rem;max-height:12rem;resize:none;border:0;background:none;outline:0;field-sizing:content}
#say .row2{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem .9rem;margin-top:.4rem}#say .seg{margin:0}#say .seg label{background:none;padding:.2rem .7rem}#say label.c{display:inline-flex;align-items:center;gap:.4rem;margin:0;font-weight:500;font-size:.9rem}#say label.c input,#rooms dialog input[type=checkbox]{width:auto;accent-color:var(--acc)}
#say .end{margin-left:auto;display:flex;align-items:center;gap:.4rem}#say .on{display:flex;align-items:center;justify-content:space-between;gap:.6rem;padding:.1rem .2rem .3rem;font-size:.88rem;color:var(--mut)}#say .on button{padding:.1rem .55rem;font-size:.84rem}
#err:not(:empty){margin:0 1.5rem .5rem;color:var(--bad)}
#rooms dialog{width:min(30rem,calc(100vw - 2rem));max-height:85dvh;padding:1.25rem 1.4rem;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:14px}#rooms dialog::backdrop{background:#0007}
input[role=switch]{appearance:none;flex:none;width:2.5rem!important;height:1.45rem;padding:0;border:0;border-radius:99px;background:color-mix(in srgb,var(--mut) 45%,var(--card));cursor:pointer;transition:background .15s}input[role=switch]::before{content:"";display:block;width:1.05rem;height:1.05rem;margin:.2rem;border-radius:50%;background:#fff;transition:transform .15s}input[role=switch]:checked{background:var(--acc)}input[role=switch]:checked::before{transform:translateX(1.05rem)}
#rooms dialog form{margin:0;padding:0;border:0;background:none}#rooms dialog header{display:flex;align-items:center;justify-content:space-between;margin-bottom:.6rem}dialog hr{margin:1.2rem 0;border:0;border-top:1px solid var(--line)}.tell{padding:.7rem .85rem;background:var(--chip);border-radius:8px}dialog form .mut{margin:-.6rem 0 1rem;font-size:.88rem}dialog .foot{display:flex;justify-content:space-between;gap:.6rem;margin-top:1.1rem}dialog label.name{display:block;margin:0 0 1rem}
.ai{display:flex;align-items:center;gap:.75rem;width:100%;margin:0;padding:.5rem 0;font-weight:400}label.ai{cursor:pointer}.ai>div:nth-child(2){flex:1;min-width:0}.ai b{display:block;font-weight:650;line-height:1.35}.ai small{color:var(--mut);font-size:.86rem}.ai small.need{color:var(--warn);font-weight:600}.fix{margin-top:.9rem}.fix p{margin:0 0 .6rem}
.first{max-width:30rem;margin:12vh auto;padding:0 1.25rem}.first>button+.ai{margin-top:1.2rem}.first h2{font-size:1.25rem!important;margin-bottom:.2rem!important}
#back{display:none!important}
@media(max-width:820px){#rooms{display:block;height:calc(100dvh - 3.2rem)}#side{height:100%;border:0}#conv{height:100%}#rooms:not(.in) #conv,#rooms.in #side{display:none}#back{display:inline-grid!important}#head{flex-wrap:wrap;gap:.3rem .4rem;padding:.5rem .75rem}#head>div:first-of-type{flex:1 1 9rem}#tabs{order:9;width:100%}#flow{padding:.5rem .5rem}#say{margin:0 .6rem .6rem}#stop{padding:.5rem .9rem}.p .acts{opacity:1}#rooms.empty0 #side{height:auto}}
@media(hover:none){.p .acts{opacity:1}}
`;

const SVG = (d: string): string => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  plus: SVG('<path d="M12 5v14M5 12h14"/>'), back: SVG('<path d="m14 6-6 6 6 6"/>'), clip: SVG('<path d="m20 11-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L14 7"/>'),
  gear: SVG('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'), x: SVG('<path d="m6 6 12 12M18 6 6 18"/>'),
  lock: SVG('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
};

const SCRIPT = `
const T = JSON.parse(document.getElementById("words").textContent), I = JSON.parse(document.getElementById("icons").textContent), $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) if (k === "data") Object.assign(e.dataset, v); else if (k in e) e[k] = v; else e.setAttribute(k, v); e.append(...kids.filter((x) => x != null)); return e; };
const icon = (n) => { const t = document.createElement("template"); t.innerHTML = I[n]; return t.content.firstChild; };
const fill = (s, v) => s.replace(/\\{(\\w+)\\}/g, (_, k) => v[k] ?? "");
let S = { rooms: [], members: [], rev: "" }, at = null, posts = [], more = false, tab = "chat", reply = null, picked = [], busy = false;
const room = () => S.rooms.find((r) => r.id === at), member = (id) => S.members.find((m) => m.id === id);
const nameOf = (w) => w === "owner" ? T.you : w === "sonbal" ? T.system : member(w)?.name ?? T.gone;
const say = (m = "") => { $("err").textContent = m; };
const two = (n) => String(n).padStart(2, "0"), clock = (ms) => { const d = new Date(ms); return two(d.getHours()) + ":" + two(d.getMinutes()); };
const day = (ms) => new Date(ms).toLocaleDateString(document.documentElement.lang, { month: "long", day: "numeric", weekday: "short" }), date = (ms) => new Date(ms).toLocaleDateString(document.documentElement.lang, { month: "long", day: "numeric" });
const size = (n) => n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
const avatar = (w) => { const n = nameOf(w); let h = 0; for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 7; return el("span", { className: "av h" + h, ariaHidden: "true" }, [...n][0].toUpperCase()); };

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 401) { location.reload(); throw new Error("signed out"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "HTTP " + r.status);
  return j;
}
const act = async (body) => { say(); try { const r = await api("/api/rooms", body); await load(); return r; } catch (e) { say(T.failed + e.message); } };

// Text from an AI: only text nodes, with code, bold and web addresses set apart.
function rich(text) {
  const out = el("div", { className: "t" });
  text.split(/^\`\`\`[^\\n]*\\n([\\s\\S]*?)^\`\`\`[ \\t]*\\n?/m).forEach((part, i) => {
    if (i % 2) { out.append(el("pre", {}, part.replace(/\\n$/, ""))); return; }
    let last = 0;
    for (const m of part.matchAll(/\`([^\`\\n]+)\`|\\*\\*([^*\\n]+)\\*\\*|(https?:\\/\\/[^\\s<>"')\\]]+)|^#{1,4} (.+)$/gm)) {
      out.append(part.slice(last, m.index)); last = m.index + m[0].length;
      if (m[1]) out.append(el("code", {}, m[1])); else if (m[2] ?? m[4]) out.append(el("strong", {}, m[2] ?? m[4]));
      else out.append(el("a", { href: m[3], target: "_blank", rel: "noopener noreferrer" }, m[3]));
    }
    out.append(part.slice(last));
  });
  return out;
}
const fileLink = (f) => el("a", { className: "f", href: "/api/rooms/file?id=" + f.id, download: f.name }, f.name, el("span", {}, size(f.size)));
function taskLine(p) {
  const t = p.task, r = t.review, live = t.state === "open" || t.state === "doing" || t.state === "stuck", left = r && t.state === "open" && r.stage !== "conclusion" ? r.asked.filter((w) => !(r.stage === "answers" ? r.answers : r.rebuttals).includes(w)) : [];
  return el("div", { className: "k" }, el("b", { className: t.state }, r && t.state === "open" ? T.stage[r.stage] : T.state[t.state]),
    t.holder && t.state === "doing" ? el("span", {}, fill(T.by, { who: nameOf(t.holder) })) : null, left.length ? el("span", {}, fill(T.waitFor, { who: left.map(nameOf).join(", ") })) : null,
    t.note ? el("button", { type: "button", className: "sec", onclick: () => jump(t.note) }, r && t.state === "done" ? T.conclusion : T.result) : null,
    live ? el("button", { type: "button", className: "sec", onclick: () => act({ do: "cancel", post: p.id, text: T.cancelled }) }, T.cancelTask) : null);
}
function post(p) {
  if (p.by === "sonbal") return el("div", { className: "sys", id: "p-" + p.id }, p.text);
  const parent = p.reply && posts.find((x) => x.id === p.reply), text = rich(p.text), body = el("div", {},
    el("div", { className: "h" }, el("b", {}, nameOf(p.by)), p.relayed ? el("span", {}, T.relayed) : null, el("time", {}, clock(p.at)),
      el("div", { className: "acts" }, el("button", { type: "button", onclick: () => { reply = p; picked = []; composer(); $("text").focus(); } }, T.reply), el("button", { type: "button", onclick: () => ask(T.delPostAsk, T.del, () => act({ do: "delete_post", post: p.id })) }, T.del))),
    parent ? el("button", { type: "button", className: "q", onclick: () => jump(parent.id) }, "↩ " + nameOf(parent.by) + ": " + parent.text.slice(0, 120)) : null,
    p.only ? el("div", { className: "only" }, icon("lock"), fill(T.onlySee, { who: p.only.map(nameOf).join(", ") })) : p.sealed ? el("div", { className: "only" }, icon("lock"), T.sealed) : null);
  if (p.to?.length && !p.only) text.prepend(el("span", { className: "at" }, p.to.map((w) => "@" + nameOf(w)).join(" ")), " ");
  body.append(text);
  if (p.text.length > 1800) { text.classList.add("long"); const b = el("button", { type: "button", className: "sec", onclick: () => { text.classList.remove("long"); b.remove(); } }, T.all); body.append(el("div", { className: "k" }, b)); }
  if (p.files) body.append(el("div", {}, ...p.files.map(fileLink)));
  if (p.task) body.append(taskLine(p));
  // The Tasks tab is where one looks for what came out: the result stands under its task.
  const out = tab === "tasks" && p.task?.state === "done" && posts.find((x) => x.id === p.task.note);
  if (out) { const r = rich(out.text.length > 900 ? out.text.slice(0, 900) + "..." : out.text); r.classList.add("out"); body.append(r); if (out.files) body.append(el("div", {}, ...out.files.map(fileLink))); }
  return el("article", { className: "p", id: "p-" + p.id }, avatar(p.by), body);
}
const empty = (a, b) => el("div", { className: "empty" }, el("b", {}, a), b ? el("span", {}, b) : null);

function draw(stay) {
  const flow = $("flow"), low = flow.scrollHeight - flow.scrollTop - flow.clientHeight < 80, old = flow.scrollHeight - flow.scrollTop, r = room();
  if (!r) return;
  $("name").textContent = r.name; $("who").textContent = r.members.map(nameOf).join(", ");
  $("stop").hidden = !r.paused;
  const open = r.open_tasks;
  for (const b of $("tabs").children) b.setAttribute("aria-selected", b.dataset.tab === tab);
  $("tabs").children[1].textContent = T.tasks + (open ? " " + open : "");
  $("say").hidden = tab !== "chat";
  if (tab === "tasks") { const rank = (p) => ["stuck", "doing", "open", "done", "cancelled"].indexOf(p.task.state), l = posts.filter((p) => p.task).reverse().sort((a, b) => rank(a) - rank(b)); flow.replaceChildren(...(l.length ? l.map(post) : [empty(T.noTasks)])); return; }
  if (tab === "files") { const l = posts.filter((p) => p.files).reverse(); flow.replaceChildren(...(l.length ? l.map((p) => el("article", { className: "p" }, avatar(p.by), el("div", {}, el("div", { className: "h" }, el("b", {}, nameOf(p.by)), el("time", {}, day(p.at))), ...p.files.map(fileLink)))) : [empty(T.noFiles)])); return; }
  const out = []; let d = "";
  if (more) out.push(el("div", { className: "sys" }, el("button", { type: "button", className: "sec", onclick: older }, T.older)));
  for (const p of posts) { if (day(p.at) !== d) out.push(el("div", { className: "day" }, d = day(p.at))); out.push(post(p)); }
  flow.replaceChildren(...(posts.length ? out : [empty(T.noPosts)]));
  flow.scrollTop = stay ? flow.scrollHeight - old : low ? flow.scrollHeight : flow.scrollTop;
}
function jump(id) {
  if (tab !== "chat") { tab = "chat"; draw(); }
  const e = $("p-" + id); if (!e) return;
  e.scrollIntoView({ block: "center" }); e.classList.add("hit"); setTimeout(() => e.classList.remove("hit"), 1600);
}
function side() {
  const on = S.members.filter((m) => m.on);
  $("list").replaceChildren(...S.rooms.map((r) => el("button", { type: "button", onclick: () => go(r.id), ...(r.id === at ? { "aria-current": "true" } : {}) }, el("span", {}, r.name), r.unread ? el("span", { className: "n" }, r.unread) : null)));
  $("rooms").classList.toggle("in", !!room()); $("rooms").classList.toggle("empty0", S.rooms.length === 0);
  $("conv").hidden = !room(); $("first").hidden = !!room() || S.rooms.length > 0;
  $("new").hidden = on.length === 0;
  if (!$("first").hidden) {
    const start = on.length < 2;
    $("first").replaceChildren(...(!S.enabled ? [el("h2", {}, T.off), el("button", { type: "button", onclick: () => act({ do: "enable" }) }, T.turnOn)]
      : [el("h2", {}, start ? T.letIn : T.none), el("p", { className: "mut" }, start ? S.members.length ? T.letInHint : T.noAis : T.noneHint), start ? null : el("button", { type: "button", onclick: newRoom }, T.newRoom), ...(start || needs().length ? S.members.map(aiRow) : []), fixBox()].filter(Boolean)));
  }
}
const seen = (m) => m.seen ? fill(T.lastHere, { when: date(m.seen) + " " + clock(m.seen) }) : T.never;
const needs = () => S.members.filter((m) => m.on && m.hears.how === "no");
const hears = (m) => { const h = m.hears, n = Math.max(1, Math.round((h.ms ?? 0) / 60000));
  return el("small", h.how === "no" ? { className: "need" } : {}, h.how === "at_once" ? T.now : h.how === "every" ? fill(T.every, { time: n < 55 ? fill(T.min, { n }) : fill(T.hour, { n: Math.round(n / 60) }) }) : h.how === "setting" ? T.setting : T.need); };
const copyBtn = () => { const b = el("button", { type: "button", className: "sec", onclick: async () => { await navigator.clipboard.writeText(T.byAiSay); b.textContent = T.copied; setTimeout(() => { b.textContent = T.copy; }, 2000); } }, T.copy); return b; };
// The one thing left to do for an AI that does not look by itself, where it was just switched on.
const fixBox = () => needs().length ? el("div", { className: "fix" }, el("p", {}, fill(T.needHint, { who: needs().map((m) => m.name).join(", ") })), el("p", { className: "tell" }, T.byAiSay), copyBtn()) : null;
const aiRow = (m) => el("div", { className: "ai" }, avatar(m.id), el("div", {}, el("b", {}, m.name), m.on ? hears(m) : null),
  m.on ? el("button", { type: "button", className: "ico", ariaLabel: T.setUp, title: T.setUp, onclick: () => wakeBox(m.id) }, icon("gear")) : null, el("input", { ariaLabel: m.name, type: "checkbox", role: "switch", checked: m.on, onchange: (e) => act({ do: "let_in", member: m.id, on: e.target.checked }) }));
function wakeBox(id) {
  const m = member(id), note = el("p", { role: "status" }), addr = el("textarea", { rows: 3, required: true, placeholder: "https://" }), token = el("input", { type: "password", autocomplete: "off", placeholder: T.tokenHint });
  const run = async (b, then) => { note.textContent = ""; try { const r = await api("/api/rooms", { ...b, member: id }); await load(); then(r); } catch (e) { note.className = "bad"; note.textContent = T.failed + e.message; } };
  const parts = m.wake ? [el("p", {}, fill(T.using, { host: m.wake })), el("div", { className: "row" }, el("button", { type: "button", onclick: () => run({ do: "wake_try" }, (r) => { note.className = r.woken ? "ok" : "bad"; note.textContent = r.woken ? T.woke : T.notWoke + r.why; }) }, T.tryIt), el("button", { type: "button", className: "no", onclick: () => run({ do: "wake_clear" }, () => wakeBox(id)) }, T.remove))]
    : [el("form", { onsubmit: (e) => { e.preventDefault(); run({ do: "wake_set", address: addr.value, token: token.value }, () => wakeBox(id)); } }, el("label", { className: "name" }, T.byUrl, addr), el("p", { className: "mut" }, T.byUrlHint), el("label", { className: "name" }, T.token, token), el("button", {}, T.save))];
  show(fill(T.wakeTitle, { who: m.name }), el("b", {}, T.byAi), el("p", { className: "tell" }, T.byAiSay), copyBtn(), el("p", { className: "mut" }, seen(m)), el("hr"), ...parts, note);
}

function composer() {
  const r = room(); if (!r) return;
  $("on").hidden = !reply; if (reply) $("on").firstElementChild.textContent = fill(T.replyTo, { who: nameOf(reply.by) });
  $("to").replaceChildren(...(reply?.only ? [] : r.members.map((w) => el("label", {}, el("input", { type: "checkbox", checked: picked.includes(w), onchange: (e) => { picked = e.target.checked ? [...picked, w] : picked.filter((x) => x !== w); composer(); } }), nameOf(w)))));
  $("only").parentElement.hidden = !picked.length || !!reply; if (!picked.length) $("only").checked = false;
  $("task").parentElement.hidden = !!reply;
}
async function send() {
  const text = $("text").value.trim(), files = [...$("file").files];
  if (busy || (!text && !files.length)) return;
  busy = true; $("send").disabled = true; say();
  const x = { room: at, text, ...(reply ? { reply: reply.id } : {}), ...(picked.length ? { to: picked } : {}), ...($("only").checked ? { private: true } : {}), ...($("task").checked && !reply ? { task: true } : {}) };
  try {
    if (files.length) {
      const head = JSON.stringify({ x, names: files.map((f) => [f.name, f.size]) }) + "\\n";
      const res = await fetch("/api/rooms/files", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Blob([head, ...files]) }), j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? "HTTP " + res.status);
    } else await api("/api/rooms", { do: "post", ...x });
    $("text").value = ""; $("file").value = ""; $("names").textContent = ""; $("task").checked = $("only").checked = false; reply = null; picked = [];
    composer(); await load(); $("flow").scrollTop = $("flow").scrollHeight;
  } catch (e) { say(T.failed + e.message); }
  busy = false; $("send").disabled = false; if (matchMedia("(hover:hover)").matches) $("text").focus();
}

const box = $("box");
const show = (title, ...body) => { box.replaceChildren(el("header", {}, el("h2", {}, title), el("button", { type: "button", className: "ico", ariaLabel: T.close, onclick: () => box.close() }, icon("x"))), ...body); if (!box.open) box.showModal(); };
const ask = (q, yes, then) => show(q, el("div", { className: "foot" }, el("button", { type: "button", className: "sec", onclick: () => box.close() }, T.cancel), el("button", { type: "button", className: "no", onclick: () => { box.close(); then(); } }, yes)));
const nameField = (v) => el("input", { value: v, maxLength: 80, required: true });
function pickAis(chosen) { return S.members.filter((m) => m.on || chosen.includes(m.id)).map((m) => el("label", { className: "ai" }, avatar(m.id), el("div", {}, el("b", {}, m.name)), el("input", { type: "checkbox", value: m.id, checked: chosen.includes(m.id) }))); }
const chosenIn = (f) => [...f.querySelectorAll("input[type=checkbox]:checked")].map((x) => x.value);
function newRoom() {
  const n = nameField(""), f = el("form", { onsubmit: async (e) => { e.preventDefault(); const r = await act({ do: "make", name: n.value, members: chosenIn(f) }); if (r) { box.close(); go(r.id); } } }, el("label", { className: "name" }, T.name, n), ...pickAis([]), el("div", { className: "foot" }, el("span"), el("button", {}, T.create)));
  show(T.newRoom, f); n.focus();
}
function roomBox() {
  const r = room(), n = nameField(r.name), f = el("form", { onsubmit: async (e) => { e.preventDefault(); if (await act({ do: "change", room: r.id, name: n.value, members: chosenIn(f) })) box.close(); } },
    el("label", { className: "name" }, T.rename, n), el("b", {}, T.members), ...pickAis(r.members),
    el("div", { className: "foot" }, el("div", { className: "row" }, el("button", { type: "button", className: "no", onclick: () => ask(T.delRoomAsk, T.delRoom, async () => { if (await act({ do: "delete_room", room: r.id })) go(null); }) }, T.delRoom), r.paused ? null : el("button", { type: "button", className: "sec", onclick: () => { box.close(); act({ do: "pause", room: r.id }); } }, T.pause)), el("button", {}, T.save)));
  show(T.menu, f);
}
const aisBox = () => { show(T.ais, S.members.length ? el("div", {}, ...S.members.map(aiRow), ...[fixBox()].filter(Boolean)) : el("p", { className: "mut" }, T.noAis)); };

async function older() { const r = await api("/api/rooms/posts?room=" + at + "&before=" + posts[0].id); posts = [...r.posts, ...posts]; more = r.more; draw(true); }
async function load() {
  S = await api("/api/rooms");
  if (at && !room()) at = null;
  if (at) { const r = await api("/api/rooms/posts?room=" + at), first = posts.findIndex((p) => p.id === r.posts[0]?.id); if (first > 0) posts = [...posts.slice(0, first), ...r.posts]; else { posts = r.posts; more = r.more; } room().unread = 0; }
  side(); draw(); composer();
  if (box.open && box.querySelector("h2").textContent === T.ais) aisBox();
}
async function go(id, push = true) {
  at = id; posts = []; more = false; reply = null; picked = []; tab = "chat"; say();
  if (push) history.pushState(null, "", id ? "?r=" + id : location.pathname);
  await load(); $("flow").scrollTop = $("flow").scrollHeight;
}
$("tabs").onclick = (e) => { const t = e.target.dataset.tab; if (t) { tab = t; draw(); if (t === "chat") $("flow").scrollTop = $("flow").scrollHeight; } };
$("back").onclick = () => go(null); $("new").onclick = newRoom; $("ais").onclick = aisBox; $("menu").onclick = roomBox; $("goon").onclick = () => act({ do: "go_on", room: at });
$("noreply").onclick = () => { reply = null; composer(); }; $("send").onclick = send; $("clip").onclick = () => $("file").click();
$("file").onchange = () => { $("names").textContent = [...$("file").files].map((f) => f.name).join(", "); };
$("text").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover:hover)").matches) { e.preventDefault(); send(); } };
addEventListener("popstate", () => go(new URLSearchParams(location.search).get("r"), false));
setInterval(async () => { if (document.hidden || busy) return; try { const r = await api("/api/rooms/rev"); if (r.rev !== S.rev) await load(); } catch { /* the next time */ } }, 2000);
go(new URLSearchParams(location.search).get("r"), false).catch((e) => say(T.failed + e.message));
`;

const inJson = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c");

export function roomsPage(lang: Lang, nonce: string, o: { pending: number; hub: boolean }): string {
  const t = T[lang], b = (id: string, icon: keyof typeof I, label: string): string => `<button type="button" class="ico" id="${id}" aria-label="${esc(label)}" title="${esc(label)}">${I[icon]}</button>`;
  return layout(lang, t.title, `${nav(lang, "/rooms", o.pending, o.hub)}<style>${CSS}</style><div id="rooms">
<div id="side"><header><h1>${esc(t.title)}</h1>${b("new", "plus", t.newRoom)}</header><div id="list"></div><button type="button" class="sec" id="ais">${esc(t.ais)}</button></div>
<div id="conv" hidden><div id="head">${b("back", "back", t.back)}<div><h1 id="name"></h1><p id="who"></p></div><div id="tabs" role="tablist"><button type="button" role="tab" data-tab="chat">${esc(t.chat)}</button><button type="button" role="tab" data-tab="tasks">${esc(t.tasks)}</button><button type="button" role="tab" data-tab="files">${esc(t.files)}</button></div>${b("menu", "gear", t.menu)}</div>
<div id="stop" hidden><span>${esc(t.paused)}</span><button type="button" id="goon">${esc(t.goOn)}</button></div>
<div id="flow"></div>
<div><div id="err" role="alert"></div><div id="say"><div class="on" id="on" hidden><span></span><button type="button" class="sec" id="noreply">${esc(t.cancel)}</button></div><textarea id="text" rows="1" placeholder="${esc(t.say)}" aria-label="${esc(t.say)}"></textarea>
<div class="row2"><div class="seg" id="to" role="group" aria-label="${esc(t.to)}"></div><label class="c"><input type="checkbox" id="only">${esc(t.only)}</label><label class="c"><input type="checkbox" id="task">${esc(t.asTask)}</label><div class="end"><span class="mut" id="names"></span><input type="file" id="file" multiple hidden>${b("clip", "clip", t.attach)}<button type="button" id="send">${esc(t.send)}</button></div></div></div></div></div>
<div id="first" class="first" hidden></div><dialog id="box"></dialog></div>
<script type="application/json" id="words">${inJson(t)}</script><script type="application/json" id="icons">${inJson(I)}</script>`, nonce, withSignOut(SCRIPT, o.hub));
}
