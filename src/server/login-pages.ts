// Hub mode pages: the owner's sign-in, the setup page (a setup code plus a new password) and the "setup needed" page
// other routes show before an owner password exists. Built like the admin pages (src/admin/pages.ts): strings in
// English and Korean, every value through esc(), and a small page script that posts JSON with fetch (same-origin
// Origin and application/json are required by the server, which is the CSRF protection, design 6.4).
import { BRAND } from "../brand.js";
import { esc, layout, type Lang } from "../admin/pages.js";
import { PASSWORD_MIN_CHARS, SETUP_CODE_TTL_MS } from "./owner.js";

const CODE_COMMAND = `${BRAND.cli} server setup-code`;
const SET_COMMAND = `${BRAND.cli} server set-password`;
const MINUTES = SETUP_CODE_TTL_MS / 60_000;

const T = {
  en: {
    signIn: "Sign in", signInTitle: `Sign in to ${BRAND.product}`, password: "Owner password", signingIn: "Signing in...",
    forgot: `Forgot the password? On the hub, run \`${SET_COMMAND}\`, or run the command below and enter the code on the setup page.`,
    setupTitle: "Set the owner password",
    setupIntro: `This ${BRAND.product} has no owner password yet. The owner password protects its admin page, its keys and the approval of new connections.`,
    replaceIntro: "A setup code replaces the current owner password and signs out every browser.",
    code: "Setup code",
    codeHint: `The first code is in the server log, in the line "Setup code: ...". A code works once, for ${MINUTES} minutes. For a new one, run on the server:`,
    newPassword: "New owner password", confirm: "Repeat the password", min: `At least ${PASSWORD_MIN_CHARS} characters.`,
    mismatch: "The two passwords differ.", setPassword: "Set password", saving: "Saving...",
    setupNeeded: "Setup needed",
    setupNeededText: `The owner of this ${BRAND.product} has not set an owner password yet, so nothing can be signed in or approved here. On the server, run:`,
    setupNeededThen: "Then open the setup page and enter the code with a new owner password.",
    openSetup: "Open the setup page",
    unencrypted: "This connection is not encrypted. The tunnel address (HTTPS) is recommended.",
    notSignedIn: "Not signed in. Sign in on the admin page first.",
    linkUsed: "This link was already used or has expired.",
    wrongPassword: "Wrong password.",
    locked: `Too many failed attempts. Try again in {s} s. If you are the owner, run \`${SET_COMMAND}\` (or \`${CODE_COMMAND}\`) on the hub to get back in now.`,
    setupFirst: "No owner password is set yet; use the setup page.",
    badCode: `The setup code is wrong or was already used. For a new one, run on the server: ${CODE_COMMAND}`,
    expired: `The setup code expired (a code works for ${MINUTES} minutes). For a new one, run on the server: ${CODE_COMMAND}`,
    short: `The password must be at least ${PASSWORD_MIN_CHARS} characters.`,
    long: "The password is too long.",
    failed: "Not done", unreachable: `${BRAND.product} did not answer (it may have stopped).`,
    publicUrlMissing: "Set server.public_url first: until it is set, claude.ai and other remote apps cannot connect or sign in.",
  },
  ko: {
    signIn: "로그인", signInTitle: `${BRAND.product} 로그인`, password: "주인 암호", signingIn: "로그인하는 중...",
    forgot: `암호를 잊었다면 홈서버에서 \`${SET_COMMAND}\`를 실행하거나, 아래 명령을 실행한 뒤 설정 화면에 코드를 넣으세요.`,
    setupTitle: "주인 암호 정하기",
    setupIntro: `이 ${BRAND.product}에는 아직 주인 암호가 없습니다. 주인 암호는 관리 화면, 키, 새 연결 승인을 지킵니다.`,
    replaceIntro: "설정 코드를 쓰면 지금 주인 암호를 바꾸고 모든 브라우저를 로그아웃합니다.",
    code: "설정 코드",
    codeHint: `첫 코드는 서버 로그의 "Setup code: ..." 줄에 있습니다. 코드는 한 번, ${MINUTES}분 동안 쓸 수 있습니다. 새 코드는 서버에서 다음을 실행하세요:`,
    newPassword: "새 주인 암호", confirm: "암호 다시 입력", min: `${PASSWORD_MIN_CHARS}자 이상.`,
    mismatch: "두 암호가 다릅니다.", setPassword: "암호 정하기", saving: "저장하는 중...",
    setupNeeded: "설정이 필요합니다",
    setupNeededText: `이 ${BRAND.product}의 주인이 아직 주인 암호를 정하지 않아 여기서 로그인하거나 승인할 수 없습니다. 서버에서 다음을 실행하세요:`,
    setupNeededThen: "그다음 설정 화면을 열어 코드와 새 주인 암호를 넣으세요.",
    openSetup: "설정 화면 열기",
    unencrypted: "암호화되지 않은 연결입니다. 터널 주소(HTTPS)를 권합니다.",
    notSignedIn: "로그인되어 있지 않습니다. 먼저 관리 화면에서 로그인하세요.",
    linkUsed: "이미 쓴 링크이거나 만료된 링크입니다.",
    wrongPassword: "암호가 틀렸습니다.",
    locked: `실패가 너무 많습니다. {s}초 뒤에 다시 시도하세요. 주인이라면 홈서버에서 \`${SET_COMMAND}\`(또는 \`${CODE_COMMAND}\`)를 실행해 바로 들어올 수 있습니다.`,
    setupFirst: "아직 주인 암호가 없습니다. 설정 화면을 쓰세요.",
    badCode: `설정 코드가 틀렸거나 이미 쓴 코드입니다. 새 코드는 서버에서 다음을 실행하세요: ${CODE_COMMAND}`,
    expired: `설정 코드가 만료됐습니다(${MINUTES}분 동안 유효). 새 코드는 서버에서 다음을 실행하세요: ${CODE_COMMAND}`,
    short: `암호는 ${PASSWORD_MIN_CHARS}자 이상이어야 합니다.`,
    long: "암호가 너무 깁니다.",
    failed: "처리하지 못했습니다", unreachable: `${BRAND.product}이 응답하지 않았습니다(멈췄을 수 있습니다).`,
    publicUrlMissing: "먼저 server.public_url을 설정하세요. 그 전에는 claude.ai 같은 원격 앱이 연결하거나 로그인할 수 없습니다.",
  },
} as const;

export const serverText = (lang: Lang) => T[lang];

/** The banner shown at the top of every hub page served over plain HTTP. */
export function unencryptedBanner(lang: Lang): string {
  return `<p class="warn" role="alert">${esc(T[lang].unencrypted)}</p>`;
}

// Posts the form's [data-field] inputs as JSON to data-action, then goes to the answer's `next`. A [data-confirm] input
// must equal the password field. Errors from the server are shown as they come (they are already localized).
const FORM_SCRIPT = `
const f = document.getElementById("f"), out = document.getElementById("out"), btn = f.querySelector('button[type="submit"]'), D = f.dataset;
f.addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = { next: D.next };
  for (const i of f.querySelectorAll("[data-field]")) body[i.dataset.field] = i.value;
  const confirm = f.querySelector("[data-confirm]");
  if (confirm && confirm.value !== body.password) { out.className = "bad"; out.textContent = D.mismatch; return; }
  btn.disabled = true; out.className = "mut"; out.textContent = D.working;
  try {
    const r = await fetch(D.action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { location.replace(j.next || "/"); return; }
    out.className = "bad"; out.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status));
  } catch (err) { out.className = "bad"; out.textContent = D.failed + ": " + D.unreachable; }
  btn.disabled = false;
});
`;

const formOpen = (lang: Lang, action: string, next: string, working: string): string => {
  const t = T[lang];
  return `<form id="f" data-action="${esc(action)}" data-next="${esc(next)}" data-working="${esc(working)}" data-mismatch="${esc(t.mismatch)}"`
    + ` data-failed="${esc(t.failed)}" data-unreachable="${esc(t.unreachable)}">`
    // A user name for password managers; the hub has one account.
    + `<input type="text" name="username" autocomplete="username" value="owner" hidden>`;
};

export function loginPage(lang: Lang, nonce: string, o: { next: string }): string {
  const t = T[lang];
  const body = `<h1>${esc(t.signInTitle)}</h1>${formOpen(lang, "/login", o.next, t.signingIn)}`
    + `<label for="password">${esc(t.password)}</label>`
    + `<input id="password" data-field="password" type="password" autocomplete="current-password" required autofocus>`
    + `<button type="submit">${esc(t.signIn)}</button><p id="out" role="status"></p></form>`
    + `<p class="mut">${esc(t.forgot)} <code>${esc(CODE_COMMAND)}</code> · <a href="/setup">${esc(t.setupTitle)}</a></p>`;
  return layout(lang, t.signIn, body, nonce, FORM_SCRIPT);
}

/** `replacing`: an owner password exists and a code would replace it. */
export function setupPage(lang: Lang, nonce: string, o: { next: string; replacing: boolean }): string {
  const t = T[lang];
  const body = `<h1>${esc(t.setupTitle)}</h1><p>${esc(o.replacing ? t.replaceIntro : t.setupIntro)}</p>`
    + `${formOpen(lang, "/setup", o.next, t.saving)}`
    + `<label for="code">${esc(t.code)}</label>`
    + `<input id="code" data-field="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" required autofocus>`
    + `<div class="mut">${esc(t.codeHint)} <code>${esc(CODE_COMMAND)}</code></div>`
    + `<label for="password">${esc(t.newPassword)}</label>`
    + `<input id="password" data-field="password" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_CHARS}" required>`
    + `<div class="mut">${esc(t.min)}</div>`
    + `<label for="confirm">${esc(t.confirm)}</label>`
    + `<input id="confirm" data-confirm type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_CHARS}" required>`
    + `<button type="submit">${esc(t.setPassword)}</button><p id="out" role="status"></p></form>`;
  return layout(lang, t.setupTitle, body, nonce, FORM_SCRIPT);
}

/** For routes that need the owner before any owner password exists (e.g. an OAuth authorization request). */
export function setupNeededPage(lang: Lang, nonce: string, o: { setupUrl?: string }): string {
  const t = T[lang];
  const body = `<h1>${esc(t.setupNeeded)}</h1><p>${esc(t.setupNeededText)}</p><p><code>${esc(CODE_COMMAND)}</code></p>`
    + `<p>${esc(t.setupNeededThen)}</p><p><a href="${esc(o.setupUrl ?? "/setup")}">${esc(t.openSetup)}</a></p>`;
  return layout(lang, t.setupNeeded, body, nonce);
}
