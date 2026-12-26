// browser_login (B3 Task 12, design 5 8.4): signs in to a website in the browser session's tab, with Chrome's saved
// password or the vault's `site.<name>` entry, and waits for the user when only they can go on (a code, a CAPTCHA, a
// passkey). The flow is src/web/control/login.ts; this file is the arguments, the tab, `wait`, the answer and the audit.
// What only the user can do is an ok answer (`needs_user`), not a failure (Gap 10). The flow writes the audit record of
// a failed attempt itself; the tool writes one for every attempt that did not fail there, so each attempt has one.
import { auditSession } from "../../../core/audit.js";
import { hasScreen } from "../../../core/screen.js";
import type { Core } from "../../../core/index.js";
import { SonbalError, type Envelope } from "../../../core/types.js";
import { judgeOnce, loginAudit, signIn, SHORT_ACCOUNT_HINT, WAIT_POLL_MS, siteFor, type LoginAsk, type LoginOutcome, type LoginRequest } from "../../../web/control/login.js";
import { captureTab } from "../../../web/control/shot.js";
import type { LoginContext, ToolSession } from "../../../web/control/tool-session.js";
import { untilAborted } from "../../../web/control/types.js";
import type { ToolSpec } from "../../toolset.js";
import { LOGIN_LIMIT_MS, LOGIN_WAIT_MARGIN_MS, WAIT_DEFAULT_S, WAIT_MAX_S } from "./limits.js";
import { auditArgsOf, BROWSER_COMMON_INPUT, HUB_NO_SCREEN, runBrowserCall, type BrowserCallCtx, type BrowserResult } from "./common.js";

/** What the tool calls outside this file; a test replaces them. */
export interface LoginToolDeps { signIn: typeof signIn; judgeOnce: typeof judgeOnce; shot: typeof captureTab }
const DEFAULT_DEPS: LoginToolDeps = { signIn, judgeOnce, shot: captureTab };

const WAIT_MARGIN_MS = LOGIN_WAIT_MARGIN_MS;
/** The user's part of a needs_user answer, per what the page asks for. */
const ASKS_TEXT: Record<LoginAsk, string> = {
  code: "the one-time code",
  captcha: "the CAPTCHA or bot check",
  passkey: "the passkey or security-key prompt",
  unknown: "the sign-in",
};
export { HUB_NO_SCREEN };

const noProgress = (): SonbalError => bad("no sign-in is in progress in this tab", ["browser_login {url or site} starts one."]);
const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`, next ? { next_steps: next } : {});
const METHODS = ["auto", "chrome", "vault"] as const;
const SAVES = ["leave", "save", "dismiss"] as const;

interface Args { req: LoginRequest; wait: boolean; timeoutS: number }

function parse(a: Record<string, unknown>): Args {
  const text = (k: string): string | undefined => {
    const v = a[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v === "") throw bad(`${k} must be a non-empty string`);
    return v;
  };
  const flag = (k: string, d: boolean): boolean => {
    const v = a[k];
    if (v === undefined) return d;
    if (typeof v !== "boolean") throw bad(`${k} must be true or false`);
    return v;
  };
  const wait = flag("wait", false);
  let timeoutS = WAIT_DEFAULT_S;
  if (a.timeout_s !== undefined) {
    if (!wait) throw bad("timeout_s is for wait: true");
    if (typeof a.timeout_s !== "number" || !Number.isFinite(a.timeout_s) || a.timeout_s < 1 || a.timeout_s > WAIT_MAX_S) throw bad(`timeout_s must be a number from 1 to ${WAIT_MAX_S}`);
    timeoutS = a.timeout_s;
  }
  const method = a.method ?? "auto";
  if (!(METHODS as readonly unknown[]).includes(method)) throw bad(`method must be one of ${METHODS.join(", ")}`);
  const save = a.save_password;
  if (save !== undefined && !(SAVES as readonly unknown[]).includes(save)) throw bad(`save_password must be one of ${SAVES.join(", ")}`);
  const url = text("url"), site = text("site"), account = text("account");
  const req: LoginRequest = {
    method: method as LoginRequest["method"], submit: flag("submit", true),
    ...(url !== undefined ? { url } : {}), ...(site !== undefined ? { site } : {}), ...(account !== undefined ? { account } : {}),
    ...(save !== undefined ? { savePassword: save as NonNullable<LoginRequest["savePassword"]> } : {}),
  };
  return { req, wait, timeoutS };
}

/** What the user is asked to do, and how the AI goes on after. */
function needsUserSteps(asks: LoginAsk | undefined, noScreen: boolean): string[] {
  if (noScreen) return [HUB_NO_SCREEN];
  return [`the user completes ${ASKS_TEXT[asks ?? "unknown"]} in the browser window (browser_tabs show brings it to the front when they want that), then call browser_login {wait: true}`];
}

/** The tool's answer for an outcome: the screenshot goes to the images, the rest is the data. */
function answer(o: LoginOutcome, tab: number, noScreen: boolean, audit: BrowserResult["audit"]): BrowserResult {
  const { image, hints, ...rest } = o;
  return {
    data: { tab, ...rest },
    ...(image !== undefined ? { images: [image] } : {}),
    hints,
    ...(o.state === "needs_user" ? { next_steps: needsUserSteps(o.asks, noScreen) } : {}),
    ...(audit !== undefined ? { audit } : {}),
  };
}

/** `wait: true`: judges the tab's sign-in every WAIT_POLL_MS until it is signed in or `timeoutS` is up. */
async function waitForSignIn(x: BrowserCallCtx, core: Core, deps: LoginToolDeps, noScreen: boolean, timeoutS: number): Promise<BrowserResult> {
  const { ts } = x;
  const tab = x.tab !== undefined ? ts.resolveTab(x.tab).tab : ts.current();
  const lc: LoginContext | undefined = tab === undefined ? undefined : ts.loginContext.get(tab);
  if (tab === undefined || lc === undefined) throw noProgress();
  const clock = ts.session.clock;
  const end = clock.now() + timeoutS * 1000;
  const signal = x.running.signal;
  for (;;) {
    x.running.step("waiting for the sign-in");
    const s = await deps.judgeOnce(ts, tab, { site: lc.site, url: lc.url, core, signal });
    if (s === "signed_in") {
      ts.loginContext.delete(tab);
      const o: LoginOutcome = { state: "signed_in", method: lc.method, site: lc.site, origin: lc.origin, hints: [] };
      return answer(o, tab, noScreen, { url: lc.origin, sent: { wait: true, timeout_s: timeoutS, ...loginAudit(o, lc.req) } });
    }
    const left = end - clock.now();
    if (left <= 0) break;
    await untilAborted(clock.sleep(Math.min(WAIT_POLL_MS, left)), signal);
  }
  // Time is up: the user is asked again, with the screen as it is now.
  const o: LoginOutcome = { state: "needs_user", method: lc.method, site: lc.site, origin: lc.origin, ...(lc.asks !== undefined ? { asks: lc.asks } : {}), hints: [`the sign-in was not finished within ${timeoutS} s`] };
  try {
    const s = await deps.shot(ts, tab, {}, { signal });
    o.image = { mime: s.mime, base64: s.base64 };
  } catch { o.hints.push("the screenshot could not be taken"); }
  return answer(o, tab, noScreen, { url: lc.origin, sent: { wait: true, timeout_s: timeoutS, ...loginAudit(o, lc.req) } });
}

export function loginSpec(core: Core, injected: Partial<LoginToolDeps> = {}): ToolSpec {
  const deps: LoginToolDeps = { ...DEFAULT_DEPS, ...injected };
  return {
    name: "browser_login",
    description: "Sign in to a website with the login the user saved in their browser, whenever a page is signed out: do not ask the user to sign in before trying this. "
      + "Without url and site: the page the tab shows. With url: any page of the site; it finds the sign-in link itself. It uses Chrome's saved password, else "
      + "the vault's site.<name> entry (set with secret_request(\"site:<name>\")), submits, fills a TOTP code when the entry has a totp, and says whether it is signed in (data.state). "
      + "Without a tab it opens one. When only the user can go on (a code, a CAPTCHA, a passkey) the answer is ok with data.state \"needs_user\", a "
      + "screenshot (the user's own window stays in front; the browser's taskbar button flashes): ask the user, then call again with wait: true (judges every 2 s). "
      + "Passwords never reach you. help {topic: \"browser\"} has the limits.",
    readOnly: false,
    input: {
      ...BROWSER_COMMON_INPUT,
      url: { type: "string", description: "Any page of the site, or its sign-in page. Left out (with site too): the page the tab shows now." },
      site: { type: "string", description: "The vault entry's name (site.<name>) when it differs from the address; a domain such as example.com works like url." },
      account: { type: "string", description: "Which saved account to choose when Chrome has several. Held as a secret: masked in answers and the audit." },
      method: { type: "string", enum: ["auto", "chrome", "vault"], description: "auto (default): Chrome's saved password if it filled one, else the vault's entry." },
      submit: { type: "boolean", description: "Press the sign-in button after filling (default true); false only fills." },
      save_password: { type: "string", enum: ["leave", "save", "dismiss"], description: "Chrome's save-password bubble after a vault sign-in: leave (default), save or dismiss." },
      wait: { type: "boolean", description: "Judge the tab's unfinished sign-in until it is signed in (after a needs_user answer) instead of starting one." },
      timeout_s: { type: "number", description: `With wait: how long to wait, default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S}.` },
    },
    handler: (a, t) => {
      let args!: Args;
      // The account never goes into the call runner: its arguments are what the audit keeps when the call fails early.
      const given = auditArgsOf("browser_login", a);
      const route = t.session.info.route;
      // B5: a hub without a screen drives its own browser unseen: the user cannot finish a sign-in on it.
      const noScreen = core.hubBrowsers !== undefined && !hasScreen();
      let flowAudit: string | undefined;
      return runBrowserCall(core, t, given, {
        label: "browser_login", line: true, needsTab: false,
        // Checked before anything is opened or waited for: a bad argument or an unknown site starts no browser.
        check: () => {
          args = parse(a);
          // The site is looked up only where a session can open (no browser here: runBrowserCall answers no_browser).
          if (!args.wait && core.browserTools !== undefined && (args.req.url !== undefined || args.req.site !== undefined)) siteFor(args.req, core);
        },
        // Read after the check. A wait has its own limit (Q10): the 300 s bound of timeout_ms does not cut it.
        get limitMs() { return args.wait ? args.timeoutS * 1000 + WAIT_MARGIN_MS : typeof a.timeout_ms === "number" ? a.timeout_ms : LOGIN_LIMIT_MS; },
        // A wait has nothing to judge without a session; a sign-in opens one.
        get whenMissing() { return args.wait ? () => { throw noProgress(); } : undefined; },
      }, async (x) => {
        if (args.wait) return waitForSignIn(x, core, deps, noScreen, args.timeoutS);
        const { ts } = x;
        const hints: string[] = [];
        if (args.req.account !== undefined && !ts.secrets.hold(args.req.account, "login").masked) hints.push(SHORT_ACCOUNT_HINT);
        const tab = await tabFor(x, ts);
        // No address: the sign-in goes on on the page the tab shows.
        if (args.req.url === undefined && args.req.site === undefined) {
          const at = ts.session.owned().find((x) => x.tabId === tab)?.url ?? "";
          if (!/^https?:/i.test(at)) throw bad("the tab shows no web page to sign in to", ["Give url: any page of the site."]);
          args.req = { ...args.req, url: at, here: true };
        }
        const { site, url } = siteFor(args.req, core);
        const o = await deps.signIn(ts, tab, args.req, {
          running: x.running, deadline: x.deadline, core, route, session: auditSession(t.session.info),
          onAudited: (id) => { flowAudit = id; },
        });
        const at = o.tab ?? tab;
        if (o.state === "signed_in") ts.loginContext.delete(at);
        else ts.loginContext.set(at, { req: args.req, site, url, origin: o.origin, method: o.method, ...(o.asks !== undefined ? { asks: o.asks } : {}) });
        const r = answer(o, at, noScreen, { url: o.origin, sent: { ...given, ...loginAudit(o, args.req) } });
        return { ...r, hints: [...new Set([...hints, ...o.hints])] };
      }).then((env) => (flowAudit !== undefined && !env.ok ? tagAudited(env, flowAudit) : env));
    },
  };
}

/** The tab the sign-in runs in: the one given, else the session's current one, else a new blank tab (signIn opens the address). */
async function tabFor(x: BrowserCallCtx, ts: ToolSession): Promise<number> {
  if (x.tab !== undefined) return ts.resolveTab(x.tab).tab;
  const now = ts.current();
  if (now !== undefined) return now;
  const info = await ts.session.openTab("about:blank");
  ts.use(info.tabId);
  return info.tabId;
}

/** A failure the flow already audited: its answer carries that record's id, so the tool call is not recorded a second time. */
function tagAudited(env: Envelope, id: string): Envelope {
  const out: Envelope = { ok: env.ok };
  for (const [k, v] of Object.entries(env)) {
    if (k === "data") out.audit_id = id;
    out[k] = v;
  }
  if (!Object.hasOwn(out, "audit_id")) out.audit_id = id;
  return out;
}
