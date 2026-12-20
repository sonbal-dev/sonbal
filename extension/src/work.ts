// The work window's first tab (work.html). During a warning pass its title carries the pass's nonce (W6 Task 20): the
// daemon proves a browser window is the work window by this tab, and no page in another tab can show that title.
import { BRAND } from "../../src/brand.js";
import { isWorkNonce, WORK_NONCE_PARAM, workWindowTitle } from "../../src/web/extension/wire.js";
import { langOf } from "./lang.js";

export const WORK_TEXT = {
  en: { title: `${BRAND.product} work window`, lines: ["Your AI agent reads pages here, in tabs that open and close by themselves.",
    "This window closes 2 minutes after the last read. You can close it at any time; the next read opens a new one."] },
  ko: { title: `${BRAND.product} 작업 창`, lines: ["AI 에이전트가 이 창에서 페이지를 읽습니다. 탭은 저절로 열리고 닫힙니다.",
    "마지막으로 읽은 뒤 2분이 지나면 이 창은 닫힙니다. 언제든 닫아도 되며, 다음에 읽을 때 새 창이 열립니다."] },
};

const nonce = new URLSearchParams(location.search).get(WORK_NONCE_PARAM);
const lang = langOf(navigator.language);
const text = WORK_TEXT[lang];
document.documentElement.lang = lang;
document.querySelector("h1")!.textContent = text.title;
document.querySelectorAll("p").forEach((p, i) => { p.textContent = text.lines[i] ?? ""; });
document.title = isWorkNonce(nonce) ? workWindowTitle(nonce) : text.title;
