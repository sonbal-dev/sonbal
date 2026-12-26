// Hub mode OAuth pages (design 6.3): the consent page the owner sees when an app asks to connect, and the error page
// for an authorization request that cannot be sent back to its app (unknown client or redirect URI, RFC 6749 4.1.2.1).
// Built like the other hub pages: English and Korean strings, every value through esc(), a nonce'd page script that
// posts JSON to the hub's own origin (the server requires that Origin and application/json: the CSRF protection).
import { BRAND } from "../../brand.js";
import { LIMIT_SCRIPT } from "../../admin/pages.js";
import type { TokenLimits } from "./scope.js";

export const CONSENT_TEXT = {
  en: {
    title: "Connect an app",
    asks: "wants to connect to this " + BRAND.product + ".",
    unnamed: "An unnamed app",
    sendsTo: "The answer goes to",
    scope: "Access",
    // Since design decision 20 a remote app that can ask questions in its chat gets the trade question there, so whoever
    // uses that app answers it: the page says so, and warns against approving a request the owner did not start.
    ownOnly: "Approve only a connection you started yourself just now.",
    ownOnlyWhy: `Anyone who adds this ${BRAND.product}'s address to their own app can send you this page.`,
    warning: `Unless you choose less below, this client can use every ${BRAND.product} tool, including keys, writes and trade requests. A trade request is asked in this app's chat`
      + " when the app can ask there, otherwise on the admin page; whoever answers that question approves the trade.",
    kept: "Filled in with what you chose for this app before.",
    later: "You can change it later on the Apps and PCs page.",
    loopback: "Only programs on the computer that started this can receive the answer.",
    clientId: "Client ID",
    approve: "Approve", deny: "Deny", working: "Sending...",
    failed: "Not done", unreachable: `${BRAND.product} did not answer (it may have stopped).`,
    errorTitle: "This connection request cannot be used",
    errorThen: "Nothing was sent back to the app. Start the connection again from the app; if this keeps happening, check the app's address settings.",
  },
  ko: {
    title: "앱 연결",
    asks: `이(가) 이 ${BRAND.product}에 연결하려고 합니다.`,
    unnamed: "이름 없는 앱",
    sendsTo: "답이 가는 곳",
    scope: "범위",
    ownOnly: "방금 직접 시작한 연결만 승인하세요.",
    ownOnlyWhy: `이 ${BRAND.product} 주소를 자기 앱에 추가한 사람은 누구나 이 화면을 보낼 수 있습니다.`,
    warning: `아래에서 줄이지 않으면 이 클라이언트는 ${BRAND.product}의 모든 도구(키 사용, 쓰기, 거래 요청 포함)를 쓸 수 있습니다. 거래 요청은 이 앱이 대화에서 물을 수 있으면`
      + " 이 앱의 대화에서, 아니면 관리 화면에서 묻습니다. 그 질문에 답하는 사람이 거래를 승인합니다.",
    kept: "전에 이 앱에 정한 것을 채워 두었습니다.",
    later: "나중에 연결된 앱과 PC에서 바꿀 수 있습니다.",
    loopback: "이 연결을 시작한 컴퓨터의 프로그램만 답을 받을 수 있습니다.",
    clientId: "클라이언트 ID",
    approve: "승인", deny: "거절", working: "보내는 중...",
    failed: "처리하지 못했습니다", unreachable: `${BRAND.product}이 응답하지 않았습니다(멈췄을 수 있습니다).`,
    errorTitle: "이 연결 요청은 쓸 수 없습니다",
    errorThen: "앱에는 아무것도 보내지 않았습니다. 앱에서 연결을 다시 시작하세요. 계속 이러면 앱의 주소 설정을 확인하세요.",
  },
} as const;

// Posts {request, decision} for the pressed button, then follows the answer's `next` (the app's redirect URI).
export const CONSENT_SCRIPT = `${LIMIT_SCRIPT}
const lim = document.getElementById("lim");
lim.addEventListener("submit", (e) => e.preventDefault());
const f = document.getElementById("f"), out = document.getElementById("out"), D = f.dataset;
for (const b of f.querySelectorAll("button[data-decision]")) {
  b.addEventListener("click", async () => {
    const yes = b.dataset.decision === "approve";
    if (yes && !lim.reportValidity()) return;
    for (const x of f.querySelectorAll("button")) x.disabled = true;
    out.className = "mut"; out.textContent = D.working;
    try {
      const r = await fetch("/oauth/authorize/decision", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ request: D.request, decision: b.dataset.decision, ...(yes ? limits(lim) : {}) }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.next) { location.replace(j.next); return; }
      out.className = "bad"; out.textContent = D.failed + ": " + (j.error_description || j.error || ("HTTP " + r.status));
    } catch (err) { out.className = "bad"; out.textContent = D.failed + ": " + D.unreachable; }
    for (const x of f.querySelectorAll("button")) x.disabled = false;
  });
}
`;

export interface ConsentView {
  /** The id of the request kept on the server; the page holds nothing else of it. */
  request: string;
  client_name?: string;
  client_id: string;
  /** The redirect URI's host (with port), shown large. */
  redirect_host: string;
  scope: string;
  /** The redirect URI is on a loopback address. */
  loopback: boolean;
  /**
   * The owner's trade setting chat_approval; undefined when it cannot be read (a locked vault), which gets wording that is
   * true under either value.
   */
  chat_approval?: "any_session" | "local_only";
  /** What the owner chose for this app before; the page starts with it. */
  limits?: TokenLimits;
  /** Extra HTML at the top (the "not encrypted" banner over plain HTTP). */
  banner?: string;
}
