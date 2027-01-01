// The connected apps and PCs (design 2026-12-27-new-web): one row each, everything about one in its own box;
// connecting another has its own page.
import { BRAND } from "../../brand.js";
import { appName, esc, limitFields, LIMIT_SCRIPT, text, timeTag, type NodesView, type RemoteView } from "../pages.js";
import { appIcon, dialog, face, ICON, words, type Frame } from "./frame.js";
import { settingsPage, type Shell } from "./settings.js";

export const LIMIT_CSS = `fieldset.lim{display:grid;gap:1rem;min-width:0}fieldset.lim legend{padding:0;margin-bottom:.5rem;font-weight:600}fieldset.lim [data-list]{display:grid;gap:.5rem}fieldset.lim label:not(.seg label){font-weight:600}fieldset.lim textarea{font-weight:400;font-family:ui-monospace,Consolas,monospace;font-size:.875rem}.chips{display:flex;flex-wrap:wrap;gap:.5rem}.chips button{min-height:var(--ctl-s);padding:.125rem .75rem;font-size:.875rem;border-radius:99px}fieldset.lim+label{display:block;font-weight:600;margin-bottom:-.5rem}`;
const CSS = `${LIMIT_CSS}dialog form{display:grid;gap:1.25rem}dl.kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.25rem 1.25rem}dl.kv dt{color:var(--dim)}#codevalue{display:block;font-size:2rem;font-weight:700;letter-spacing:.12em;text-align:center;padding:.5rem 0}.addr{display:flex;gap:.5rem}.addr input{flex:1;min-width:0;font-family:ui-monospace,Consolas,monospace;font-size:.875rem}.row .off{color:var(--dim)}.ret{display:flex;align-items:center;justify-content:space-between;gap:.75rem;margin-top:.5rem}.ret span{min-width:0;overflow-wrap:anywhere}.ret button{flex:none}`;

const SCRIPT = `
const R = document.getElementById("r").dataset;
${LIMIT_SCRIPT}
for (const b of document.querySelectorAll("[data-copy]")) b.addEventListener("click", async () => {
  const i = document.getElementById(b.dataset.copy);
  try { await navigator.clipboard.writeText(i.value ?? i.textContent); say(R.copied); } catch { i.focus?.(); i.select?.(); say(R.copyfailed); }
});
for (const f of document.querySelectorAll("form[data-app]")) {
  const st = f.querySelector(".st"), was = JSON.stringify(limits(f)), bad = (e) => { st.className = "st bad"; st.textContent = R.failed + ": " + e; };
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { grant: f.dataset.app }, name = f.elements.name, days = f.elements.days, lim = limits(f);
    if (name && name.value.trim() && name.value.trim() !== name.defaultValue) body.name = name.value.trim();
    if (days?.value.trim()) body.days = Number(days.value);
    if (JSON.stringify(lim) !== was) Object.assign(body, lim);
    if (Object.keys(body).length === 1) { f.closest("dialog").close(); return; }
    const r = await post("/api/remote/token/edit", body); if (r.ok) location.reload(); else bad(r.error);
  });
  sure(f.querySelector("[data-cut]"), async () => { const r = await post("/api/remote/revoke", { grant: f.dataset.app }); if (r.ok) location.reload(); else bad(r.error); });
}
for (const b of document.querySelectorAll("[data-node]")) sure(b, async () => { const r = await post("/api/nodes/revoke", { id: b.dataset.node }); if (r.ok) location.reload(); else say(R.failed + ": " + r.error, true); });
for (const b of document.querySelectorAll("[data-allow]")) b.addEventListener("click", async () => {
  b.disabled = true; const r = await post("/api/remote/return", { allow: b.dataset.allow }), box = b.closest("dialog");
  if (!r.ok) { b.disabled = false; const st = box.querySelector(".st"); st.className = "st bad"; st.textContent = R.failed + ": " + r.error; return; }
  const done = box.querySelector("[data-done]"); box.querySelector("[data-ask]").style.display = "none"; done.hidden = false; box.querySelector("h2").textContent = done.dataset.done; box.addEventListener("close", () => location.reload());
});
for (const b of document.querySelectorAll("[data-unallow]")) sure(b, async () => { const r = await post("/api/remote/return", { remove: b.dataset.unallow }); if (r.ok) location.reload(); else say(R.failed + ": " + r.error, true); });
const all = document.getElementById("all"); if (all) sure(all, async () => { const r = await post("/api/remote/revoke", { all: true }); if (r.ok) location.reload(); else say(R.failed + ": " + r.error, true); });
document.getElementById("make")?.addEventListener("click", async (e) => {
  const r = await post("/api/nodes/pair-code", {}); if (!r.ok) { say(R.failed + ": " + r.error, true); return; }
  document.getElementById("codevalue").textContent = r.data.code; document.getElementById("codeexp").textContent = R.expires.replace("{n}", Math.round(r.data.expires_in_s / 60)); document.getElementById("code").hidden = false; e.target.hidden = true;
});
document.getElementById("newtoken")?.addEventListener("submit", async (e) => {
  e.preventDefault(); const f = e.target, r = await post("/api/remote/token", { name: f.elements.name.value.trim(), days: Number(f.elements.days.value), ...limits(f) });
  if (!r.ok) { say(R.failed + ": " + r.error, true); return; }
  document.getElementById("nttoken").value = r.data.token; document.getElementById("ntexp").textContent = R.issued.replace("{expires}", r.data.expires.slice(0, 10)); document.getElementById("ntout").hidden = false; f.hidden = true;
});
`;

const data = (f: Frame): string => {
  const t = text(f.lang);
  return Object.entries({ copied: t.copied, copyfailed: t.copyFailed, failed: t.notDone, issued: t.tokenIssued, expires: t.codeExpires }).map(([k, x]) => ` data-${k}="${esc(x)}"`).join("");
};
const trouble = (f: Frame, v: RemoteView, pcs?: NodesView): string => {
  const t = text(f.lang), down = [...new Set([v.store, ...(pcs ? [pcs.store] : [])].flatMap((x) => (x.available ? [] : [x.reason])))];
  return down.map((why) => `<p class="warn" role="alert">${esc(t.storeDown.replace("{why}", why))}</p>`).join("") + (v.restart_to_apply?.length ? `<p class="warn" role="alert">${esc(t.restartToApply.replace("{keys}", v.restart_to_apply.join(", ")))}</p>` : "")
    + (v.mcp_url === undefined ? `<div class="warn" role="alert"><p>${esc(t.noPublicUrl)}</p><p>${esc(t.howPublicUrl)}</p><pre>${esc(`server:\n  public_url: https://${BRAND.cli}.example.com`)}</pre></div>` : "");
};

export function connectionsPage(f: Frame, s: Shell, v: RemoteView, pcs: NodesView): string {
  const w = words(f.lang), t = text(f.lang), title = w("연결된 앱과 PC", "Apps and PCs");
  const limited = (l: RemoteView["apps"][number]["limits"]): string => (!l ? "" : l.deny === undefined ? w(`${l.allow.length}가지만 허용`, `only ${l.allow.length} allowed`) : l.deny.length ? w(`${l.deny.length}가지 막음`, `${l.deny.length} blocked`) : "");
  const app = (a: RemoteView["apps"][number]): { row: string; box: string } => {
    const n = appName(a.client), id = `app-${esc(a.id)}`, twin = v.apps.filter((x) => appName(x.client).name === n.name).length > 1, more = [a.personal ? t.personalToken : "", limited(a.limits)].filter(Boolean).map(esc).concat(a.expires ? [w(`${timeTag(a.expires, true)}까지`, `until ${timeTag(a.expires, true)}`)] : []).join(", ");
    const facts: Array<[string, string]> = [[t.lastUsed, timeTag(a.last_used)], [t.connectedAt, timeTag(a.created, true)], ...(a.expires ? [[t.expiresAt, timeTag(a.expires, true)] as [string, string]] : []), ...(n.id && n.id !== "personal" ? [[w("구분", "Id"), `<code>${esc(n.id)}</code>`] as [string, string]] : [])];
    return {
      row: `<button type="button" class="row" data-open="${id}">${a.icon ? appIcon(a.icon.member, a.icon.at) : face(n.name)}<div><b>${esc(n.name)}</b><span class="hint">${esc(t.lastUsed)} ${timeTag(a.last_used)}${more ? `, ${more}` : ""}${twin && n.id ? ` <code>${esc(n.id.slice(0, 24))}</code>` : ""}</span></div>${ICON.next}</button>`,
      box: dialog(f.lang, id, n.name, `<dl class="kv">${facts.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${x}</dd>`).join("")}</dl><form data-app="${esc(a.id)}">${a.personal ? `<label class="f">${esc(w("이름", "Name"))}<input name="name" maxlength="60" value="${esc(n.name)}"></label><label class="f">${esc(w("오늘부터 며칠 더 쓸지", "Days from today"))}<input name="days" type="number" min="1" max="3650" placeholder="${esc(w("그대로 두기", "Leave as it is"))}"></label>` : ""}${limitFields(f.lang, esc(a.id), a.limits)}`
        + `<p class="st" role="status"></p><div class="foot"><button type="button" class="no" data-cut data-sure="${esc(w("한 번 더 누르면 끊깁니다", "Press again to disconnect"))}">${esc(w("연결 끊기", "Disconnect"))}</button><button class="main">${esc(t.save)}</button></div></form>`),
    };
  };
  const pc = (n: NodesView["nodes"][number]): { row: string; box: string } => {
    const id = `pc-${esc(n.id)}`, facts: Array<[string, string]> = [[t.nodeSignal, n.last_signal ? timeTag(n.last_signal) : esc(t.nodeNever)], [t.nodePaired, timeTag(n.paired, true)], [t.nodeVersion, esc(n.version)]];
    const through = n.programs.length === 0 ? "" : `<h3>${esc(w("이 PC를 거쳐 쓰는 프로그램", "Programs that use this PC's connection"))}</h3><div class="rows">${n.programs.map((p) => `<div class="row"><div><b>${esc(appName(p.name).name)}</b><span class="hint">${esc(t.lastUsed)} ${timeTag(p.last)}</span></div></div>`).join("")}</div>`
      + `<p class="mut">${esc(w("프로그램이 스스로 밝힌 이름입니다. 이 PC의 연결을 함께 쓰므로 하나씩 승인하거나 끊을 수 없습니다. 그러려면 '앱 연결하기'로 홈서버에 바로 연결하세요.", "The names are what the programs call themselves. They share this PC's connection, so one cannot be approved or disconnected on its own. For that, connect it to the home server itself with Connect an app."))}</p>`;
    return {
      row: `<button type="button" class="row" data-open="${id}">${face(n.name, true)}<div><b>${esc(n.name)}</b><span class="hint">${n.connected ? `<span class="on">${esc(t.nodeOn)}</span>` : `${esc(t.nodeOff)}${n.last_signal ? `, ${esc(t.nodeSignal)} ${timeTag(n.last_signal)}` : ""}`}${n.programs.length ? `, ${esc(w(`프로그램 ${n.programs.length}개가 거쳐 씀`, n.programs.length === 1 ? "1 program uses it" : `${n.programs.length} programs use it`))}` : ""}</span></div>${ICON.next}</button>`,
      box: dialog(f.lang, id, n.name, `<dl class="kv">${facts.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${x}</dd>`).join("")}</dl>${through}<p class="mut">${esc(t.nodeHint)}</p><div class="foot"><button type="button" class="no" data-node="${esc(n.id)}" data-sure="${esc(w("한 번 더 누르면 끊깁니다", "Press again to disconnect"))}">${esc(w("연결 끊기", "Disconnect"))}</button></div>`),
    };
  };
  // An app that was turned away a moment ago. Anyone can send one, so the host is what counts, never the name.
  const waiting = (r: RemoteView["refused_returns"][number], i: number): { row: string; box: string } => {
    const id = `ret-${i}`, says = r.name ?? w("이름 없음", "No name");
    return {
      row: `<button type="button" class="row" data-open="${id}">${face(r.host)}<div><b>${esc(r.host)}</b><span class="hint">${esc(says)}, ${timeTag(r.at)}</span></div>${ICON.next}</button>`,
      box: dialog(f.lang, id, w("이 주소를 허용할까요?", "Allow this address?"), `<div data-ask style="display:grid;gap:1.25rem"><dl class="kv"><dt>${esc(w("사이트", "Site"))}</dt><dd><b>${esc(r.host)}</b></dd><dt>${esc(w("전체 주소", "Full address"))}</dt><dd style="overflow-wrap:anywhere"><code>${esc(r.uri)}</code></dd><dt>${esc(w("앱이 밝힌 이름", "Name it gives"))}</dt><dd>${esc(says)}</dd></dl>`
        + `<p>${esc(w("방금 연결하려던 앱의 사이트가 맞을 때만 허용하세요. 로그인을 마치면 이 주소로 연결 권한을 보냅니다. 앱의 연결은 그때 따로 승인합니다.", "Allow it only when this is the site of the app you have just tried to connect. After a sign-in, access is sent to this address. You still approve the app itself then."))}</p><p class="st" role="status"></p><div class="foot"><button type="button" class="main" data-allow="${esc(r.uri)}">${esc(w("허용", "Allow"))}</button></div></div>`
        + `<p data-done="${esc(w("허용했습니다", "Allowed"))}" role="status" hidden>${esc(w("앱으로 돌아가 연결을 다시 누르세요.", "Go back to the app and connect again."))}</p>`),
    };
  };
  const apps = v.apps.map(app), nodes = pcs.nodes.map(pc), turned = v.refused_returns.map(waiting);
  const set: Array<[string, string]> = [
    ...(v.public_url === undefined ? [] : [[w("공개 주소", "Public address"), `<code>${esc(v.public_url)}</code>`] as [string, string]]), [w("내부망 주소", "Home network addresses"), v.lan_hosts.length ? v.lan_hosts.map((h) => `<code>${esc(h)}</code>`).join(" ") : esc(w("없음", "None"))],
    [w("키 입력", "Key entry"), esc(v.secret_entry === "lan_only" ? t.se_lan_only : t.se_any)], [t.lifetimes, `${esc(t.accessLife.replace("{n}", String(v.token_lifetimes.access_s)))}<br>${esc(t.refreshLife.replace("{n}", String(v.token_lifetimes.refresh_days)))}`],
    [w("로그인 뒤 돌아가는 주소", "Return addresses"), `${esc(t.redirectsBuiltIn)}${v.extra_redirects.map((r) => `<div class="ret"><span><code>${esc(r.uri)}</code>${r.usable ? "" : ` <span class="bad">${esc(t.redirectUnusable)}</span>`}</span><button type="button" class="no" data-unallow="${esc(r.uri)}" data-sure="${esc(w("한 번 더 누르면 뺍니다", "Press again to remove"))}">${esc(w("빼기", "Remove"))}</button></div>`).join("")}`],
  ];
  const body = `<header class="top"><h1>${esc(title)}</h1></header>${trouble(f, v, pcs)}<div id="r" style="display:grid;gap:2.5rem"${data(f)}>`
    + (turned.length ? `<section><header><h2>${esc(w("허용을 기다리는 앱", "Apps waiting to be allowed"))}</h2></header><p class="mut">${esc(w("처음 보는 주소라 연결을 막았습니다. 1시간 뒤 목록에서 사라집니다.", "They were turned away because their address is new here. They leave this list after an hour."))}</p><div class="rows">${turned.map((x) => x.row).join("")}</div></section>` : "")
    + `<section><header><h2>${esc(w("앱", "Apps"))}</h2>${v.mcp_url === undefined ? "" : `<a class="btn${apps.length ? "" : " main"}" href="/remote/add">${ICON.plus}${esc(w("앱 연결하기", "Connect an app"))}</a>`}</header>${apps.length ? `<div class="rows">${apps.map((a) => a.row).join("")}</div>` : `<p class="mut">${esc(w("claude.ai나 휴대폰 앱을 연결하면 어디서든 같은 키와 도구를 씁니다.", "Connect claude.ai or a phone app and it uses the same keys and tools from anywhere."))}</p>`}</section>`
    + `<section id="pcs"><header><h2>PC</h2><button type="button" data-open="addpc"${pcs.store.available ? "" : " disabled"}>${ICON.plus}${esc(w("PC 연결하기", "Connect a PC"))}</button></header>${nodes.length ? `<div class="rows">${nodes.map((n) => n.row).join("")}</div>` : `<p class="mut">${esc(w("PC를 연결하면 그 PC의 브라우저와 파일을 어디서든 쓸 수 있습니다.", "Connect a PC and its browser and files can be used from anywhere."))}</p>`}</section>`
    + `<div class="folds"><details><summary>${esc(w("홈서버 주소와 토큰 설정", "Addresses and token settings"))}</summary><div class="in2"><dl class="kv" style="grid-template-columns:1fr;gap:.125rem">${set.map(([k, x]) => `<dt>${esc(k)}</dt><dd style="margin-bottom:.75rem">${x}</dd>`).join("")}</dl><p class="hint">${esc(t.readOnly)}</p></div></details>`
    + (apps.length ? `<details><summary>${esc(t.disconnectAll)}</summary><div class="in2"><p class="mut">${esc(w("모든 앱이 끊깁니다. 앱마다 다시 로그인하고 승인해야 합니다. PC는 그대로 둡니다.", "Every app is disconnected and has to sign in and be approved again. PCs stay."))}</p><div class="acts"><button type="button" class="no" id="all" data-sure="${esc(w("한 번 더 누르면 모두 끊깁니다", "Press again to disconnect all"))}">${esc(t.disconnectAll)}</button></div></div></details>` : "") + `</div></div>`
    + turned.map((x) => x.box).join("") + apps.map((a) => a.box).join("") + nodes.map((n) => n.box).join("")
    + dialog(f.lang, "addpc", w("PC 연결하기", "Connect a PC"), `<ol class="dots"><li>${esc(w(`연결할 PC에 ${BRAND.product}을 설치하고 아래 명령을 실행합니다.`, `Install ${BRAND.product} on that PC and run this there.`))}<pre style="margin-top:.5rem">${esc(`${BRAND.cli} attach ${v.public_url ?? "<address>"}`)}</pre></li><li>${esc(w("PC가 코드를 물으면 아래 코드를 넣습니다.", "Enter this code when it asks."))}</li></ol><div id="code" class="panel" hidden><strong class="mono" id="codevalue"></strong><p class="mut" id="codeexp"></p></div><div class="acts"><button type="button" class="main" id="make">${esc(w("코드 만들기", "Make a code"))}</button></div>`);
  return settingsPage(f, s, "remote", title, body, { css: CSS, script: SCRIPT });
}

/** /remote/add: the address, how each kind of app takes it, and a fixed token for one that cannot sign in. */
export function connectPage(f: Frame, s: Shell, v: RemoteView): string {
  const w = words(f.lang), t = text(f.lang), title = w("앱 연결하기", "Connect an app"), url = v.mcp_url ?? "";
  const copy = (id: string, value: string): string => `<div class="addr"><input id="${id}" readonly value="${esc(value)}" spellcheck="false" aria-label="${esc(w("복사할 글", "Text to copy"))}"><button type="button" data-copy="${id}">${ICON.copy}${esc(t.copy)}</button></div>`;
  const way = (name: string, inner: string, open = false): string => `<details name="way"${open ? " open" : ""}><summary>${esc(name)}</summary><div class="in2">${inner}</div></details>`;
  const body = `<a class="up" style="display:inline-flex" href="/remote">${ICON.back}${esc(w("연결된 앱과 PC", "Apps and PCs"))}</a><header class="top"><h1>${esc(title)}</h1></header>${trouble(f, v)}<div id="r" style="display:grid;gap:2.5rem"${data(f)}>`
    + (v.mcp_url === undefined ? "" : `<section><h2>${esc(w("이 주소를 앱에 넣으세요", "Give the app this address"))}</h2>${copy("addr", url)}</section><section><h2>${esc(w("앱별 방법", "How, by app"))}</h2><div class="folds">`
      + way(w("claude.ai, 휴대폰의 Claude 앱", "claude.ai and the Claude phone app"), `<ol class="dots"><li>${esc(w("설정의 커넥터에서 사용자 지정 커넥터를 추가합니다.", "In its settings, add a custom connector."))}</li><li>${esc(w("위 주소를 넣고 연결을 누릅니다.", "Paste the address above and connect."))}</li><li>${esc(w("이 화면이 열리면 승인합니다.", "Approve it when this site opens."))}</li></ol>`, true)
      + way(w("다른 컴퓨터의 Claude Code", "Claude Code on another computer"), `<p>${esc(w("실행한 뒤 /mcp에서 로그인합니다.", "Run this, then sign in under /mcp."))}</p>${copy("c1", `claude mcp add --transport http ${BRAND.cli} ${url}`)}`)
      + way(w("다른 컴퓨터의 Codex", "Codex on another computer"), `<p>${esc(w("실행하면 로그인 화면이 열립니다.", "Run this; the sign-in opens."))}</p>${copy("c2", `codex mcp add ${BRAND.cli} --url ${url}`)}`)
      + way(w("이 PC의 앱", "Apps on this PC"), `<p>${esc(w("설치할 때 이미 연결됐습니다.", "They were connected when Sonbal was installed."))}</p>`)
      + (v.store.available ? way(w("로그인할 수 없는 앱 (고정 토큰)", "An app that cannot sign in (fixed token)"), `<p class="mut">${esc(w("주소와 토큰을 직접 넣는 앱에 씁니다. 앱마다 따로 만들면 하나만 끊을 수 있습니다.", "For an app that takes an address and a token. One token an app lets you end just that one."))}</p><form id="newtoken" class="fields"><label class="f">${esc(t.personalName)}<input name="name" maxlength="60" required></label><label class="f">${esc(w("며칠 동안 쓸지", "Valid for (days)"))}<input name="days" type="number" min="1" max="3650" value="365" required></label>${limitFields(f.lang, "new")}<div class="acts"><button class="main">${esc(w("토큰 만들기", "Make a token"))}</button></div></form>`
        + `<div id="ntout" class="panel" hidden><h3>${esc(w("지금 한 번만 보입니다", "Shown only this once"))}</h3>${copy("nttoken", "")}<p class="hint" id="ntexp"></p><p class="hint">${esc(t.personalUse)}</p><pre>${esc(`POST ${url}\nAuthorization: Bearer <token>`)}</pre></div>`) : "") + `</div></section>`) + `</div>`;
  return settingsPage(f, s, "remote", title, body, { css: CSS, script: SCRIPT });
}
