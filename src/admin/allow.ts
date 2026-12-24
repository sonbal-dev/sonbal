// The admin page's Allowed tab (design 2026-12-23-allow-settings): what Sonbal lets an AI do on this computer, each choice
// in the user's words, in one place. A choice is written to config.yaml at once and holds at once. The page is the owner's:
// the config tool still refuses the user-only settings. Kept out on purpose: the Sonbal home and its key files (never
// opened, whatever is chosen) and trades (their own page).
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { BRAND } from "../brand.js";
import { DEFAULT_CONFIG, editConfigText } from "../core/config.js";
import { writeDurable } from "../core/durable.js";
import type { Core } from "../core/index.js";
import { hasScreen } from "../core/screen.js";
import { esc, layout, nav, type Lang } from "./pages.js";

export class AllowError extends Error { constructor(readonly status: number, message: string) { super(message); } }

type Two = readonly [ko: string, en: string];
type Value = string | number | boolean;
interface Item {
  key: string; title: Two; hint: Two;
  /** The choices, the most open first ("Allow all" takes that one). */
  choices?: ReadonlyArray<readonly [Value, Two]>;
  /** A list, one entry a line; `number`: a whole number. */
  kind?: "list" | "number";
}
interface Group { title: Two; /** Holds for the browser and files of the PC the daemon runs on: not on the page of a hub without a screen. */ pc?: true; items: Item[] }

const YES: Two = ["허용", "Allow"], NO: Two = ["막기", "Block"];
const allow = (open: Value, shut: Value): Item["choices"] => [[open, YES], [shut, NO]];

export const GROUPS: readonly Group[] = [
  { title: ["파일", "Files"], pc: true, items: [
    { key: "browser.file_urls", title: ["이 PC의 파일을 브라우저로 열기", "Open this PC's files in the browser"], hint: ["AI가 만든 HTML 같은 파일을 열어 화면을 확인합니다. 막으면 네트워크 폴더도 막힙니다.", "To look at a page the AI made, say. Blocking it blocks network folders too."], choices: allow("allow", "deny") },
    { key: "browser.network_files", title: ["네트워크 폴더(NAS)의 파일", "Files in network folders (NAS)"], hint: ["열기와 올리기 모두에 적용됩니다. Windows는 네트워크 폴더를 열 때 로그인 정보를 그 서버로 보내므로, 인터넷 서버까지 허용하면 그 정보가 밖으로 나갈 수 있습니다.", "For opening and uploading. Windows sends your sign-in to the server whose folder it opens, so allowing internet servers can let it out."],
      choices: [["any", ["모든 서버", "Any server"]], ["private", ["집 안 네트워크만", "Home network only"]], ["off", NO]] },
    { key: "browser.upload_dirs", title: ["웹사이트에 올릴 수 있는 폴더", "Folders files may be uploaded from"], hint: ["한 줄에 하나. 비워 두면 모든 폴더에서 올릴 수 있습니다.", "One a line. Empty: any folder."], kind: "list" },
    { key: "files.save", title: ["결과 파일을 저장할 수 있는 곳", "Where answers may be saved"], hint: ["", ""], choices: [["anywhere", ["모든 폴더", "Any folder"]], ["listed", ["작업 폴더와 아래 폴더만", "The workspace and the folders below"]]] },
    { key: "files.dirs", title: ["저장을 허용할 폴더", "Folders to save in"], hint: ["한 줄에 하나. 위에서 \"아래 폴더만\"을 골랐을 때 쓰입니다.", "One a line. Used with \"the folders below\"."], kind: "list" },
  ] },
  { title: ["브라우저", "Browser"], pc: true, items: [
    { key: "hub.browser_control", title: ["휴대폰·다른 앱에서 이 PC의 브라우저 조작", "Drive this PC's browser from the hub's apps"], hint: ["허브에 연결된 앱이 이 PC의 Chrome을 쓰게 합니다.", "Lets apps connected to the hub use this PC's browser."], choices: allow(true, false) },
    { key: "web.browser.use", title: ["웹페이지를 읽을 브라우저", "The browser pages are read in"], hint: ["", ""], choices: [["auto", ["내 브라우저 먼저, 없으면 전용 창", "Mine first, else the dedicated window"]], ["extension", ["내 브라우저만", "Mine only"]], ["dedicated", ["전용 창만(내 로그인 안 씀)", "The dedicated window only (none of my sign-ins)"]]] },
    { key: "web.browser.exclude", title: ["내 브라우저로 읽지 않을 사이트", "Sites not read in my browser"], hint: ["한 줄에 하나(예: mybank.com).", "One a line (such as mybank.com)."], kind: "list" },
    { key: "web.browser.launch", title: ["꺼져 있는 브라우저 켜기", "Start the browser when it is closed"], hint: ["", ""], choices: allow(true, false) },
    { key: "browser.block_admin", title: [`${BRAND.product} 설정 페이지 조작`, `Drive ${BRAND.product}'s settings pages`], hint: ["허용하면 AI가 주문 승인을 포함한 이 설정 페이지들을 브라우저로 조작할 수 있습니다.", "Allowed, the AI can work these pages in the browser, trade approvals included."], choices: allow(false, true) },
    { key: "browser.site_auto_login", title: ["로그인이 풀리면 저장된 로그인으로 다시 로그인", "Sign in again with the saved sign-in"], hint: ["", ""], choices: allow(true, false) },
    { key: "browser.secrets.check_origin", title: ["저장된 비밀번호를 넣을 수 있는 주소", "Where a saved password may be typed"], hint: ["", ""], choices: [[false, ["제한 없음", "Anywhere"]], [true, ["그 로그인에 적어 둔 주소만", "The addresses listed for it"]]] },
    { key: "browser.run.permissions", title: ["AI가 짠 브라우저 코드의 권한", "What the AI's browser code may do"], hint: ["", ""], choices: [["full", ["제한 없음", "Anything"]], ["sandbox", ["작업 폴더만 읽고 쓰기, 프로그램 실행 금지", "The workspace only, no programs"]]] },
    { key: "browser.popups", title: ["새 창", "Pop-ups"], hint: ["", ""], choices: [["all", ["모두 허용", "Allow all"]], ["work_sites", ["작업 중인 사이트만", "Sites being worked on"]], ["chrome_default", ["Chrome 설정대로", "As Chrome is set"]]] },
    { key: "browser.interstitial", title: ["Chrome이 위험하다고 경고한 페이지", "Pages Chrome warns about"], hint: ["\"빠져나오기\"는 탭을 빈 화면으로 보냅니다. 어느 쪽이든 경고를 대신 통과하지는 않습니다.", "Leaving sends the tab to a blank page. The warning is passed for you in neither case."], choices: [["report", ["그대로 두고 알리기", "Stay and say so"]], ["blank", ["빠져나오기", "Leave"]]] },
    { key: "browser.cert_pass", title: ["인증서 확인이 확실하지 않은 사이트", "Sites whose certificate check is unsure"], hint: ["", ""], choices: [["normal", ["열고 알리기", "Open and say so"]], ["strict", NO]] },
  ] },
  { title: ["네트워크", "Network"], items: [
    { key: "network.private_addresses", title: ["집 안 네트워크 주소 읽기", "Read addresses on the home network"], hint: ["공유기, NAS, 이 PC에서 켠 시험 서버 같은 곳입니다.", "A router, a NAS, a test server on this PC."], choices: allow("allow", "deny") },
    { key: "admin.block_requests", title: [`연결과 웹 읽기로 ${BRAND.product} 설정 페이지 열기`, `Reach ${BRAND.product}'s settings pages by a connector or read_url`], hint: ["", ""], choices: allow(false, true) },
    { key: "web.block_rest_minutes", title: ["우리를 막은 사이트를 쉬는 시간(분)", "Minutes a site that blocked us rests"], hint: ["0이면 쉬지 않고 계속 요청합니다. 막힌 시간이 더 길어질 수 있습니다.", "0: no rest; the block may last longer for it."], kind: "number" },
  ] },
  { title: ["키와 쓰기", "Keys and writes"], items: [
    { key: "policy.writes", title: ["보내기·만들기·지우기(쓰기)", "Send, create, delete (writes)"], hint: ["막으면 조회만 됩니다. 주문과 이체의 승인은 거래 설정에서 정합니다.", "Blocked, only reads work. Trades are set on their own page."], choices: allow("allow", "deny") },
    { key: "policy.secret_set_tool", title: ["대화에 붙여 넣은 키를 AI가 저장", "The AI stores a key pasted in the chat"], hint: ["", ""], choices: allow("on", "off") },
    { key: "policy.secret_scope", title: ["직접 추가한 연결이 기존 키 쓰기", "Added connectors use the keys there are"], hint: ["", ""], choices: [["open", YES], ["confirm", ["내가 확인한 뒤", "After I confirm"]]] },
    { key: "policy.extensions", title: ["AI가 추가한 연결 쓰기", "Connectors the AI adds"], hint: ["", ""], choices: [["allow", ["바로", "At once"]], ["confirm", ["내가 확인한 뒤", "After I confirm"]]] },
    { key: "policy.plugin_sandbox", title: ["플러그인의 권한", "What plugins may do"], hint: ["", ""], choices: [["off", ["제한 없음", "Anything"]], ["on", ["제한된 환경에서만", "In a sandbox only"]]] },
  ] },
];

const at = (o: unknown, key: string): unknown => key.split(".").reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined), o);
const shown = (pc: boolean): Group[] => GROUPS.filter((g) => pc || g.pc !== true);
/** Whether the page is about a PC: every machine with a screen, a hub or not. */
const onPc = (hub: boolean): boolean => !hub || hasScreen();

export interface AllowView { hub: boolean; /** The PC parts (files, browser) are shown. */ pc: boolean; values: Record<string, unknown>; locked: string[] }

export function allowView(core: Core, hub: boolean): AllowView {
  const c = core.config.get();
  return { hub, pc: onPc(hub), values: Object.fromEntries(shown(onPc(hub)).flatMap((g) => g.items.map((i) => [i.key, at(c, i.key)]))), locked: Object.keys(core.locks.get()) };
}

/** POST /api/allow {set: {key: value}} or {all: true} (every choice at its most open; lists and numbers stay): all of it, or nothing. */
export function saveAllow(core: Core, hub: boolean, body: unknown): string {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const items = new Map(shown(onPc(hub)).flatMap((g) => g.items.map((i) => [i.key, i] as const)));
  const locked = new Set(Object.keys(core.locks.get()));
  const set: Array<[string, unknown]> = b.all === true
    ? [...items.values()].filter((i) => i.choices !== undefined && !locked.has(i.key)).map((i) => [i.key, i.choices![0]![0]])
    : typeof b.set === "object" && b.set !== null && !Array.isArray(b.set) ? Object.entries(b.set) : [];
  if (set.length === 0) throw new AllowError(400, 'Send {"set": {"<setting>": <value>}} or {"all": true}.');
  let text = "";
  try { text = readFileSync(core.paths.config, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new AllowError(500, `Cannot read config.yaml: ${(e as Error).message}`); }
  for (const [key, value] of set) {
    const item = items.get(key);
    if (item === undefined) throw new AllowError(400, `${key} is not a setting of this page. Nothing was changed.`);
    if (locked.has(key) || (key === "files.dirs" && locked.has("files.save"))) throw new AllowError(409, `${key} is locked: unlock it on the Locks page first. Nothing was changed.`);
    if (item.choices !== undefined && !item.choices.some(([v]) => v === value)) throw new AllowError(400, `${key}: ${JSON.stringify(value)} is not one of its choices. Nothing was changed.`);
    const r = editConfigText(text, key.split("."), value);
    if ("errors" in r) throw new AllowError(400, `${r.errors.map((e) => e.message).join("; ")}. Nothing was changed.`);
    text = r.text;
  }
  mkdirSync(dirname(core.paths.config), { recursive: true });
  writeDurable(core.paths.config, text);
  core.config.reload();
  return `changed what is allowed: ${set.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ")}`;
}

const T = {
  ko: {
    title: "허용", intro: "AI가 이 컴퓨터에서 할 수 있는 일을 고릅니다. 고르면 바로 저장되고 적용됩니다.", all: "모두 허용", standard: "기본값", locked: "잠금 페이지에서 잠근 설정입니다", unlock: "잠금 열기",
    allAsk: "이 페이지의 모든 항목을 가장 넓게 허용할까요?\n\n인터넷에 있는 서버의 네트워크 폴더까지 열 수 있게 되어, Windows 로그인 정보가 밖으로 나갈 수 있습니다. 직접 적은 폴더·사이트 목록과 잠근 설정은 그대로 둡니다.",
    allHubAsk: "이 페이지의 모든 항목을 가장 넓게 허용할까요? 잠근 설정은 그대로 둡니다.",
    saved: "저장했습니다.", failed: "저장하지 못했습니다: ", unreachable: `${BRAND.product}에 연결할 수 없습니다.`, minutes: "분",
    hub: "여기는 허브의 설정입니다. PC의 파일과 브라우저를 어디까지 허용할지는 그 PC의 설정 페이지에서 고릅니다(PC에서 ", hubEnd: " 실행).",
    fixed: `${BRAND.product}의 열쇠 폴더와 마스터 키 파일은 무엇을 골라도 열리지 않습니다. 주문과 이체 승인은 거래 설정에서 정합니다.`,
    keysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 설정을 바꿀 수 없습니다. \`${BRAND.cli} open allow\`를 실행해 여세요.`,
  },
  en: {
    title: "Allowed", intro: "What the AI may do on this computer. A choice is saved and holds at once.", all: "Allow all", standard: "Default", locked: "Locked on the Locks page", unlock: "Open Locks",
    allAsk: "Allow everything on this page as far as it goes?\n\nNetwork folders of internet servers can then be opened too, which can let your Windows sign-in out. The folders and sites you listed and locked settings stay as they are.",
    allHubAsk: "Allow everything on this page as far as it goes? Locked settings stay as they are.",
    saved: "Saved.", failed: "Not saved: ", unreachable: `${BRAND.product} cannot be reached.`, minutes: "min",
    hub: "These are the hub's settings. What is allowed with a PC's files and browser is chosen on that PC's own page (run ", hubEnd: " there).",
    fixed: `${BRAND.product}'s key folder and master key file are never opened, whatever is chosen. Trade approvals are set under Trade settings.`,
    keysOnly: `This page was opened by a link given to an assistant and cannot change settings. Run \`${BRAND.cli} open allow\` to open it.`,
  },
} as const;

const SCRIPT = `
(() => {
  const D = document.getElementById("al").dataset, bar = document.getElementById("al-st");
  const say = (ok, t) => { bar.className = "st fresh card " + (ok ? "ok" : "bad"); bar.textContent = t; bar.hidden = false; clearTimeout(say.t); if (ok) say.t = setTimeout(() => { bar.hidden = true; }, 2500); };
  const post = async (body) => {
    try {
      const r = await fetch("/api/allow", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { say(false, D.failed + (j.error || r.status)); return false; }
      say(true, D.saved); return true;
    } catch { say(false, D.unreachable); return false; }
  };
  const read = (e) => e.type === "radio" ? JSON.parse(e.value) : e.type === "number" ? Number(e.value) : e.value.split("\\n").map((x) => x.trim()).filter(Boolean);
  const kept = new Map();
  const key = (e) => e.closest("[data-key]").dataset.key;
  const keep = (e) => { if (e.type !== "radio") kept.set(key(e), e.value); else if (e.checked) kept.set(key(e), e); };
  const fields = document.querySelectorAll("#al [data-key] input, #al [data-key] textarea");
  fields.forEach(keep);
  fields.forEach((e) => e.addEventListener("change", async () => {
    const k = key(e);
    if (e.type === "number" && !e.checkValidity()) { e.reportValidity(); return; }
    if (await post({ set: { [k]: read(e) } })) keep(e);
    else { const old = kept.get(k); if (e.type === "radio") { if (old) old.checked = true; } else if (e.type === "number") e.value = old; }
  }));
  document.querySelector("#al [name=all]").addEventListener("click", async () => { if (confirm(D.ask) && await post({ all: true })) location.reload(); });
})();`;

export function allowPage(lang: Lang, v: AllowView, nonce: string, o: { pending?: number; full?: boolean } = {}): string {
  const t = T[lang], n = lang === "ko" ? 0 : 1;
  const row = (i: Item): string => {
    const value = v.values[i.key], locked = v.locked.includes(i.key) || (i.key === "files.dirs" && v.locked.includes("files.save"));
    const off = o.full === false || locked ? " disabled" : "";
    const id = `al-${i.key.replace(/\W/g, "-")}`, std = at(DEFAULT_CONFIG, i.key);
    const label = `<div><b id="${id}">${esc(i.title[n])}</b>${i.hint[n] ? `<span class="hint">${esc(i.hint[n])}</span>` : ""}`
      + `${locked ? `<span class="hint">${esc(t.locked)} · <a href="/locks">${esc(t.unlock)}</a></span>` : ""}</div>`;
    if (i.choices !== undefined) {
      return `<div class="line stack" data-key="${esc(i.key)}">${label}<div class="seg" role="radiogroup" aria-labelledby="${id}">`
        + i.choices.map(([x, name]) => `<label${x === std ? ` title="${esc(t.standard)}"` : ""}><input type="radio" name="${id}" value="${esc(JSON.stringify(x))}"${x === value ? " checked" : ""}${off}>${esc(name[n])}</label>`).join("") + `</div></div>`;
    }
    if (i.kind === "number") return `<div class="line" data-key="${esc(i.key)}">${label}<span class="money"><input type="number" min="0" step="1" required aria-labelledby="${id}" value="${esc(value)}"${off}> ${esc(t.minutes)}</span></div>`;
    return `<div class="line list" data-key="${esc(i.key)}">${label}<textarea rows="${Math.max(1, Array.isArray(value) ? value.length : 1)}" spellcheck="false" aria-labelledby="${id}"${off}>${esc((Array.isArray(value) ? value : []).join("\n"))}</textarea></div>`;
  };
  const body = `<h1>${esc(t.title)}</h1>${nav(lang, "/allow", o.pending, v.hub)}<div id="cf" class="al"><div id="al" data-saved="${esc(t.saved)}" data-failed="${esc(t.failed)}" data-unreachable="${esc(t.unreachable)}" data-ask="${esc(!v.pc ? t.allHubAsk : t.allAsk)}">`
    + `<div class="head"><p class="sub">${esc(t.intro)}</p><button type="button" class="sec" name="all"${o.full === false ? " disabled" : ""}>${esc(t.all)}</button></div>`
    + (o.full === false ? `<p class="warn" role="alert">${esc(t.keysOnly)}</p>` : "")
    + (!v.pc ? `<p class="card">${esc(t.hub)}<code>${esc(`${BRAND.cli} open allow`)}</code>${esc(t.hubEnd)}</p>` : "")
    + shown(v.pc).map((g) => `<div class="head sect"><h2>${esc(g.title[n])}</h2></div><div class="card list">${g.items.map(row).join("")}</div>`).join("")
    + `<p class="hint">${esc(t.fixed)}</p></div></div><p id="al-st" class="st fresh card" role="status" hidden></p>`;
  return layout(lang, t.title, body, nonce, SCRIPT);
}
