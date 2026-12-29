// To do: everything that waits for the user in one place, then what happened (design 2026-12-27-new-web).
// The cards keep the ids and data that APPROVAL_SCRIPT and PLUGINS_SCRIPT read.
import type { Notice } from "../../core/notices.js";
import { amountText, APPROVAL_SCRIPT, esc, ICON_V, label, PLUGINS_SCRIPT, resultText, text, timeTag, type ApprovalRow, type ConnectorRow, type PluginRow } from "../pages.js";
import { face, frame, ICON, words, type Frame } from "./frame.js";
import { stateOf } from "./services.js";

const CSS = `
#q{display:grid;gap:1rem}#q:empty{display:none}.ask{display:grid;gap:1rem;padding:1.5rem 1.5rem;background:var(--pane);border-radius:24px}.ask .who{display:flex;align-items:center;gap:.5rem;color:var(--dim)}.ask .who .face{width:2rem;height:2rem;font-size:.75rem}.ask .who span:last-child{margin-left:auto;font-variant-numeric:tabular-nums}.ask h2{font-size:1.25rem;line-height:1.4}.ask .amt{font-size:1.75rem;font-weight:700}.ask .acts button{min-height:2.75rem;padding-inline:1.5rem}
.ask dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.25rem 1.25rem}.ask dt{color:var(--dim)}.ask details>summary{min-height:var(--ctl-s);justify-content:flex-start;padding:0;color:var(--dim);font-weight:500}.ask details>.in2{padding:.75rem 0 0}
#new{position:sticky;top:1rem;z-index:2;justify-self:center;color:var(--bg);background:var(--blue);border-radius:99px}.log{display:grid;gap:.25rem}.log li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.125rem 1.25rem;padding:.75rem 0}.log time{color:var(--dim);font-size:.875rem}.log .hint{grid-column:1/-1}ul.log{list-style:none;padding:0;margin:0}
`;

export interface InboxView {
  pending: ApprovalRow[]; history: ApprovalRow[]; notices: Notice[]; rows: ConnectorRow[]; plugins: PluginRow[];
  grants: Array<{ key: string; id: string; connector: string; origin: string }>; /** Browser extensions that wait to be accepted. */ extensions: number;
  /** A newer Sonbal. */ update?: { version: string; current: string; url: string };
}

export function inboxPage(f: Frame, o: InboxView): string {
  const { lang } = f, w = words(lang), t = text(lang);
  const siteOf = (a: ApprovalRow): string | undefined => (a.tool === "browser_login" ? a.details?.find((d) => d.name === "site")?.value : undefined);
  const asks = (a: ApprovalRow, past = false): string => {
    const site = siteOf(a), press = a.tool === "click" ? /^Press "(.*)" on (\S+) \(filter rule "(.*)"\)$/s.exec(a.summary) : null;   // filter/actions.ts
    if (press !== null) return t.pressAsk.replace(/\{(name|site|rule)\}/g, (_, k: string) => press[k === "name" ? 1 : k === "site" ? 2 : 3]!);
    return site === undefined ? a.summary : past ? w(`${site}에 로그인`, `Sign in to ${site}`) : t.signInAsk.replace("{site}", site);
  };
  const card = (a: ApprovalRow): string => {
    const signIn = siteOf(a) !== undefined, amount = amountText(lang, a.amount), who = a.session.client || w("AI", "An AI"), left = a.left_s ?? 0;
    const b = (d: string, name: string, cls = "", more = ""): string => `<button type="button"${cls ? ` class="${cls}"` : ""} data-decision="${d}"${more}>${esc(name)}</button>`;
    const list = (l: Array<[string, string]>): string => `<dl>${l.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;
    // What an approval sends stands in the open: the owner decides on it. A sign-in's site is in its question already.
    const sent: Array<[string, string]> = [...(a.details ?? []).map((d): [string, string] => [esc(d.name), esc(d.value)]), [esc(t.connector), esc(a.connector)]];
    return `<article class="ask" id="${esc(a.id)}" data-approval="${esc(a.id)}"${signIn ? ' data-signin="1"' : ""}><p class="who">${face(who)}<span>${esc(w(`${who}의 요청`, `${who} asks`))}</span><span><span data-left="${left}">${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}</span> ${esc(w("남음", "left"))}</span></p><h2>${esc(asks(a))}</h2>${amount ? `<p class="amt">${esc(amount)}</p>` : ""}`
      + (signIn ? `<p class="mut">${esc(w("비밀번호는 AI에게 보이지 않습니다.", "The AI does not see the password."))}</p>` : list(sent)) + (a.possible_duplicate ? `<p class="warn">${esc(t.dupHint)}</p>` : "")
      + (f.full ? `<div class="acts">${signIn ? b("approve", t.signInOnce, "main") + b("approve", t.signInAlways, "", ' data-always="1"') : b("approve", t.approve, "main")}${b("reject", t.reject, "no")}</div>` : "")
      + `<p class="st" role="status"></p><details><summary>${esc(w("자세히", "Details"))}</summary><div class="in2">${list([[esc(t.created), timeTag(a.created)], [esc(w("번호", "Id")), `<code>${esc(a.id)}</code>`]])}</div></details></article>`;
  };
  const row = (name: string, hint: string, acts: string): string => `<div class="row stack">${face(name, true)}<div><b>${esc(name)}</b><span class="hint">${esc(hint)}</span></div><div class="end">${acts}</div></div>`;
  const go = (href: string, name: string, hint: string): string => `<a class="row" href="${esc(href)}">${face(name, true)}<div><b>${esc(name)}</b><span class="hint">${esc(hint)}</span></div>${ICON.next}</a>`;
  const others = [
    ...(o.update ? [`<a class="row" href="${esc(o.update.url)}" target="_blank" rel="noopener noreferrer"><img class="face sq" src="/apple-touch-icon.png${ICON_V}" alt=""><div><b>${esc(w(`Sonbal 새 버전 ${o.update.version}`, `Sonbal ${o.update.version} is out`))}</b><span class="hint">${esc(w(`지금은 ${o.update.current}입니다. `, `This one is ${o.update.current}. `) + (f.hub ? w("눌러서 바뀐 점을 보고, 홈서버를 먼저 업데이트하세요.", "Press to see what changed. Update the hub first, then the PCs.") : w("눌러서 바뀐 점을 봅니다. 설치 명령을 다시 실행하면 업데이트됩니다.", "Press to see what changed. To update, run the install command again.")))}</span></div>${ICON.next}</a>`] : []),
    ...o.grants.map((g) => row(g.id, (g.origin === "raw" ? w(`${g.connector}에서 이 키를 직접 읽으려고 합니다.`, `${g.connector} wants to read this key itself.`) : w(`${g.connector}에서 이 키를 ${g.origin}에 처음 보내려고 합니다.`, `${g.connector} wants to send this key to ${g.origin} for the first time.`)), `<button type="button" class="no" data-grant="${esc(g.key)}" data-allow="0">${esc(w("거절", "Refuse"))}</button><button type="button" class="main" data-grant="${esc(g.key)}" data-allow="1">${esc(t.grantAllow)}</button>`)),
    ...o.plugins.filter((p) => p.waits).map((p) => row(p.label, w("다른 사람이 만든 페이지 읽기 플러그인입니다. 직접 설치한 것만 켜세요.", "A page reader someone else made. Switch it on only if you installed it."), `<button type="button" class="main" data-plugin="${esc(p.id)}">${esc(w("켜기", "Switch on"))}</button>`)),
    ...o.rows.filter((r) => r.mcp?.waits).map((r) => row(r.title, w("새로 추가된 MCP 서버입니다. 확인하면 AI가 쓸 수 있습니다.", "A new MCP server. The AI can use it once you say yes."), `<button type="button" class="main" data-mcp="${esc(r.id)}">${esc(w("사용", "Use it"))}</button>`)),
    ...(o.extensions ? [go(`/browser`, w("브라우저 확장", "Browser extension"), w("새로 연결된 확장이 수락을 기다립니다.", "A new one waits to be accepted."))] : []),
    ...o.rows.flatMap((r) => { const s = stateOf(r), why = s.expired ? w(`키가 ${s.expired}에 만료됐습니다.`, `Its key expired on ${s.expired}.`) : s.soon ? w(`키가 ${s.soon.days}일 뒤 만료됩니다.`, `Its key expires in ${s.soon.days} days.`) : s.half ? w("키를 더 넣어야 쓸 수 있습니다.", "It needs the rest of its keys.") : ""; return why ? [go(`/secrets/${encodeURIComponent(r.id)}`, r.title, why)] : []; }),
  ];
  const dict = { sending: t.sending, notdone: t.notDone, unreachable: t.unreachable, fresh: t.fresh, gone: t.gone, audit: t.audit, s_pending: t.s_pending, s_approved: t.s_approved, s_rejected: t.s_rejected, s_expired: t.s_expired, s_executed: t.s_executed, s_failed: t.s_failed, signin: t.signInAllowed };
  const past = o.history.map((a) => {
    const said = [a.status === "executed" && siteOf(a) !== undefined ? t.signInAllowed : label(lang, "s_", a.status), a.decided ? label(lang, "by_", a.decided.by) : ""].filter(Boolean).join(", "), why = resultText(lang, { ...a, ...(a.result ? { result: { ...a.result, audit_id: undefined } } : {}) } as ApprovalRow);
    return `<li><span>${esc(asks(a, true))}</span>${timeTag(a.created)}<span class="hint">${a.status === "failed" ? `<span class="bad">${esc(said)}</span>` : esc(said)}${why ? `. ${esc(why)}` : ""}</span></li>`;
  });
  // The first few; the rest behind "show more".
  const list = (items: string[], n: number): string => `<ul class="log">${items.slice(0, n).join("")}</ul>${items.length > n ? `<details><summary>${esc(w(`${items.length - n}개 더 보기`, `Show ${items.length - n} more`))}</summary><ul class="log">${items.slice(n).join("")}</ul></details>` : ""}`;
  const quiet = o.pending.length + others.length === 0;
  const body = `<div class="page"><header class="top"><h1>${esc(w("확인", "To do"))}</h1></header>${f.full ? "" : `<p class="warn" role="alert">${esc(t.keysOnly)}</p>`}<button type="button" id="new" hidden></button>`
    + (quiet ? `<div class="empty"><img src="/apple-touch-icon.png${ICON_V}" alt="" width="88" height="88"><b>${esc(w("확인할 것이 없습니다", "Nothing waits for you"))}</b><span>${esc(w("AI가 주문이나 이체, 로그인을 하기 전에 여기서 묻습니다.", "Before an AI places an order, moves money or signs in, it asks here."))}</span><a class="btn" href="/settings/trades">${esc(t.howAsked)}</a></div>` : "")
    + `<div id="q"${Object.entries(dict).map(([k, v]) => ` data-${k}="${esc(v)}"`).join("")}>${o.pending.map(card).join("")}</div>`
    + (others.length ? `<section>${o.pending.length ? `<h2>${esc(w("그 밖에 확인할 것", "Also waiting"))}</h2>` : ""}<div class="rows">${others.join("")}</div><p id="pl-out" class="st" role="status" data-failed="${esc(t.pluginFailed)}"></p></section>` : "")
    + (past.length ? `<section><h2>${esc(t.history)}</h2>${list(past, 5)}</section>` : "")
    + (o.notices.length ? `<section><h2>${esc(t.notices)}</h2>${list(o.notices.map((n) => `<li><span>${esc(n.message)}</span>${timeTag(n.ts)}</li>`), 5)}</section>` : "") + `</div>`;
  return frame(f, w("확인", "To do"), body, { css: CSS, script: APPROVAL_SCRIPT + PLUGINS_SCRIPT });
}
