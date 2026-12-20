// The toolbar popup: the link's state, the addresses being read, a button that closes the work window, and the control
// sessions with a Pause or Resume button each (a paused session's tabs are let go and not attached again until resumed).
import { BRAND } from "../../src/brand.js";
import type { PopupMessage, PopupStatus } from "./background.js";
import type { LinkState } from "./connection.js";
import type { PopupSession } from "./control.js";
import { langOf } from "./lang.js";

const LANG = langOf(navigator.language);

const TEXT: Record<LinkState, { state: string; hint: string }> = {
  connected: { state: `Connected to ${BRAND.product}`, hint: "Your AI agent can read pages in this browser." },
  "no daemon": { state: `${BRAND.product} is not running`, hint: `Start ${BRAND.product}; this browser connects again within 30 s.` },
  pending: { state: "Waiting for your approval", hint: `Accept this browser on the admin page or with \`${BRAND.cli} browser status\`.` },
  refused: { state: "Connection refused", hint: "You rejected this browser. Restart the browser to ask again." },
  incompatible: {
    state: `${BRAND.product} sent a message this extension does not understand`,
    hint: `Update ${BRAND.product} and the extension (\`${BRAND.cli} browser extension install\`); this browser tries again every 30 s.`,
  },
  unverified: {
    state: `The program on ${BRAND.product}'s port could not prove it is ${BRAND.product}`,
    hint: `Nothing was sent to it. Start ${BRAND.product} (or run \`${BRAND.cli} browser extension install\` again); this browser tries again every 30 s.`,
  },
};

const TEXT_KO: Record<LinkState, { state: string; hint: string }> = {
  connected: { state: `${BRAND.product}에 연결됨`, hint: "AI 에이전트가 이 브라우저에서 페이지를 읽을 수 있습니다." },
  "no daemon": { state: `${BRAND.product}가 실행 중이 아닙니다`, hint: `${BRAND.product}를 시작하세요. 30초 안에 이 브라우저가 다시 연결합니다.` },
  pending: { state: "승인을 기다리는 중", hint: `관리 화면이나 \`${BRAND.cli} browser status\`에서 이 브라우저를 승인하세요.` },
  refused: { state: "연결이 거부됨", hint: "이 브라우저를 거부했습니다. 다시 요청하려면 브라우저를 다시 시작하세요." },
  incompatible: {
    state: `${BRAND.product}가 이 확장이 모르는 메시지를 보냈습니다`,
    hint: `${BRAND.product}와 확장을 업데이트하세요(\`${BRAND.cli} browser extension install\`). 이 브라우저는 30초마다 다시 시도합니다.`,
  },
  unverified: {
    state: `${BRAND.product} 포트의 프로그램이 ${BRAND.product}임을 증명하지 못했습니다`,
    hint: `아무것도 보내지 않았습니다. ${BRAND.product}를 시작하세요(또는 \`${BRAND.cli} browser extension install\`을 다시 실행). 이 브라우저는 30초마다 다시 시도합니다.`,
  },
};
export const POPUP_TEXT = {
  en: { link: TEXT, idle: "Nothing is being read.", close: "Close work window", sessions: "Control sessions", none: "No AI agent controls a tab of this browser.",
    tabs: (n: number, paused: boolean) => `${n} tab${n === 1 ? "" : "s"}${paused ? ", paused" : ""}`, pause: "Pause", resume: "Resume" },
  ko: { link: TEXT_KO, idle: "읽고 있는 페이지가 없습니다.", close: "작업 창 닫기", sessions: "제어 세션", none: "이 브라우저의 탭을 제어하는 AI 에이전트가 없습니다.",
    tabs: (n: number, paused: boolean) => `탭 ${n}개${paused ? ", 일시정지됨" : ""}`, pause: "일시정지", resume: "다시 시작" },
};
const T = POPUP_TEXT[LANG];

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const ask = <T>(m: PopupMessage): Promise<T> => chrome.runtime.sendMessage(m);

/** One control session: its label, its tab count, and Pause or Resume. */
function sessionItem(s: PopupSession): HTMLLIElement {
  const li = document.createElement("li");
  const label = Object.assign(document.createElement("span"), { className: "label", textContent: s.label });
  const tabs = Object.assign(document.createElement("span"), { className: "tabs", textContent: T.tabs(s.tabs, s.paused) });
  const button = Object.assign(document.createElement("button"), { type: "button", textContent: s.paused ? T.resume : T.pause });
  button.addEventListener("click", () => { void ask({ type: s.paused ? "resume" : "pause", sessionId: s.sessionId }).then(refresh); });
  li.append(label, tabs, button);
  return li;
}

async function refresh(): Promise<void> {
  const s = await ask<PopupStatus>({ type: "status" });
  const text = T.link[s.state];
  $("state").textContent = text.state;
  $("state").dataset.state = s.state;
  $("hint").textContent = text.hint;
  const list = $("reading");
  list.replaceChildren(...s.reading.map((url) => Object.assign(document.createElement("li"), { textContent: url })));
  list.hidden = s.reading.length === 0;
  $("idle").hidden = s.reading.length > 0;
  const sessions = s.sessions ?? [];
  $("sessions").replaceChildren(...sessions.map(sessionItem));
  $("sessions").hidden = sessions.length === 0;
  $("no-sessions").hidden = sessions.length > 0;
}

document.title = BRAND.product;
document.documentElement.lang = LANG;
$("idle").textContent = T.idle;
$("close").textContent = T.close;
document.querySelector("h2")!.textContent = T.sessions;
$("no-sessions").textContent = T.none;
$("title").textContent = BRAND.product;
$("close").addEventListener("click", () => { void ask({ type: "close_work_window" }).then(refresh); });
void refresh();
setInterval(() => { void refresh(); }, 1000);
