// The admin page's Browser control panel (design 5: 6.5 the pop-up list, 6.8 reloading the extension, 9.3 quiet sites,
// 9.4 the user's limits, 10.1 the hub's bindings). On a PC it is a section of /browser under the extension; a hub, which
// has no extension of its own, shows it as its /browser page. The only setting it changes is browser.quiet_sites; the
// user-only limits are shown, and stay a config.yaml matter.
import { BRAND } from "../brand.js";
import { hasScreen } from "../core/screen.js";
import type { Core } from "../core/index.js";
import { SonbalError } from "../core/types.js";
import { configTool } from "../mcp/tools/config.js";
import type { BackendRef } from "../server/browser-route.js";
import { single, type Lang } from "./pages.js";
import { isRecord } from "../core/util.js";

/** A refusal with the HTTP status the admin server answers it with. */
export class BrowserControlError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface BrowserControlView {
  mode: "local" | "hub";
  /** The user's own browser may be here (a PC, a hub with a screen): its extension's actions are offered. */
  own: boolean;
  /** Local: the CDP gate runs (core.control). Hub: it routes browser sessions (core.hubBrowsers). */
  running: boolean;
  sessions: Array<{ id: string; name: string; client: string; backend: string; tabs?: number; idle_s?: number }>;
  /** Hub: the names `browser_tabs use_node` takes now. */
  usable?: string[];
  /** Local: the sites Sonbal allowed pop-ups on, per browser id (6.5). */
  popups: Record<string, string[]>;
  quiet_sites: string[];
  limits: { block_admin: boolean; run_permissions: string; upload_dirs: string[]; check_origin: boolean; file_urls: string; cert_pass: string; popups: string };
}

const backendText = (ref: BackendRef): string => (ref.kind === "hub" ? HUB_BROWSER : `${ref.name} (attached PC)`);

export function browserControlView(core: Core, hub: boolean): BrowserControlView {
  const b = core.config.get().browser;
  const limits = {
    block_admin: b.block_admin, run_permissions: b.run.permissions, upload_dirs: [...b.upload_dirs], check_origin: b.secrets.check_origin,
    file_urls: b.file_urls, cert_pass: b.cert_pass, popups: b.popups,
  };
  const now = core.clock.now();
  if (hub) {
    const hb = core.hubBrowsers;
    return {
      mode: "hub", own: hasScreen(), running: hb !== undefined,
      sessions: (hb?.list() ?? []).map((x) => ({ id: x.id, name: x.session, client: x.client, backend: backendText(x.backend), idle_s: x.idle_s })),
      usable: hb?.usableNames() ?? [], popups: core.control?.sessions.popupSites() ?? {}, quiet_sites: [...b.quiet_sites], limits,
    };
  }
  const c = core.control;
  return {
    mode: "local", own: true, running: c !== undefined,
    sessions: (c?.sessions.list() ?? []).map((s) => {
      const idle = s.idleSince();
      return { id: s.id, name: s.key.name, client: s.key.client, backend: s.backend.label, tabs: s.ownedTabs().length, ...(idle !== undefined ? { idle_s: Math.max(0, Math.floor((now - idle) / 1000)) } : {}) };
    }),
    popups: c?.sessions.popupSites() ?? {}, quiet_sites: [...b.quiet_sites], limits,
  };
}

/**
 * POST /api/browser-control {action, id?, sites?}. PC: `end` (a session), `popups_reset` (6.5, J6), `reload_extension`
 * (6.8, never forced). Hub: `release` (a binding; the PC's session ends there after 30 minutes without a call, a session
 * in the hub's own browser ends now). Both: `quiet_sites` (writes browser.quiet_sites to config.yaml). Answers what was
 * done, for the audit record the caller writes.
 */
export async function changeBrowserControl(core: Core, hub: boolean, body: unknown): Promise<string> {
  const b = isRecord(body) ? body : {};
  const action = b.action;
  const id = typeof b.id === "string" ? b.id : undefined;
  const pcOnly = ["end", "popups_reset", "reload_extension"];
  if (hub && !hasScreen() && typeof action === "string" && pcOnly.includes(action)) throw new BrowserControlError(400, `${action} is done on the PC whose browser it is, on that PC's admin page; nothing was changed.`);
  if (!hub && action === "release") throw new BrowserControlError(400, "release is a hub's action (a hub session's binding); end a session here instead.");
  switch (action) {
    case "quiet_sites": return saveQuietSites(core, b.sites);
    case "release": {
      const hb = core.hubBrowsers;
      if (hb === undefined) throw new BrowserControlError(409, "This hub routes no browser sessions; nothing was released.");
      const was = id === undefined ? undefined : hb.releaseId(id);
      if (was === undefined) throw new BrowserControlError(404, "No bound session has that id (it was released or went idle); nothing was changed.");
      if (was.ref.kind === "hub") await core.control?.sessions.get(was.key)?.end();
      return was.ref.kind === "hub"
        ? `released the browser binding of the hub session ${was.key.name} and ended its session in the hub's own browser`
        : `released the browser binding of the hub session ${was.key.name} (${backendText(was.ref)}); its session on that PC ends there after 30 minutes without a call`;
    }
    case "end": case "popups_reset": case "reload_extension": {
      const c = core.control;
      if (c === undefined) throw new BrowserControlError(409, `Browser control is not running on this ${BRAND.product} (the CDP gate did not start); nothing was changed.`);
      if (action === "end") {
        const s = c.sessions.list().find((x) => x.id === id);
        if (s === undefined) throw new BrowserControlError(404, "No browser session has that id (it ended); nothing was changed.");
        await s.end();
        return `ended the browser session ${s.key.name} of ${s.key.client}`;
      }
      try {
        if (action === "popups_reset") {
          const r = await c.sessions.resetPopups();
          return `gave the pop-up permission back for ${r.sites} site(s): ${r.now} browser(s) now, ${r.pending} when they next connect`;
        }
        const r = await c.sessions.restart({ extension: true });
        return `reloaded the browser extension (${r.extension?.told ?? 0} told, ${r.extension?.reconnected ?? 0} connected again)`;
      } catch (e) {
        if (e instanceof SonbalError) throw new BrowserControlError(409, e.message);
        throw e;
      }
    }
    default:
      throw new BrowserControlError(400, `action must be one of ${hub ? '"release", "quiet_sites"' : '"end", "popups_reset", "reload_extension", "quiet_sites"'}.`);
  }
}

/**
 * Writes browser.quiet_sites through the config tool itself, so its lock check, user-only list and validation apply as
 * they do to a chat; a refused or bad value leaves the file as it was.
 */
async function saveQuietSites(core: Core, sites: unknown): Promise<string> {
  if (!Array.isArray(sites) || !sites.every((x) => typeof x === "string")) throw new BrowserControlError(400, 'Send {"action": "quiet_sites", "sites": ["example.com", "*.example.com"]}.');
  const list = (sites as string[]).map((x) => x.trim()).filter((x) => x !== "");
  const env = await configTool(core).handler({ action: "set", key: "browser.quiet_sites", value: list }, undefined as never);
  if (!env.ok) throw new BrowserControlError(env.cause === "blocked_by_policy" ? 403 : 400, typeof env.error === "string" ? env.error : "config.yaml was not changed");
  return `set browser.quiet_sites to ${list.length > 0 ? list.join(", ") : "nothing"}`;
}

// ---- the page --------------------------------------------------------------------------------------------------------

export const BROWSER_TEXT = {
  en: {
    title: "Browser control",
    off: `Browser control is not running on this ${BRAND.product} (the CDP gate did not start).`,
    offHub: "This hub routes no browser sessions.",
    own: "Your browser", sessions: "Sessions", noSessions: "No browser session is open.", tabs: "tabs", idle: "last used", now: "just now", min: " min ago", h: " h ago", hubOwn: "the hub's own browser", pc: "PC", end: "End", release: "Release",
    usable: "Browsers an app can choose", noneUsable: "none now",
    popups: "Pop-ups allowed by browser control", popupsHint: "You see these pop-ups too when you visit the site yourself. Taking it back leaves it to Chrome's own setting.",
    popupsReset: "Take back",
    reload: "Reload the extension", again: "Reload", reloadHint: "Refused while a session is at work. To force it: ",
    quiet: "Quiet sites", quietHint: "For sites that notice automation and refuse it: nothing is attached to their pages. One per line, such as example.com or *.example.com.",
    save: "Save", limits: "Limits you set under What an AI may do", limitsHint: "The config tool and the chat cannot change these. A browser control tool that opens this page can, through your admin sign-in, unless \"Drive Sonbal's settings pages\" is set to Block there.",
    keysOnly: `This page was opened from a link an assistant was given, so it cannot change browser control. Run \`${BRAND.cli} open\` to change it.`,
    working: "Working...", failed: "Not done", unreachable: "no answer",
  },
  ko: {
    title: "브라우저 제어",
    off: `이 ${BRAND.product}에서는 브라우저 제어가 돌고 있지 않습니다(CDP 문이 시작되지 않음).`,
    offHub: "이 홈서버는 브라우저 세션을 보내지 않습니다.",
    sessions: "지금 하는 작업", noSessions: "브라우저를 쓰는 작업이 없습니다.", own: "내 브라우저", tabs: "탭", idle: "마지막 사용", now: "방금", min: "분 전", h: "시간 전", hubOwn: "홈서버 자신의 브라우저", pc: "PC", end: "끝내기", release: "풀기",
    usable: "앱이 고를 수 있는 브라우저", noneUsable: "지금은 없음",
    popups: "브라우저 제어가 허용한 팝업", popupsHint: "내가 그 사이트를 직접 볼 때도 팝업이 열립니다. 되돌리면 Chrome의 원래 설정을 따릅니다.",
    popupsReset: "되돌리기",
    reload: "확장 다시 불러오기", again: "다시 불러오기", reloadHint: "작업이 도는 동안에는 되지 않습니다. 강제로 하려면: ",
    quiet: "조용히 다룰 사이트", quietHint: "자동 조작을 알아채고 막는 사이트를 적으세요. 그 페이지에는 조작 도구를 붙이지 않습니다. 한 줄에 하나씩 example.com이나 *.example.com처럼 적습니다.",
    save: "저장", limits: "AI에게 허용할 일에서 정한 제한", limitsHint: "config 도구와 대화로는 바꿀 수 없습니다. 이 페이지를 연 브라우저 제어 도구는 관리 화면 로그인으로 바꿀 수 있습니다. 막으려면 허용 화면에서 \"Sonbal 설정 페이지 조작\"을 \"막기\"로 바꾸세요.",
    keysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 브라우저 제어를 바꿀 수 없습니다. \`${BRAND.cli} open\`을 실행해 여세요.`,
    working: "처리 중...", failed: "하지 못함", unreachable: "응답 없음",
  },
} as const;

// Posts each change as JSON to /api/browser-control (like every admin write) and reloads on success.
const SCRIPT = `
{
  const B = document.getElementById("bc");
  const D = B.dataset;
  async function bcPost(body, st) {
    st.className = "st mut"; st.textContent = D.working;
    try {
      const r = await fetch("/api/browser-control", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { location.reload(); return; }
      st.className = "st bad"; st.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status));
    } catch (err) { st.className = "st bad"; st.textContent = D.failed + ": " + D.unreachable; }
  }
  for (const b of B.querySelectorAll("button[data-act]")) b.addEventListener("click", () => {
    const box = b.closest("[data-row]"), st = box.querySelector(".st");
    const body = { action: b.dataset.act };
    if (box.dataset.id) body.id = box.dataset.id;
    if (b.dataset.act === "quiet_sites") body.sites = box.querySelector("textarea[name=quiet_sites]").value.split(/\\r?\\n/);
    b.disabled = true;
    bcPost(body, st).finally(() => { b.disabled = false; });
  });
}
`;

const HUB_BROWSER = "the hub's own browser", ATTACHED = / \(attached PC\)$/;
type Text = (typeof BROWSER_TEXT)[Lang];
const browserText = (t: Text, backend: string): string => (backend === HUB_BROWSER ? t.hubOwn : ATTACHED.test(backend) ? `${t.pc} ${backend.replace(ATTACHED, "")}` : backend);
/** "attached|claude-code via Main": the app; the PC is said beside it. */
const clientText = (client: string): string => client.replace(/^[\w-]+\|/, "").replace(/ via [^|]+$/, "");
const ago = (t: Text, s: number): string => (s < 60 ? t.now : s < 3_600 ? `${Math.floor(s / 60)}${t.min}` : `${Math.floor(s / 3_600)}${t.h}`);

/** A session's app, browser, tabs and last use in words. */
export const browserRowText = (lang: Lang) => (s: BrowserControlView["sessions"][number]): { client: string; backend: string; tabs: string; idle: string } => {
  const t = BROWSER_TEXT[lang];
  return { client: clientText(s.client), backend: browserText(t, s.backend), tabs: s.tabs === undefined ? "" : lang === "ko" ? `${t.tabs} ${s.tabs}개` : single(`${s.tabs} ${t.tabs}`), idle: s.idle_s === undefined ? "" : `${t.idle} ${ago(t, s.idle_s)}` };
};

/** The script the section needs (the page that holds it adds it once). */
export const BROWSER_CONTROL_SCRIPT = SCRIPT;
