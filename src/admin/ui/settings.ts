// The settings (design 2026-12-27-new-web): one list of what can be set, each with its state in a word, and
// the pages of what is allowed, trades, locks and the backup. On a wide screen the list stands beside the page.
import { BRAND } from "../../brand.js";
import { DEFAULT_CONFIG } from "../../core/config.js";
import { sealScript } from "../../server/transport-key.js";
import type { AdminContext } from "../context.js";
import { ALLOW_TEXT, allowShown, settingAt, type AllowItem, type AllowView } from "../allow.js";
import { BACKUP_SCRIPT, esc, LOCK_NAMES, LOCKS_SCRIPT, SETTINGS_SCRIPT, SIGN_OUT_SCRIPT, text, type LockRow, type TradeSettingsView } from "../pages.js";
import { dialog, DIALOG_SCRIPT, frame, ICON, words, type Frame } from "./frame.js";

type Page = "remote" | "allow" | "filter" | "browser" | "trades" | "locks" | "backup";
const PATHS: Readonly<Record<Page, string>> = { remote: "/remote", allow: "/allow", filter: "/filter", browser: "/browser", trades: "/settings/trades", locks: "/locks", backup: "/backup" };

/** What stands under each name in the list. Of the filter only whether it is on: what it says is the user's own matter. */
export function menuStates(cx: AdminContext, lang: Frame["lang"]): Partial<Record<Page, string>> {
  const { core, o } = cx, w = words(lang), t = text(lang), out: Partial<Record<Page, string>> = {};
  if (o.server) {
    const apps = o.server.oauth?.store?.grants().length ?? 0, pcs = o.server.nodes?.store?.list().length ?? 0;
    out.remote = [apps ? w(`앱 ${apps}개`, `${apps} ${apps === 1 ? "app" : "apps"}`) : "", pcs ? w(`PC ${pcs}대`, `${pcs} ${pcs === 1 ? "PC" : "PCs"}`) : ""].filter(Boolean).join(", ");
  }
  out.filter = core.config.get().filters.enabled ? w("켜짐", "On") : w("꺼짐", "Off");
  try { out.trades = t[`m_${core.tradeSettings.get().approval}`]; } catch { /* a locked vault says so on the page */ }
  try { const n = Object.keys(core.locks.get()).length; out.locks = n ? w(`${n}개 잠금`, `${n} locked`) : ""; } catch { /* the same */ }
  return out;
}

/** The saved or failed word of a change, at the foot of the window; and how a page's own script sends one. */
export const POST_SCRIPT = `
const toast = document.getElementById("toast");
const say = (text, bad) => { toast.textContent = text; toast.className = bad ? "bad" : ""; toast.hidden = false; clearTimeout(say.t); if (!bad) say.t = setTimeout(() => { toast.hidden = true; }, 2200); };
const post = async (path, body) => {
  try {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, data: j } : { ok: false, error: j.error || "HTTP " + r.status };
  } catch { return { ok: false, error: toast.dataset.gone }; }
};
// What cannot be taken back asks once more on the button itself: the second press within four seconds does it.
const sure = (b, run) => b.addEventListener("click", () => {
  if (b.dataset.armed) { clearTimeout(Number(b.dataset.armed)); delete b.dataset.armed; b.textContent = b.dataset.name; run(); return; }
  b.dataset.name = b.textContent; b.textContent = b.dataset.sure; b.dataset.armed = String(setTimeout(() => { delete b.dataset.armed; b.textContent = b.dataset.name; }, 4000));
});
`;
export const SETTINGS_CSS = `#toast{position:fixed;left:50%;bottom:calc(1.5rem + env(safe-area-inset-bottom,0px));translate:-50% 0;z-index:5;max-width:min(34rem,calc(100vw - 2rem));padding:.75rem 1.25rem;color:var(--bg);background:var(--ink);border-radius:12px;box-shadow:0 6px 24px #0004}#toast.bad{color:var(--red);background:var(--redbg)}@media(max-width:719px){#toast{bottom:5.5rem}}`;

export interface Shell { states: Partial<Record<Page, string>>; /** The list itself was asked for (/settings): a narrow screen shows it alone. */ index?: boolean }

/** A settings page beside the list of all of them. `script` runs after POST_SCRIPT and DIALOG_SCRIPT. */
export function settingsPage(f: Frame, s: Shell, at: Page, title: string, body: string, o: { script?: string; css?: string; plain?: boolean } = {}): string {
  const w = words(f.lang), t = text(f.lang);
  const item = (p: Page, icon: keyof typeof ICON, name: string): string => `<a href="${PATHS[p]}"${p === at ? ' aria-current="page"' : ""}>${ICON[icon]}<div>${esc(name)}${s.states[p] ? `<span class="hint">${esc(s.states[p]!)}</span>` : ""}</div>${ICON.next}</a>`;
  const menu = `<nav class="menu" aria-label="${esc(w("설정", "Settings"))}">${s.index ? "<h1 class=\"h1\">" : "<p class=\"h1\">"}${esc(w("설정", "Settings"))}${s.index ? "</h1>" : "</p>"}`
    + (f.hub ? item("remote", "link", w("연결된 앱과 PC", "Apps and PCs")) : "") + item("allow", "hand", w("AI에게 허용할 일", "What an AI may do")) + item("filter", "filter", w("필터", "Filter")) + item("browser", "browser", w("브라우저", "Browser"))
    + item("trades", "trade", w("거래 승인", "Trade approvals")) + item("locks", "lock", t.locks) + item("backup", "box", w("키 백업", "Key backup"))
    + `${f.hub ? `<hr><button type="button" class="plain" id="signout" data-failed="${esc(t.signOutFailed)}">${esc(t.signOut)}</button>` : ""}</nav>`;
  return frame(f, title, `<div class="two">${menu}<div class="page">${body.startsWith('<a class="up"') ? "" : `<a class="up" href="/settings">${ICON.back}${esc(w("설정", "Settings"))}</a>`}${body}</div></div><p id="toast" role="status" data-gone="${esc(t.unreachable)}" hidden></p>`,
    { css: SETTINGS_CSS + (o.css ?? ""), script: (o.plain ? "" : POST_SCRIPT) + DIALOG_SCRIPT + (o.script ?? "") + (f.hub ? SIGN_OUT_SCRIPT : ""), ...(s.index ? { cls: "index" } : {}) });
}

// ---- what an AI may do
const ALLOW_CSS = `#al .row:has(.hint){align-items:flex-start}#al .row:has(.hint)>:last-child:not(div){margin-top:.125rem}#al .row>select{margin-top:-.25rem}#al .row .sw{margin-top:.125rem!important}#al details{border-top:1px solid var(--line)}#al details>summary{padding:1rem 0}#al summary span{margin-left:auto;color:var(--dim);font-weight:400}#al .num{display:flex;align-items:center;gap:.5rem;color:var(--dim)}#al .num input{width:6rem;min-height:var(--ctl)}@media(max-width:560px){#al .row:has(>select){flex-wrap:wrap}#al .row>select{margin:0;width:100%}}`;
const ALLOW_SCRIPT = `
const A = document.getElementById("al").dataset;
const value = (e) => e.matches(".sw") ? JSON.parse(e.checked ? e.dataset.on : e.dataset.off) : e.matches("select,[type=radio]") ? JSON.parse(e.value) : e.type === "number" ? Number(e.value) : e.value.split("\\n").map((x) => x.trim()).filter(Boolean);
// A row of choices is one control: what is chosen in it.
const same = (e) => [...document.getElementsByName(e.name)], now = (e) => e.matches(".sw") ? e.checked : e.type === "radio" ? same(e).find((x) => x.defaultChecked) : e.value, put = (e, v) => { if (e.matches(".sw")) e.checked = v; else if (e.type === "radio") v.checked = true; else e.value = v; };
for (const e of document.querySelectorAll("#al [data-key]")) {
  let kept = now(e);
  e.addEventListener("change", async () => {
    if (e.type === "number" && !e.reportValidity()) return;
    const r = await post("/api/allow", { set: { [e.dataset.key]: value(e) } });
    if (r.ok) { if (e.type === "radio") for (const x of same(e)) x.defaultChecked = x === e; else kept = now(e); say(A.saved); const n = e.closest("details")?.querySelector("summary span"); if (n) n.textContent = value(e).length ? A.count.replace("{n}", value(e).length) : ""; }
    else { say(A.failed + r.error, true); if (e.tagName !== "TEXTAREA") put(e, e.type === "radio" ? now(e) : kept); }
  });
}
document.getElementById("allyes")?.addEventListener("click", async () => { const r = await post("/api/allow", { all: true }); if (r.ok) location.reload(); else say(A.failed + r.error, true); });
`;

export function allowPage(f: Frame, s: Shell, v: AllowView): string {
  const t = ALLOW_TEXT[f.lang], w = words(f.lang), n = f.lang === "ko" ? 0 : 1, title = w("AI에게 허용할 일", "What an AI may do");
  const row = (i: AllowItem): string => {
    const value = v.values[i.key], locked = v.locked.includes(i.key) || (i.key === "files.dirs" && v.locked.includes("files.save")), off = !f.full || locked ? " disabled" : "", id = `al-${i.key.replace(/\W/g, "-")}`, at = `id="${id}" data-key="${esc(i.key)}"${off}`;
    const hint = `${i.hint[n] ? `<span class="hint">${esc(i.hint[n]!)}</span>` : ""}${locked ? `<span class="hint">${esc(w("잠겨 있습니다.", "Locked."))} <a href="/locks">${esc(t.unlock)}</a></span>` : ""}`;
    if (i.choices === undefined && i.kind === "list") { const l = Array.isArray(value) ? value.map(String) : []; return `<details><summary>${esc(i.title[n])}<span>${l.length ? esc(w(`${l.length}개`, String(l.length))) : ""}</span></summary><div class="in2">${hint}<textarea ${at} rows="${Math.max(2, l.length)}" spellcheck="false" aria-label="${esc(i.title[n])}">${esc(l.join("\n"))}</textarea></div></details>`; }
    const label = `<div><b>${esc(i.title[n])}</b>${hint}</div>`;
    if (i.kind === "number") return `<label class="row">${label}<span class="num"><input ${at} type="number" min="0" step="1" required value="${esc(value)}">${esc(t.minutes)}</span></label>`;
    // Two choices of which one is "allowed" or "on" are a switch; a few short ones stand side by side; the rest are a list.
    const [a, b] = i.choices!, onOff = i.choices!.length === 2 && /^(허용|켜기)$/.test(a![1][0]) && /^(막기|끄기)$/.test(b![1][0]);
    return onOff ? `<label class="row">${label}<input class="sw" type="checkbox" ${at} data-on="${esc(JSON.stringify(a![0]))}" data-off="${esc(JSON.stringify(b![0]))}"${value === a![0] ? " checked" : ""}></label>`
      : i.choices!.reduce((l, c) => l + c[1][n].length, 0) <= (n === 0 ? 24 : 36) ? `<div class="row stack">${label.replace("<b>", `<b id="${id}-n">`)}<div class="seg" role="radiogroup" aria-labelledby="${id}-n">${i.choices!.map(([x, name], k) => `<label><input type="radio" name="${id}" ${k === 0 ? at : at.replace(/^id="[^"]*" /, "")} value="${esc(JSON.stringify(x))}"${x === value ? " checked" : ""}>${esc(name[n])}</label>`).join("")}</div></div>`
      : `<div class="row">${label.replace("<b>", `<b id="${id}-n">`)}<select ${at} aria-labelledby="${id}-n">${i.choices!.map(([x, name]) => `<option value="${esc(JSON.stringify(x))}"${x === value ? " selected" : ""}>${esc(name[n])}${x === settingAt(DEFAULT_CONFIG, i.key) ? ` (${esc(t.standard)})` : ""}</option>`).join("")}</select></div>`;
  };
  const body = `<header class="top"><h1>${esc(title)}</h1><button type="button" data-open="allask"${f.full ? "" : " disabled"}>${esc(t.all)}</button></header>`
    + (f.full ? "" : `<p class="warn" role="alert">${esc(t.keysOnly)}</p>`)
    + (!v.pc ? `<p class="mut">${esc(t.hub)}<code>${esc(`${BRAND.cli} open allow`)}</code>${esc(t.hubEnd)}</p>` : "")
    + (v.attachedTo !== undefined ? `<p class="mut">${esc(t.pcOnly)} <a href="${esc(`${v.attachedTo}/allow`)}">${esc(t.pcOnlyLink)}</a></p>` : "")
    + `<div id="al" style="display:grid;gap:2.5rem" data-saved="${esc(t.saved)}" data-failed="${esc(t.failed)}" data-count="${esc(w("{n}개", "{n}"))}">${allowShown(v.pc, v.attachedTo !== undefined).map((g) => `<section><h2>${esc(g.title[n])}</h2><div class="rows">${g.items.map(row).join("")}</div></section>`).join("")}</div><p class="hint">${esc(t.fixed)}</p>`
    + dialog(f.lang, "allask", w("모두 허용할까요?", "Allow everything?"), `${(!v.pc ? t.allHubAsk : t.allAsk).split("\n\n").map((p) => `<p>${esc(p)}</p>`).join("")}<div class="foot"><button type="button" data-close>${esc(w("그만두기", "Cancel"))}</button><button type="button" class="main" id="allyes">${esc(t.all)}</button></div>`);
  return settingsPage(f, s, "allow", title, body, { css: ALLOW_CSS, script: ALLOW_SCRIPT });
}

// ---- trades
const TRADE_CSS = `#ts{display:grid;gap:2.5rem}#ts:not(:has([value=auto]:checked)) .auto,#ts:has([value=deny]:checked) .asks{display:none}table.lim{max-width:34rem}table.lim th:last-child,table.lim td:last-child{width:1%;padding-right:0}table.lim td:first-child{width:9rem}table.lim .hint{margin-top:.25rem}.small{width:8rem!important}`;
export function tradesPage(f: Frame, s: Shell, v: TradeSettingsView, warning?: string): string {
  const w = words(f.lang), t = text(f.lang), title = w("거래 승인", "Trade approvals");
  const mode = (x: TradeSettingsView["approval"], name: string, does: string): string => `<label class="opt"><input type="radio" name="approval" value="${x}"${v.approval === x ? " checked" : ""}><span><b>${esc(name)}</b><span class="hint">${esc(does)}</span></span></label>`;
  const table = (name: "order_limits" | "transfer_limits", label: string, hint: string): string => {
    const l = Object.entries(v[name]);
    return `<section class="auto"><header><h2>${esc(label)}</h2><button type="button" data-add="${name}">${ICON.plus}${esc(t.addRow)}</button></header><p class="hint">${esc(hint)}</p><table class="lim" data-limits="${name}" data-label="${esc(label)}"><thead><tr><th>${esc(t.currency)}</th><th>${esc(t.maxPerRequest)}</th><th></th></tr></thead><tbody>`
      + (l.length ? l : [["", undefined] as const]).map(([c, n]) => `<tr><td><input data-cur value="${esc(c)}" autocomplete="off" spellcheck="false" maxlength="16" placeholder="USDT" aria-label="${esc(t.currency)}"></td><td><input data-val type="number" min="0" step="any" value="${n === undefined ? "" : esc(String(n))}" aria-label="${esc(t.maxPerRequest)}"></td><td><button type="button" data-remove>${esc(t.remove)}</button></td></tr>`).join("") + `</tbody></table></section>`;
  };
  const data = { saving: t.saving, saved: t.savedSettings, failed: t.failed, unreachable: t.unreachable, duplicate: t.duplicate, remove: t.remove, currency: t.currency, max: t.maxPerRequest };
  const body = `<header class="top"><h1>${esc(title)}</h1><p>${esc(w("AI가 주문, 취소, 이체를 하려 할 때 어떻게 할지 정합니다.", "What happens when an AI wants to order, cancel or transfer."))}</p></header>${warning ? `<p class="warn" role="alert">${esc(warning)}</p>` : ""}${f.full ? "" : `<p class="warn" role="alert">${esc(t.keysOnly)}</p>`}`
    + `<form id="ts"${Object.entries(data).map(([k, x]) => ` data-${k}="${esc(x)}"`).join("")}><fieldset class="opts" aria-label="${esc(t.mode)}">${mode("confirm", t.m_confirm, w("대화나 확인 화면에서 내가 승인해야 보냅니다.", "Nothing is sent until you approve it, in the chat or under To do."))}${mode("auto", t.m_auto, w("한도를 넘거나 금액을 모르는 거래는 묻습니다. 취소는 묻지 않습니다.", "It asks when a trade is over a limit or its amount is unknown. Cancels are never asked about."))}${mode("deny", t.m_deny, w("아무 거래도 보내지 않습니다.", "No trade is sent."))}</fieldset>`
    + table("order_limits", t.orderLimits, w("한도가 없는 통화는 매번 묻습니다. 환산하지 않습니다.", "A currency without a limit is always asked about; nothing is converted.")) + table("transfer_limits", t.transferLimits, w("적은 통화만 묻지 않고 보냅니다.", "Only the currencies listed go without asking."))
    + `<div class="rows"><label class="row auto"><div><b>${esc(t.dailyMax)}</b></div><input class="small" id="daily_max" type="number" min="0" step="1" value="${esc(String(v.daily_max))}"></label>`
    + `<label class="row stack asks"><div><b>${esc(w("물어볼 곳", "Where to ask"))}</b><span class="hint">${esc(w("이 컴퓨터의 채팅에서만을 고르면, 원격 앱의 거래는 확인 화면에서 기다립니다.", "With this computer only, a remote app's trade waits under To do."))}</span></div><select id="chat_approval">${(["any_session", "local_only"] as const).map((x) => `<option value="${x}"${v.chat_approval === x ? " selected" : ""}>${esc(x === "any_session" ? t.chat_any : t.chat_local)}</option>`).join("")}</select></label>`
    + `<label class="row asks"><div><b>${esc(w("기다리는 시간(초)", "How long it waits (seconds)"))}</b><span class="hint">${esc(w("60~3600. 지나면 보내지 않습니다.", "60 to 3600. After that nothing is sent."))}</span></div><input class="small" id="expiry_s" type="number" min="60" max="3600" step="1" value="${esc(String(v.expiry_s))}"></label></div>`
    + `<div class="acts"><button type="submit" class="main"${f.full ? "" : " disabled"}>${esc(t.save)}</button></div><p id="out" class="st" role="status"></p></form>`;
  return settingsPage(f, s, "trades", title, body, { css: TRADE_CSS, script: SETTINGS_SCRIPT, plain: true });
}

// ---- locks
export function locksPage(f: Frame, s: Shell, rows: LockRow[], o: { vaultLocked?: string; blockAdmin?: boolean }): string {
  const w = words(f.lang), t = text(f.lang), off = !f.full || o.vaultLocked !== undefined;
  const body = `<header class="top"><h1>${esc(t.locksTitle)}</h1><p>${esc(w("잠근 것은 AI나 대화로 풀 수 없고, 이 화면에서만 풀 수 있습니다.", "What is locked cannot be opened by an AI or in a chat, only here."))}</p></header>`
    + (o.blockAdmin === false ? `<p class="mut">${esc(t.lockBlockAdminOff)} <a href="/allow">${esc(t.lockAllow)}</a></p>` : "") + (f.full ? "" : `<p class="warn" role="alert">${esc(t.lockKeysOnly)}</p>`) + (o.vaultLocked === undefined ? "" : `<p class="warn" role="alert">${esc(o.vaultLocked)}</p>`)
    + `<div id="lk" data-saving="${esc(t.saving)}" data-saved="${esc(t.lockSaved)}" data-failed="${esc(t.failed)}" data-unreachable="${esc(t.unreachable)}"><div class="rows">`
    + rows.map((r) => { const [name, does] = LOCK_NAMES[r.key]?.[f.lang] ?? [r.key, ""], already = !r.locked && r.file === r.strict ? w("지금도 이렇게 설정돼 있습니다. 잠그면 AI가 바꿀 수 없습니다.", "It is set this way now. Locked, no AI can change it.") : ""; return `<label class="row" data-key="${esc(r.key)}" data-locked="${r.locked}"><div><b>${esc(name)}</b>${does ? `<span class="hint">${esc(does)}</span>` : ""}${already ? `<span class="hint">${esc(already)}</span>` : ""}</div><input type="checkbox" class="sw" data-lock="${esc(r.key)}"${r.locked ? " checked" : ""}${off ? " disabled" : ""}></label>`; }).join("")
    + `</div><p id="out" class="st" role="status"></p></div><p class="hint">${esc(t.lockWritesNote)}</p>`;
  return settingsPage(f, s, "locks", t.locksTitle, body, { script: LOCKS_SCRIPT, plain: true });
}

// ---- backup
export function backupPage(f: Frame, s: Shell, o: { onHub?: boolean; vaultLocked?: string }): string {
  const w = words(f.lang), t = text(f.lang), title = w("키 백업", "Key backup"), stop = o.onHub ? t.backupOnHub : !f.full ? t.lockKeysOnly : o.vaultLocked;
  const top = `<header class="top"><h1>${esc(title)}</h1><p>${esc(w("모든 키를 암호로 잠근 파일 하나로 내려받습니다. 컴퓨터를 바꾸거나 디스크가 고장 났을 때 이 파일과 암호로 되살립니다.", "All keys in one file, sealed with a passphrase. With the file and the passphrase they come back on another computer or after a disk failure."))}</p></header>`;
  if (stop !== undefined) return settingsPage(f, s, "backup", title, `${top}<p class="warn" role="alert">${esc(stop)}</p>`);
  const pass = (id: string, label: string, more: string): string => `<label class="f">${esc(label)}<input id="${id}" type="password" ${more} required></label>`;
  const body = `${top}<div id="bk" style="display:grid;gap:2.5rem" data-seal="${f.hub ? "1" : "0"}" data-short="${esc(t.backupShort)}" data-differ="${esc(t.backupDiffer)}" data-made="${esc(t.backupMade)}" data-done="${esc(t.backupDone)}" data-nofile="${esc(t.backupNoFile)}">`
    + `<section><h2>${esc(w("내려받기", "Download"))}</h2><form id="mk" class="fields">${pass("p1", t.backupPass, 'autocomplete="new-password" minlength="12"')}${pass("p2", w("한 번 더", "Once more"), 'autocomplete="new-password" minlength="12"')}<div class="acts"><button class="main">${esc(t.backupGo)}</button></div><p id="mks" class="st" role="status"></p></form><p class="hint">${esc(w("암호를 잊으면 되살릴 수 없습니다. 파일과 암호는 따로 보관하세요.", "Without the passphrase nothing comes back. Keep the two apart."))}</p></section>`
    + `<section><h2>${esc(w("되살리기", "Restore"))}</h2><form id="rs" class="fields"><label class="f">${esc(t.backupFile)}<input id="rf" type="file" accept=".json,application/json"></label>${pass("rp", w("암호", "Passphrase"), 'autocomplete="off"')}<label class="row" style="border:0;padding:0;min-height:0"><input id="rr" type="checkbox"><div>${esc(t.backupReplace)}</div></label><div class="acts"><button>${esc(t.backupRestoreGo)}</button></div><p id="rss" class="st" role="status"></p></form></section></div>`;
  return settingsPage(f, s, "backup", title, body, { script: `${f.hub ? `${sealScript()}\n` : ""}${BACKUP_SCRIPT}` });
}
