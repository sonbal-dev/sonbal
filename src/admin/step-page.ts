// The page of a sign-in the user finishes by hand: the tab's picture to tap on, a line to type in, three keys.
import type { UserStep } from "../server/user-steps.js";
import { STEP_PATH } from "../node-link.js";
import { layout, type Lang } from "./pages.js";

export const STEP_TEXT = {
  ko: { title: "직접 로그인하기", lead: (site: string, pc: string) => `${pc}에 열린 ${site} 로그인 화면입니다. 그림에서 칸을 누르고 글자를 넣은 뒤, 아래의 로그인을 눌러 주세요.`,
    asks: { captcha: "보안문자를 넣어야 합니다.", code: "인증번호를 넣어야 합니다.", passkey: "패스키 확인이 필요합니다. 패스키는 그 PC에서만 할 수 있습니다.", unknown: "이 화면에서 할 일이 남아 있습니다." } as Record<string, string>,
    text: "넣을 글자", send: "넣기", submit: "로그인", enter: "Enter", tab: "다음 칸", back: "한 글자 지우기", again: "화면 새로 보기", big: "크게", small: "전체 보기", busy: "보내는 중입니다.", ready: "그림을 누르면 PC의 같은 자리가 눌립니다.",
    done: "로그인됐습니다. 이 창을 닫고 AI에게 계속하라고 하세요.", failed: "PC에 닿지 않았습니다. 잠시 뒤 다시 눌러 주세요.", picture: "PC 화면의 그림",
    problems: { finished: "이 로그인은 끝났습니다. AI에게 결과를 물어보세요.", driven: "이 화면이 AI가 조작하는 창에 열려 있어 입력을 받지 않습니다. 휴대폰이나 다른 브라우저에서 열어 주세요.", no_button: "로그인 버튼을 찾지 못했습니다. 그림에서 버튼을 직접 눌러 주세요." } as Record<string, string>, privacy: "넣은 글자는 AI에게 보내지 않고, 기록에도 남기지 않습니다.",
    gone: "이 링크는 끝났습니다", goneHint: "링크는 10분 동안만 열립니다. AI에게 다시 로그인하라고 하면 새 링크가 나옵니다." },
  en: { title: "Sign in by hand", lead: (site: string, pc: string) => `The sign-in page of ${site}, open on ${pc}. Tap a field in the picture, type, then press Sign in below.`,
    asks: { captcha: "It asks for a security text (CAPTCHA).", code: "It asks for a one-time code.", passkey: "It asks for a passkey, which only works on that PC.", unknown: "Something is left to do on this page." } as Record<string, string>,
    text: "Text to type", send: "Type it", submit: "Sign in", enter: "Enter", tab: "Next field", back: "Delete one letter", again: "Refresh the picture", big: "Larger", small: "Whole page", busy: "Sending.", ready: "A tap on the picture taps the same place on the PC.",
    done: "Signed in. Close this window and tell the AI to go on.", failed: "The PC could not be reached. Try again in a moment.", picture: "Picture of the PC's page",
    problems: { finished: "This sign-in is over. Ask the AI how it went.", driven: "This page is open in a window an AI drives, so it takes no input. Open it on your phone or in another browser.", no_button: "No sign-in button was found. Tap it in the picture." } as Record<string, string>, privacy: "What you type is not sent to the AI and is not recorded.",
    gone: "This link has ended", goneHint: "A link opens for ten minutes. Ask the AI to sign in again for a new one." },
} as const;

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const SCRIPT = `
const box = document.getElementById("step"), can = document.getElementById("pic"), say = document.getElementById("say"), text = document.getElementById("text"), form = document.getElementById("type");
const view = document.getElementById("view"), big = document.getElementById("big");
let busy = false, first = true;
function zoom(on) {
  const x = view.scrollWidth > view.clientWidth ? (view.scrollLeft + view.clientWidth / 2) / view.scrollWidth : 0.5;
  view.classList.toggle("big", on); big.textContent = on ? big.dataset.small : big.dataset.big;
  view.scrollLeft = x * view.scrollWidth - view.clientWidth / 2;
}
big.addEventListener("click", () => zoom(!view.classList.contains("big")));
async function act(action) {
  if (busy) return false;
  busy = true; box.setAttribute("aria-busy", "true"); say.textContent = box.dataset.busy;
  try {
    const r = await fetch(box.dataset.api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    const a = await r.json();
    if (!a.ok) { say.textContent = a.error || box.dataset.failed; return false; }
    const bytes = Uint8Array.from(atob(a.base64), (c) => c.charCodeAt(0));
    const img = await createImageBitmap(new Blob([bytes], { type: a.mime }));
    can.width = img.width; can.height = img.height; can.getContext("2d").drawImage(img, 0, 0);
    if (first) { first = false; if (innerWidth < 700 && img.width > innerWidth * 1.3) zoom(true); }
    say.textContent = a.signed_in ? box.dataset.done : box.dataset.ready;
    box.classList.toggle("done", a.signed_in);
    return true;
  } catch { say.textContent = box.dataset.failed; return false; } finally { busy = false; box.removeAttribute("aria-busy"); }
}
can.addEventListener("click", (e) => { const r = can.getBoundingClientRect(); act({ kind: "tap", x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }); });
form.addEventListener("submit", async (e) => { e.preventDefault(); if (text.value !== "" && await act({ kind: "text", text: text.value })) text.value = ""; });
document.getElementById("submit").addEventListener("click", async () => {
  if (text.value !== "") { if (!await act({ kind: "text", text: text.value })) return; text.value = ""; }
  await act({ kind: "submit" });
});
for (const b of document.querySelectorAll("[data-key]")) b.addEventListener("click", () => act({ kind: "key", key: b.dataset.key }));
document.getElementById("again").addEventListener("click", () => act({ kind: "look" }));
act({ kind: "look" });
`;

const STYLE = `<style>#view{overflow:auto;max-height:75vh;border:1px solid var(--line);border-radius:12px;background:var(--card)}#view.big #pic{width:240%}#pic{display:block;width:100%;height:auto;min-height:9rem;cursor:pointer;touch-action:manipulation}`
  + `#step[aria-busy] #pic{opacity:.55}#say{min-height:1.5em;margin:.7rem 0;font-weight:600}#step.done #say{color:var(--ok)}#type{display:flex;gap:.6rem;align-items:end;margin:.8rem 0}#type div{flex:1;min-width:0}#type label{margin-top:0}`
  + `#type input{width:100%;box-sizing:border-box;font-size:1.1rem}#type button,.keys button,#submit{margin:0}#submit{display:block;width:100%;margin-bottom:.8rem;padding:.85rem;font-size:1.1rem}#type button{color:var(--fg);background:var(--chip);border:1px solid var(--line)}.keys{display:flex;flex-wrap:wrap;gap:.6rem}.keys button{flex:1 1 6rem;color:var(--fg);background:var(--chip);border:1px solid var(--line)}</style>`;

export function stepPage(lang: Lang, s: UserStep, nonce: string): string {
  const t = STEP_TEXT[lang], d = (k: "busy" | "ready" | "done" | "failed"): string => `data-${k}="${esc(t[k])}"`;
  return layout(lang, t.title, `${STYLE}<h1>${esc(t.title)}</h1><p>${esc(t.lead(s.site, s.pc))}</p><p><b>${esc(t.asks[s.asks] ?? t.asks.unknown!)}</b></p>`
    + `<div id="step" data-api="/api${STEP_PATH}${esc(s.id)}" ${d("busy")} ${d("ready")} ${d("done")} ${d("failed")}><div id="view"><canvas id="pic" role="img" aria-label="${esc(t.picture)}"></canvas></div><p id="say" role="status"></p>`
    + `<form id="type"><div><label for="text">${esc(t.text)}</label><input id="text" type="text" maxlength="200" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></div><button>${esc(t.send)}</button></form>`
    + `<button type="button" id="submit">${esc(t.submit)}</button><div class="keys"><button type="button" data-key="Tab">${esc(t.tab)}</button><button type="button" data-key="Backspace">${esc(t.back)}</button><button type="button" data-key="Enter">${esc(t.enter)}</button><button type="button" id="big" data-big="${esc(t.big)}" data-small="${esc(t.small)}">${esc(t.big)}</button><button type="button" id="again">${esc(t.again)}</button></div>`
    + `<p class="hint">${esc(t.privacy)}</p></div>`, nonce, SCRIPT);
}
