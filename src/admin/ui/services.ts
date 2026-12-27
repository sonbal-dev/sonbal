// The services: the ones in use and the ones to add, and one service's keys (design 2026-12-27-new-web).
import { sealScript } from "../../server/transport-key.js";
import { hasScreen } from "../../core/screen.js";
import { CATEGORY_NAMES, esc, SCRIPT, text, type ConnectorRow, type FieldRow, type PluginRow, type SiteRow } from "../pages.js";
import { plainName, SERVICE_WORDS } from "../service-words.js";
import { dialog, DIALOG_SCRIPT, face, frame, ICON, words, type Frame } from "./frame.js";

const nameOf = (id: string, title: string, lang: Frame["lang"]): string => (SERVICE_WORDS[id] === undefined ? title : plainName(title, lang));

const CSS = `
#find{position:relative;flex:1 1 16rem;max-width:26rem}#find svg{position:absolute;left:.75rem;top:0;bottom:0;margin:auto;width:1.25rem;height:1.25rem;color:var(--dim)}#find input{padding-left:2.5rem}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,20rem),1fr));gap:.125rem .75rem;margin:0 -.75rem}.tile{display:flex;align-items:center;gap:.75rem;min-height:4rem;padding:.5rem .75rem;color:inherit;border-radius:16px}a.tile:hover{background:var(--pane);text-decoration:none}.tile>div{flex:1;min-width:0}.tile b{display:inline-block;margin-right:.75rem;font-weight:600;line-height:1.4}.tile .hint{line-height:1.4}.tile .hint.on{display:inline-flex}.tile>svg{width:1.1rem;height:1.1rem;color:var(--dim)}.tile .bad{font-size:.875rem;display:block}
#all[data-view=use] [data-in=more],#all[data-view=more] [data-in=use]{display:none}#all{display:grid;gap:2rem}#all.find [data-in]{display:grid!important}#all.find section[data-in]:not(:has(.tile:not([hidden]))){display:none!important}#all.find .tile[hidden]{display:none!important}
`;
const LIST_SCRIPT = `
const all = document.getElementById("all"), q = document.getElementById("q"), none = document.getElementById("none"), tabs = [...document.querySelectorAll('[name="view"]')];
for (const t of tabs) t.addEventListener("change", () => { all.dataset.view = t.value; history.replaceState(null, "", t.value === "more" ? "?view=more" : location.pathname); });
q.addEventListener("input", () => {
  const want = q.value.trim().toLowerCase().split(/\\s+/).filter(Boolean); let n = 0;
  all.classList.toggle("find", want.length > 0);
  for (const x of all.querySelectorAll(".tile")) { const hit = want.every((w) => x.dataset.q.includes(w)); x.hidden = want.length > 0 && !hit; if (hit) n++; }
  none.hidden = n > 0;
});
document.getElementById("site")?.addEventListener("submit", (e) => { e.preventDefault(); location.href = "/secrets/site?profile=" + encodeURIComponent(e.target.elements.profile.value.trim()); });
`;

/** Whether a service is in use ("use") or only there to be added ("more"), and what about it needs the user. */
export function stateOf(r: ConnectorRow): { use: boolean; keyless: boolean; expired?: string; soon?: { date: string; days: number }; half: boolean } {
  const e = (r.expiry ?? []).find((x) => x.state === "expired"), s = (r.expiry ?? []).find((x) => x.state === "soon"), missing = r.mcp?.signIn === true || (r.needsKeys && !r.usable && !r.hasKeys);
  return { use: !missing, keyless: !r.needsKeys || (r.usable && !r.hasKeys), half: r.needsKeys && !r.usable && r.hasKeys && !missing, ...(e ? { expired: e.date } : {}), ...(s && !e ? { soon: { date: s.date, days: s.days_left } } : {}) };
}

function tile(r: ConnectorRow, lang: Frame["lang"]): string {
  const w = words(lang), s = stateOf(r), name = nameOf(r.id, r.title, lang), does = SERVICE_WORDS[r.id]?.[lang], m = r.mcp, short = r.title.replace(/ \(.*$/, "");
  const wrong = s.expired ? w(`키가 ${s.expired}에 만료됨`, `Its key expired on ${s.expired}`) : s.soon ? w(`키가 ${s.soon.days}일 뒤 만료됨`, `Its key expires in ${s.soon.days} days`) : s.half ? w("키를 더 넣어야 함", "Some of its keys are missing") : m?.waits ? w("사용하기 전에 확인이 필요함", "Waits for your yes before it runs") : m?.error && !m.away ? m.error : "";
  const more = m?.signIn ? w(`AI에게 "${short}에 로그인할게"라고 하면 로그인 창이 열립니다.`, `Tell your AI "sign me in to ${short}" and its sign-in opens.`) : m?.away ? w("서버가 지금 응답하지 않아 자동으로 다시 연결하고 있습니다.", "Its server does not answer now; Sonbal keeps trying.") : does ?? (m ? w(`MCP 서버, 도구 ${m.tools}개`, `MCP server, ${m.tools} ${m.tools === 1 ? "tool" : "tools"}`) : r.id);
  const key = r.needsKeys && r.hasKeys && s.use && !wrong ? `<span class="hint on">${esc(w("키 등록됨", "Key stored"))}</span>` : "";
  const inner = `${face(name, true)}<div><b>${esc(name)}</b>${key}<span class="hint">${esc(more)}</span>${wrong ? `<span class="bad">${esc(wrong)}</span>` : ""}</div>`;
  const q = esc(`${name} ${r.title} ${r.id} ${does ?? ""} ${CATEGORY_NAMES[r.category ?? ""]?.[lang] ?? ""}`.toLowerCase());
  const href = m?.waits ? `/inbox` : r.needsKeys && !m?.signIn ? `/secrets/${encodeURIComponent(r.id)}` : undefined;
  return href ? `<a class="tile" href="${href}" data-q="${q}">${inner}${ICON.next}</a>` : `<div class="tile" data-q="${q}">${inner}</div>`;
}

export function servicesPage(f: Frame, o: { rows: ConnectorRow[]; sites: SiteRow[]; plugins: PluginRow[]; warning?: string }, view: string | null): string {
  const w = words(f.lang), t = text(f.lang), more = view === "more";
  // What needs the user stands first, whatever its kind.
  const wrong = (r: ConnectorRow): boolean => { const s = stateOf(r); return s.expired !== undefined || s.soon !== undefined || s.half || r.mcp?.waits === true || (r.mcp?.error !== undefined && !r.mcp.away && !r.mcp.signIn); };
  const needs = o.rows.filter(wrong), first = needs.length === 0 ? "" : `<section data-in="use"><h2>${esc(w("확인이 필요한 것", "Needs your attention"))}</h2><div class="tiles">${needs.map((r) => tile(r, f.lang)).join("")}</div></section>`;
  const groups = (use: boolean): string => {
    const by = new Map<string, ConnectorRow[]>();
    for (const r of o.rows.filter((x) => stateOf(x).use === use && !wrong(x))) { const c = CATEGORY_NAMES[r.category ?? ""] ? r.category! : "~"; by.set(c, [...(by.get(c) ?? []), r]); }
    const order = [...Object.keys(CATEGORY_NAMES), "~"];
    return [...by].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([c, rows]) => `<section data-in="${use ? "use" : "more"}"><h2>${esc(CATEGORY_NAMES[c]?.[f.lang] ?? w("그 밖", "Others"))}</h2><div class="tiles">`
      + rows.sort((a, b) => nameOf(a.id, a.title, f.lang).localeCompare(nameOf(b.id, b.title, f.lang), f.lang)).map((r) => tile(r, f.lang)).join("") + `</div></section>`).join("");
  };
  const link = (href: string, name: string, hint: string): string => `<a class="tile" href="${esc(href)}" data-q="${esc(name.toLowerCase())}">${face(name, true)}<div><b>${esc(name)}</b><span class="hint">${esc(hint)}</span></div>${ICON.next}</a>`;
  // Sites' sign-ins stay on the PC whose browser uses them: a hub without a screen has none.
  const sites = f.hub && !hasScreen() ? "" : `<section data-in="use"><header><h2>${esc(t.siteSignIns)}</h2><button type="button" data-open="addsite">${ICON.plus}${esc(t.siteAdd)}</button></header>`
    + (o.sites.length ? `<div class="tiles">${o.sites.map((s) => link(`/secrets/site?profile=${encodeURIComponent(s.name)}`, s.name, s.fields.join(", "))).join("")}</div>` : `<p class="mut">${esc(w("저장해 두면 AI가 비밀번호를 보지 않고 그 사이트에 로그인합니다.", "With one stored, an AI signs in to that site without seeing the password."))}</p>`) + `</section>`;
  const plugins = o.plugins.length === 0 ? "" : `<section data-in="use"><h2>${esc(t.plugins)}</h2><div class="tiles">${o.plugins.map((p) => p.waits ? link(`/inbox`, p.label, t.pluginWaits) : p.keyId ? link(`/secrets/${encodeURIComponent(p.keyId)}`, p.label, p.id) : `<div class="tile" data-q="${esc(p.label.toLowerCase())}">${face(p.label, true)}<div><b>${esc(p.label)}</b><span class="hint">${esc(p.id)}</span></div></div>`).join("")}</div></section>`;
  const tab = (v: string, label: string, on: boolean): string => `<label><input type="radio" name="view" value="${v}"${on ? " checked" : ""}>${esc(label)}</label>`;
  const body = `<div class="page wide"><header class="top"><h1>${esc(w("서비스", "Services"))}</h1></header>${o.warning ? `<p class="warn" role="alert">${esc(o.warning)}</p>` : ""}`
    + `<div class="top"><div class="seg">${tab("use", w("쓰는 중", "In use"), !more)}${tab("more", w("추가하기", "Add"), more)}</div><label id="find">${ICON.find}<span class="sr">${esc(w("서비스 찾기", "Find a service"))}</span><input type="search" id="q" placeholder="${esc(w("환율, 공시, 코인…", "Exchange rates, filings, coins…"))}" autocomplete="off"></label></div>`
    + `<div id="all" data-view="${more ? "more" : "use"}">${first}${groups(true)}${sites}${plugins}${groups(false)}</div><p id="none" class="mut" hidden>${esc(t.findNone)}</p></div>`
    + (sites ? dialog(f.lang, "addsite", w("사이트 로그인 추가", "Add a site's sign-in"), `<form id="site" class="fields"><label class="f">${esc(t.siteName)}<input name="profile" pattern="[A-Za-z0-9_\\-]+" required autocomplete="off" placeholder="mysite"><span class="hint">${esc(w("영문, 숫자, _, -", "Letters, digits, _ and -"))}</span></label><div class="foot"><button class="main">${esc(w("다음", "Next"))}</button></div></form>`) : "");
  return frame(f, w("서비스", "Services"), body, { css: CSS, script: LIST_SCRIPT + DIALOG_SCRIPT });
}

export interface ServiceView {
  connector: string; title: string; profile: string; fields: FieldRow[]; seal?: "required" | "optional"; blocked?: string; lanOnly?: boolean; pageEntry?: boolean;
  profiles?: Array<{ name: string; detail?: string }>; signIn?: { connected: boolean; href: string; callback: string; detail?: string };
}

/** One service: its accounts, its keys, its sign-in with the provider. */
export function servicePage(f: Frame, o: ServiceView): string {
  const w = words(f.lang), t = text(f.lang), site = o.connector === "site", name = site ? o.profile : nameOf(o.connector, o.title, f.lang), does = site ? w("사이트 로그인", "Site sign-in") : SERVICE_WORDS[o.connector]?.[f.lang];
  const back = `<a class="up" style="display:inline-flex" href="/services">${ICON.back}${esc(w("서비스", "Services"))}</a>`;
  const top = `${back}<header class="top">${face(name, true)}<h1>${esc(name)}</h1><p>${esc(does ?? "")}${site ? "" : ` <code>${esc(o.connector)}</code>`}</p></header>`;
  if (o.blocked !== undefined) return frame(f, name, `<div class="page">${top}<p class="warn" role="alert">${esc(o.blocked)}</p></div>`);
  const input = (x: FieldRow): string => {
    const id = `f_${esc(x.name)}`, at = `id="${id}" data-field="${esc(x.name)}" autocomplete="off" spellcheck="false"`, kept = x.registered ? ` placeholder="${esc(w("저장됨 (바꿀 때만 입력)", "Stored (type only to change it)"))}"` : "";
    const field = x.secret ? `<span class="in"><input ${at} type="password"${kept}><button type="button" data-eye="${id}" aria-pressed="false" aria-controls="${id}">${esc(t.show)}</button></span>`
      : x.readOnly ? `<textarea id="${id}" rows="2" readonly>${esc(x.prefill ?? "")}</textarea>`
      : x.multiline ? `<textarea ${at} rows="2"${kept}>${esc(x.prefill ?? "")}</textarea>`
      : `<input ${at} type="${x.name === "key_expires" ? `date" min="2000-01-01" max="9999-12-31` : "text"}"${x.prefill !== undefined ? ` value="${esc(x.prefill)}"` : kept}>`;
    return `<label class="f" for="${id}"><span>${esc(x.name === "key_expires" ? w("키 만료일 (선택)", "Key expiry date (optional)") : x.label)}</span>${field}<span class="hint" data-count="${id}" aria-live="polite"></span>${x.help ?? x.name === "key_expires" ? `<span class="hint">${esc(x.help ?? w("적어 두면 만료되기 전에 알려 드립니다.", "Sonbal tells you before it runs out."))}</span>` : ""}</label>`;
  };
  const url = (p: string): string => `/secrets/${encodeURIComponent(o.connector)}?profile=${encodeURIComponent(p)}`;
  // More accounts of one service: chosen above the form; a new one starts with its name.
  const accounts = o.profiles === undefined || o.fields.length === 0 || site ? "" : `<div class="top">${o.profiles.length > 1 || o.profile !== "default" ? `<nav class="seg" aria-label="${esc(t.profile)}">${[...o.profiles, ...(o.profiles.some((p) => p.name === o.profile) ? [] : [{ name: o.profile }])].map((p) => `<a href="${esc(url(p.name))}"${p.name === o.profile ? ' aria-selected="true"' : ""}>${esc(p.name === "default" ? w("기본", "Main") : p.name)}${"detail" in p && p.detail ? ` <span class="mut">${esc(p.detail)}</span>` : ""}</a>`).join("")}</nav>` : ""}<button type="button" data-open="addacc">${ICON.plus}${esc(w("다른 계정 추가", "Add another account"))}</button></div>`;
  const signIn = o.signIn === undefined ? "" : `<section><header><h2>${esc(t.signIn)}</h2><a class="btn${o.signIn.connected ? "" : " main"}" href="${esc(o.signIn.href)}">${esc(o.signIn.connected ? t.signInAgain : t.signInStart)}</a></header><p class="${o.signIn.connected ? "ok" : "mut"}">${esc(o.signIn.connected ? t.signInConnected : t.signInNone)}${o.signIn.detail ? `<span class="hint">${esc(o.signIn.detail)}</span>` : ""}</p>`
    + `<details><summary>${esc(w("제공처에 등록할 주소", "The address to register with the provider"))}</summary><div class="in2"><p class="hint">${esc(t.signInCallback)}</p><pre>${esc(o.signIn.callback)}</pre></div></details></section>`;
  const entry = o.pageEntry === undefined ? "" : `<label class="row"><div><b>${esc(w("브라우저가 페이지에 이 키를 입력하게 하기", "Let the browser type this key into a page"))}</b><span class="hint">${esc(w("내가 연 페이지에서 AI가 키를 보지 않고 입력합니다.", "On a page you opened; the AI does not see the key."))}</span></div><input class="sw" id="page_entry" type="checkbox" data-initial="${o.pageEntry}" data-on="${esc(t.pageEntrySaved)}" data-off="${esc(t.pageEntryOffSaved)}"${o.pageEntry ? " checked" : ""}></label><p id="pe_out" class="st" role="status"></p>`;
  const data = { connector: o.connector, saving: t.saving, saved: t.saved, failed: t.failed, retry: t.retry, unreachable: t.unreachable, show: t.show, hide: t.hide, chars: t.chars, ...(o.seal ? { seal: o.seal, nocrypto: t.noCrypto, sealfailed: t.sealFailed, ...(o.lanOnly ? { lanonly: t.lanOnly } : {}) } : {}) };
  const form = o.fields.length === 0 ? `<p>${esc(w("키 없이 바로 쓸 수 있습니다.", "It works without a key."))}</p>` : `<form id="f"${Object.entries(data).map(([k, v]) => ` data-${k}="${esc(v)}"`).join("")}><input type="hidden" id="profile" value="${esc(o.profile)}"><div class="fields">${o.fields.map(input).join("")}<div class="acts"><button type="submit" class="main">${esc(t.save)}</button></div><p id="out" class="st" role="status"></p><p class="hint">${esc(t.never)}</p></div>${entry ? `<div class="rows" style="margin-top:1.5rem">${entry}</div>` : ""}</form>`;
  const add = accounts ? dialog(f.lang, "addacc", w("다른 계정 추가", "Add another account"), `<form id="acc" class="fields"><label class="f">${esc(w("계정 이름", "Account name"))}<input name="profile" pattern="[A-Za-z0-9_\\-]+" required autocomplete="off" placeholder="second"><span class="hint">${esc(w("영문, 숫자, _, -. 다음 화면에서 비워 둔 칸은 기본 계정의 값을 씁니다.", "Letters, digits, _ and -. What you leave empty next is taken from the main account."))}</span></label><div class="foot"><button class="main">${esc(w("다음", "Next"))}</button></div></form>`) : "";
  const script = o.fields.length === 0 ? "" : `${o.seal ? sealScript() + "\n" : ""}${SCRIPT}\ndocument.getElementById("acc")?.addEventListener("submit", (e) => { e.preventDefault(); location.href = location.pathname + "?profile=" + encodeURIComponent(e.target.elements.profile.value.trim()); });`;
  return frame(f, name, `<div class="page slim">${top}${accounts}${signIn}${form}</div>${add}`, { script: DIALOG_SCRIPT + script });
}
