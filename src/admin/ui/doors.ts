// The pages outside the menu (design 2026-12-27-new-web): signing in, the first password, approving an app,
// a sign-in finished by hand.
import { CONSENT_SCRIPT, CONSENT_TEXT, type ConsentView } from "../../server/oauth/pages.js";
import { FORM_SCRIPT, formOpen, serverText, SETUP_COMMAND } from "../../server/login-pages.js";
import { PASSWORD_MIN_CHARS } from "../../server/owner.js";
import type { UserStep } from "../../server/user-steps.js";
import { STEP_PATH } from "../../node-link.js";
import { esc, limitFields, type Lang } from "../pages.js";
import { STEP_SCRIPT, STEP_TEXT } from "../step-page.js";
import { LIMIT_CSS } from "./connections.js";
import { bare, face, words } from "./frame.js";

export function loginPage(lang: Lang, nonce: string, o: { next: string }): string {
  const t = serverText(lang), w = words(lang);
  return bare(lang, t.signIn, `<h1>${esc(t.signInTitle)}</h1>${formOpen(lang, "/login", o.next, t.signingIn)}<label class="f">${esc(t.password)}<input id="password" data-field="password" type="password" autocomplete="current-password" required autofocus></label><button class="main" type="submit">${esc(t.signIn)}</button><p id="out" class="st" role="status"></p></form>`
    + `<details><summary>${esc(w("암호를 잊었을 때", "Forgot the password?"))}</summary><div class="in2"><p>${esc(w("홈서버에서 이 명령을 실행하면 코드가 나옵니다.", "Run this on the home server; it prints a code."))}</p><pre>${esc(SETUP_COMMAND)}</pre><p><a href="/setup?next=${encodeURIComponent(o.next)}">${esc(w("코드로 새 암호 정하기", "Set a new password with the code"))}</a></p></div></details>`, nonce, FORM_SCRIPT);
}

export function setupPage(lang: Lang, nonce: string, o: { next: string; replacing: boolean }): string {
  const t = serverText(lang), w = words(lang), pass = `type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_CHARS}" required`;
  return bare(lang, t.setupTitle, `<h1>${esc(t.setupTitle)}</h1><p class="mut">${esc(o.replacing ? t.replaceIntro : w("관리 화면과 키, 새 연결의 승인을 지키는 암호입니다.", "It protects this site, its keys and the approval of new connections."))}</p>${formOpen(lang, "/setup", o.next, t.saving)}`
    + `<label class="f">${esc(t.code)}<input id="code" data-field="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" required autofocus></label><details><summary>${esc(w("코드는 어디에 있나요?", "Where is the code?"))}</summary><div class="in2"><p>${esc(t.codeHint)}</p><pre>${esc(SETUP_COMMAND)}</pre></div></details>`
    + `<label class="f">${esc(t.newPassword)}<input id="password" data-field="password" ${pass}><span class="hint">${esc(t.min)}</span></label><label class="f">${esc(t.confirm)}<input id="confirm" data-confirm ${pass}></label><button class="main" type="submit">${esc(t.setPassword)}</button><p id="out" class="st" role="status"></p></form>`, nonce, FORM_SCRIPT);
}

export function setupNeededPage(lang: Lang, nonce: string, o: { setupUrl?: string }): string {
  const t = serverText(lang);
  return bare(lang, t.setupNeeded, `<h1>${esc(t.setupNeeded)}</h1><p>${esc(t.setupNeededText)}</p><pre>${esc(SETUP_COMMAND)}</pre><p>${esc(t.setupNeededThen)}</p><p><a class="btn main" href="${esc(o.setupUrl ?? "/setup")}">${esc(t.openSetup)}</a></p>`, nonce);
}

export function consentPage(lang: Lang, nonce: string, v: ConsentView): string {
  const t = CONSENT_TEXT[lang], w = words(lang), name = v.client_name ?? t.unnamed;
  const all = w("전부로 두면 이 앱이 키 사용, 쓰기, 거래 요청까지 모두 할 수 있습니다.", "With everything allowed, this app can use keys, write and request trades.") + " " + (v.chat_approval === "any_session"
    ? w("거래 요청은 앱이 대화에서 물을 수 있으면 그 대화에서, 아니면 확인 화면에서 묻습니다. 답하는 사람이 거래를 승인합니다.", "A trade request is asked in the app's chat when it can ask there, otherwise under To do. Whoever answers approves the trade.")
    : v.chat_approval === "local_only" ? w("거래 요청은 확인 화면에서만 승인할 수 있습니다.", "A trade request can be approved under To do only.")
      : w("거래 요청은 확인 화면에서 승인하고, 거래 승인 설정이 허용하면 앱의 대화에서도 승인할 수 있습니다. 답하는 사람이 거래를 승인합니다.", "A trade request is approved under To do, and in the app's chat too when the trade setting allows it. Whoever answers approves the trade."));
  const body = `${v.banner ?? ""}<div class="ask">${face(name)}<h1>${esc(w(`${name} 연결을 승인할까요?`, `Let ${name} connect?`))}</h1></div>`
    + `<p class="warn" role="alert"><b>${esc(t.ownOnly)}</b> ${esc(t.ownOnlyWhy)}</p><dl><dt>${esc(t.sendsTo)}</dt><dd><strong>${esc(v.redirect_host)}</strong>${v.loopback ? `<span class="hint">${esc(t.loopback)}</span>` : ""}</dd></dl>`
    + `<form id="lim">${v.limits === undefined ? "" : `<p class="ok">${esc(t.kept)}</p>`}${limitFields(lang, "app", v.limits)}</form><p class="mut">${esc(all)} ${esc(w("나중에 설정의 연결된 앱과 PC에서 바꿀 수 있습니다.", "You can change this later in Settings, under connected apps."))}</p>`
    + `<div id="f" class="pair" data-request="${esc(v.request)}" data-working="${esc(t.working)}" data-failed="${esc(t.failed)}" data-unreachable="${esc(t.unreachable)}"><button type="button" data-decision="deny">${esc(t.deny)}</button><button type="button" class="main" data-decision="approve">${esc(t.approve)}</button></div><p id="out" class="st" role="status"></p>`
    + `<details><summary>${esc(w("요청 정보", "About the request"))}</summary><div class="in2"><p class="hint">${esc(t.clientId)}: <code>${esc(v.client_id)}</code></p><p class="hint">${esc(t.scope)}: <code>${esc(v.scope)}</code></p></div></details>`;
  return bare(lang, t.title, body, nonce, CONSENT_SCRIPT, `${LIMIT_CSS}body.bare main{max-width:32rem}.bare .logo{width:3rem!important;height:3rem!important;border-radius:15px!important}.ask{display:flex;align-items:center;gap:.9rem}.ask .face{width:3rem;height:3rem;font-size:1.25rem}dl dt{color:var(--dim)}dl strong{font-size:1.35rem;letter-spacing:-.01em}.pair{display:grid;grid-template-columns:1fr 1.6fr;gap:.7rem}.pair button{min-height:3rem}`);
}

export function authorizeErrorPage(lang: Lang, nonce: string, detail: string, banner = ""): string {
  const t = CONSENT_TEXT[lang];
  return bare(lang, t.errorTitle, `${banner}<h1>${esc(t.errorTitle)}</h1><p>${esc(detail)}</p><p class="mut">${esc(t.errorThen)}</p>`, nonce);
}

export function stepPage(lang: Lang, s: UserStep, nonce: string): string {
  const t = STEP_TEXT[lang], d = (k: "busy" | "ready" | "done" | "failed"): string => `data-${k}="${esc(t[k])}"`;
  const body = `<header><h1>${esc(t.title)}</h1><p class="mut" style="margin-top:.5rem">${esc(t.lead(s.site, s.pc))}</p></header><p><b>${esc(t.asks[s.asks] ?? t.asks.unknown!)}</b></p>`
    + `<div id="step" data-api="/api${STEP_PATH}${esc(s.id)}" ${d("busy")} ${d("ready")} ${d("done")} ${d("failed")}><div id="view"><canvas id="pic" role="img" aria-label="${esc(t.picture)}"></canvas></div><p id="say" role="status"></p>`
    + `<form id="type"><span class="in"><input id="text" type="text" maxlength="200" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="${esc(t.text)}" placeholder="${esc(t.text)}"><button>${esc(t.send)}</button></span></form>`
    + `<button type="button" class="main" id="submit">${esc(t.submit)}</button><div class="keys"><button type="button" data-key="Tab">${esc(t.tab)}</button><button type="button" data-key="Backspace">${esc(t.back)}</button><button type="button" data-key="Enter">${esc(t.enter)}</button><button type="button" id="big" data-big="${esc(t.big)}" data-small="${esc(t.small)}">${esc(t.big)}</button><button type="button" id="again">${esc(t.again)}</button></div><p class="hint">${esc(t.privacy)}</p></div>`;
  return bare(lang, t.title, body, nonce, STEP_SCRIPT, `body.bare main{max-width:44rem;padding-top:1.5rem}.bare .logo{display:none}#step{display:grid;gap:.9rem}#view{overflow:auto;max-height:70dvh;background:var(--fill);border-radius:14px}#view.big #pic{width:240%}#pic{display:block;width:100%;height:auto;min-height:9rem;cursor:pointer;touch-action:manipulation}#step[aria-busy] #pic{opacity:.55}#say{min-height:1.5em;font-weight:600}#step.done #say{color:var(--ok)}.keys{display:flex;flex-wrap:wrap;gap:.5rem}.keys button{flex:1 1 6.5rem}`);
}
