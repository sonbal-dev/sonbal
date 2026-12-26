// The sign-in flow (B3, design 5 8.4): opens the sign-in page, finds the form in the guarded snapshot, fills it with
// Chrome's saved password (revealed by one real click and held for the session) or the vault's `site.<name>` entry (typed
// by the gate, enterSecret), submits it, fills a TOTP code when the site asks for one, and judges the result. What only
// the user can do (a code without a totp entry, a CAPTCHA, a passkey, an unknown step) is handed over as `needs_user`
// with a screenshot and its tab opened behind the user's window. Clicks are Sonbal's own Input.dispatchMouseEvent at the element's box, so no
// engine is needed. Probes are constant expressions; a value read back here is held before anything can echo it.
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { SITE_NAME_PATTERN, SITE_NS, siteOrigins } from "../../core/site.js";
import { SonbalError } from "../../core/types.js";
import type { Vault } from "../../core/vault.js";
import { collapseSpace, isLoginPage, parsePage } from "../detect.js";
import { registrableDomain } from "../login-hosts.js";
import { HIDDEN_ATTR } from "../page-snapshot.js";
import type { WebRule, WebRules } from "../rules.js";
import { navigateTab, type NavigateOptions, type NavigateOutcome } from "./navigate.js";
import type { RunningCall } from "./queue.js";
import { CERT_SECRET_NOTE, enterSecret, refuseSiteOffDevice, siteWhere } from "./secret-input.js";
import { originAllowed } from "./secret-text.js";
import { captureTab, type ShotOptions, type ShotResult } from "./shot.js";
import { snapshotTab } from "./snapshot.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";
import { checkSignIn } from "./sign-in-rule.js";
import { answerSaveBubble, currentForeground, pickAccount, pickFirstLogin, restoreForeground, UIA_CHROME_WHY, type ChromeUiResult, type ChromeUiTarget } from "./uia-chrome.js";

/** How long the result is judged after the submit. */
export const LOGIN_JUDGE_MS = 15_000;
/** How often the page is looked at while judging (and while waiting for a step). */
export const LOGIN_POLL_MS = 500;
/** How often browser_login wait judges. */
export const WAIT_POLL_MS = 2_000;
/** How long Chrome is given to fill a saved password after the page loads. */
export const AUTOFILL_WAIT_MS = 3_000;
/** How long a two-step page is given to show its password field after the first step. */
export const STEP_WAIT_MS = 10_000;
/** What Chrome's own UI (account list, save bubble) is given; uia-chrome takes 5 to 30 s. */
const CHROME_UI_MS = 5_000;
/** How long Chrome's own list of saved logins is looked for under a field it did not fill. */
const LIST_WAIT_MS = 6_000;
/** The save bubble's window is looked for this many times, this far apart, while no window shows the page's title. */
const SAVE_BUBBLE_TRIES = 4;
const SAVE_BUBBLE_RETRY_MS = 400;
/** Chrome shows the save bubble once the submit's page has loaded: the look for it waits this long for the page to leave the form. */
const SUBMIT_LAND_MS = 15_000;
/** The longest page message quoted in a refusal. */
const REFUSAL_MAX = 200;

/** How long a pressed sign-in link is given to show the form (the page it opens, a layer, a pop-up). */
export const ENTER_WAIT_MS = 10_000;
/** How long a page without a form is given to show its sign-in link. */
const ENTRY_WAIT_MS = 4_000;
const ENTRY_SOON_MS = 1_000;
/** A front page, a page that offers several ways, the form: this many controls are followed at most. */
const ENTER_MAX = 3;
/** A sign-in control whose mouse press changed nothing for this long is clicked by script, once. */
const CLICK_AFTER_MS = 2_500;

/** `here`: `url` is the page the tab already shows; it is not opened again (a sign-in layer on it would go away). */
export interface LoginRequest { here?: boolean; url?: string; site?: string; account?: string; method: "auto" | "chrome" | "vault"; submit: boolean; savePassword?: "leave" | "save" | "dismiss" }
/** `filled` is the `submit: false` result. */
export type LoginState = "signed_in" | "filled" | "needs_user";
export type LoginAsk = "code" | "captcha" | "passkey" | "unknown";
export interface LoginOutcome {
  state: LoginState; method: "chrome" | "vault"; site: string; origin: string;
  /** The page the site showed after the sign-in. */
  page?: { url: string; title: string };
  /** The tab was signed in before anything was done. */
  already?: true;
  /** The tab the sign-in went on in, when the site opened its form in a pop-up. */
  tab?: number;
  asks?: LoginAsk; shown?: boolean; window_moved?: true; hints: string[]; image?: { mime: string; base64: string };
}
export interface LoginForm { user?: string; password?: string; otp?: string; submit?: string }

export const PICKED_HINT = "the browser window was brought to the front to choose the account, then sent back";
export const PICKED_NOT_BACK_HINT = "the browser window was brought to the front to choose the account and may still be in front";
export const SHORT_ACCOUNT_HINT = "the account name is shorter than 6 characters and is not masked in answers";
/** Q9: the audit names a given account only by this constant (a short one could not be masked). */
export const ACCOUNT_AUDIT = "(given)";
export const LISTED_HINT = "Chrome did not fill the form by itself, so the saved login at the top of its list was chosen; the browser window came to the front for it";
const HIDDEN_HINT = "Chrome did not show the filled values to the page (the tab may not be visible); they are still sent with the form";
const ASK_HINT: Record<LoginAsk, string> = {
  code: "the site asks for a one-time code: the user enters it in the browser window, then call browser_login {wait: true}",
  captcha: "the site shows a CAPTCHA or bot check: the user passes it in the browser window, then call browser_login {wait: true}",
  passkey: "the site asks for a passkey or security key: the user confirms it on the device, then call browser_login {wait: true}",
  unknown: "the sign-in did not finish by itself: the user completes it in the browser window, then call browser_login {wait: true}",
};

/** Whether any password field of the document is in Chrome's autofilled state (the value itself is hidden until a click, F2). */
export const AUTOFILL_STATE_PROBE = `(function () {
  var n = 0, pw = document.querySelectorAll("input[type=password]");
  for (var i = 0; i < pw.length; i++) {
    var a = false;
    try { a = pw[i].matches(":autofill"); } catch (e) { try { a = pw[i].matches(":-webkit-autofill"); } catch (e2) { a = false; } }
    if (a) n++;
  }
  return n;
})()`;

/** Whether the field at `selector` is in Chrome's autofilled state (a page that asks for the account first). */
export const fieldFilledProbe = (selector: string): string =>
  `(function () { var e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; try { return e.matches(":autofill"); } catch (x) { try { return e.matches(":-webkit-autofill"); } catch (y) { return false; } } })()`;

/** The value of the field at `selector` (for the username Chrome revealed); the selector is the page's, never a value. */
export const fieldValueProbe = (selector: string): string =>
  `(function () { var e = document.querySelector(${JSON.stringify(selector)}); return e && typeof e.value === "string" ? e.value : ""; })()`;

/** What the flow calls outside this file; a test replaces them. */
export interface LoginDeps {
  navigate: (ts: ToolSession, tab: number, url: string, o: NavigateOptions) => Promise<NavigateOutcome>;
  shot: (ts: ToolSession, tab: number, o: ShotOptions, bound: { signal?: AbortSignal }) => Promise<ShotResult>;
  /** The browser window of the tab for UI Automation; undefined when the backend cannot say (Q4). */
  chromeTarget: (ts: ToolSession, tab: number, title: string) => Promise<ChromeUiTarget | undefined>;
  pickAccount: (t: ChromeUiTarget, account: string, o: { timeoutMs: number }) => Promise<ChromeUiResult>;
  /** Chooses the topmost saved login of the list Chrome shows under a pressed field. */
  pickFirst: (t: ChromeUiTarget, o: { timeoutMs: number }) => Promise<ChromeUiResult>;
  answerSaveBubble: (t: ChromeUiTarget, choice: "save" | "dismiss", o: { timeoutMs: number }) => Promise<ChromeUiResult>;
  /** The window in front now, read before the browser is brought forward; undefined when it cannot be read. */
  foreground: () => Promise<number | undefined>;
  /** Gives the focus back to that window; true when it is in front again. */
  restoreForeground: (handle: number) => Promise<boolean>;
}

/** How long the account picker waits for a browser process lookup that is still out. */
const PID_WAIT_MS = 5_000;

const DEFAULT_DEPS: LoginDeps = {
  navigate: navigateTab,
  shot: captureTab,
  chromeTarget: async (ts, _tab, title) => {
    // The extension backend finds the id in the background after it connects: a call just then waits for it (B5).
    const backend = ts.session.backend;
    const pid = (await backend.browserPidWithin?.(PID_WAIT_MS)) ?? backend.browserPid?.();
    return pid !== undefined && title.trim() !== "" ? { pid, windowTitle: title } : undefined;
  },
  pickAccount: (t, a, o) => pickAccount(t, a, o),
  pickFirst: (t, o) => pickFirstLogin(t, o),
  answerSaveBubble: (t, c, o) => answerSaveBubble(t, c, o),
  foreground: () => currentForeground(),
  restoreForeground: (h) => restoreForeground(h),
};

export type LoginCore = Pick<Core, "vault" | "config" | "clock" | "webRules" | "redactor" | "audit" | "approvals">;

// ---- The form ----------------------------------------------------------------------------------------------------

type Doc = ReturnType<typeof parsePage>;
type El = NonNullable<ReturnType<Doc["querySelector"]>>;

const NON_TEXT = new Set(["hidden", "submit", "button", "image", "reset", "checkbox", "radio", "file", "color", "range"]);
const TEXT_LIKE = new Set(["text", "email", "tel", ""]);
const USER_HINT = /user|login|e-?mail|account|member|^id$|_id$|userid|아이디|계정/i;
const OTP_HINT = /otp|totp|2fa|one.?time|verification.?code|인증\s*번호/i;
const SUBMIT_WORDS = /log\s*-?in|sign\s*-?in|로그인|next|continue|다음|verify|submit|확인|인증/i;
const SAFE_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const NOT_SIGN_IN = /subscribe|newsletter|search|구독|뉴스레터|검색/i;
/** A field in a newsletter or search form. */
const notSignIn = (e: El): boolean => {
  if (e.closest("[role=search]")) return true;
  const f = e.closest("form");
  return !!f && NOT_SIGN_IN.test(`${f.getAttribute("id") ?? ""} ${f.getAttribute("class") ?? ""} ${f.getAttribute("action") ?? ""} ${f.textContent ?? ""} ${Array.from(f.querySelectorAll("button, input[type=submit]")).map((b) => b.getAttribute("value") ?? "").join(" ")}`);
};

const quote = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const typeOf = (e: El): string => (e.getAttribute("type") ?? "").toLowerCase();
const usable = (e: El): boolean => !e.closest("template") && !e.closest(`[${HIDDEN_ATTR}]`) && !e.hasAttribute("disabled") && !e.hasAttribute("hidden") && e.getAttribute("aria-hidden") !== "true";
const hintText = (e: El): string => `${e.getAttribute("name") ?? ""} ${e.getAttribute("id") ?? ""} ${e.getAttribute("placeholder") ?? ""} ${e.getAttribute("aria-label") ?? ""}`;

/** A CSS path that selects `e` alone: its id, its tag and name, else nth-of-type steps from body (or an ancestor's id). */
function cssPath(doc: Doc, e: El): string {
  const id = e.getAttribute("id");
  if (id && doc.querySelectorAll(`[id=${quote(id)}]`).length === 1) return SAFE_ID.test(id) ? `#${id}` : `[id=${quote(id)}]`;
  const tag = e.tagName.toLowerCase();
  const name = e.getAttribute("name");
  if (name && doc.querySelectorAll(`${tag}[name=${quote(name)}]`).length === 1) return `${tag}[name=${quote(name)}]`;
  const steps: string[] = [];
  let n: El | null = e;
  while (n && n.tagName.toUpperCase() !== "BODY" && n.tagName.toUpperCase() !== "HTML") {
    const nid = n.getAttribute("id");
    if (n !== e && nid && SAFE_ID.test(nid) && doc.querySelectorAll(`[id=${quote(nid)}]`).length === 1) { steps.unshift(`#${nid}`); return steps.join(" > "); }
    const t = n.tagName.toLowerCase();
    const parent: El | null = n.parentElement;
    const same = parent ? Array.from(parent.children).filter((c) => c.tagName === n!.tagName) : [n];
    steps.unshift(`${t}:nth-of-type(${same.indexOf(n) + 1})`);
    n = parent;
  }
  steps.unshift("body");
  return steps.join(" > ");
}

function otpOf(doc: Doc, inputs: El[], rule?: { otp?: string }): El | undefined {
  if (rule?.otp) {
    try { const e = doc.querySelector(rule.otp); if (e) return e; } catch { /* a selector this parser cannot read */ }
  }
  const auto = inputs.find((e) => (e.getAttribute("autocomplete") ?? "").toLowerCase().includes("one-time-code"));
  if (auto) return auto;
  return inputs.find((e) => {
    const max = Number(e.getAttribute("maxlength") ?? NaN);
    return OTP_HINT.test(hintText(e)) && Number.isFinite(max) && max > 0 && max <= 8;
  });
}

function submitOf(scope: El | Doc): El | undefined {
  const all = Array.from(scope.querySelectorAll("button, input[type=submit], input[type=image], input[type=button], [role=button], a")).filter(usable);
  const typed = all.find((e) => (e.tagName === "BUTTON" && ["", "submit"].includes(typeOf(e))) || (e.tagName === "INPUT" && ["submit", "image"].includes(typeOf(e))));
  if (typed) return typed;
  return all.find((e) => SUBMIT_WORDS.test(`${e.textContent ?? ""} ${e.getAttribute("value") ?? ""} ${e.getAttribute("aria-label") ?? ""}`));
}

/**
 * CSS paths of the sign-in form's fields in a page snapshot: the first password field, the user field before it (by
 * autocomplete, a user-like name, else the last text field before it), the one-time code field (the rule's `login.otp`,
 * autocomplete=one-time-code, or a code-like name with maxlength ≤ 8, Gap 12), and the form's submit button.
 */
export function findForm(html: string, rule?: { otp?: string }): LoginForm {
  const doc = parsePage(html);
  const inputs = Array.from(doc.querySelectorAll("input")).filter((e) => usable(e) && !NON_TEXT.has(typeOf(e)));
  const otp = otpOf(doc, inputs, rule);
  const password = inputs.find((e) => typeOf(e) === "password" && e !== otp);
  const scopeOf = (e: El | undefined): El | undefined => e?.closest("form") ?? undefined;
  let candidates = inputs.filter((e) => TEXT_LIKE.has(typeOf(e)) && e !== otp);
  let user: El | undefined;
  // Two password fields of one form set or change a password: nothing to sign in with there.
  const within = scopeOf(password);
  if (password && within && inputs.filter((e) => typeOf(e) === "password" && within.contains(e)).length > 1) return otp ? { otp: cssPath(doc, otp) } : {};
  if (password) {
    const form = scopeOf(password);
    candidates = candidates.filter((e) => inputs.indexOf(e) < inputs.indexOf(password) && (!form || form.contains(e)));
    user = candidates.find((e) => /username|email/i.test(e.getAttribute("autocomplete") ?? "")) ?? [...candidates].reverse().find((e) => USER_HINT.test(hintText(e))) ?? candidates.at(-1);
  } else {
    // Without a password field, only a user-like field outside a newsletter or search form (a home page's box is not one).
    user = candidates.find((e) => (/username|email/i.test(e.getAttribute("autocomplete") ?? "") || USER_HINT.test(hintText(e))) && !notSignIn(e));
  }
  const scope = scopeOf(password) ?? scopeOf(user) ?? scopeOf(otp) ?? doc;
  const submit = password || user || otp ? submitOf(scope) : undefined;
  const out: LoginForm = {};
  if (user) out.user = cssPath(doc, user);
  if (password) out.password = cssPath(doc, password);
  if (otp) out.otp = rule?.otp && doc.querySelector(rule.otp) === otp ? rule.otp : cssPath(doc, otp);
  if (submit) out.submit = cssPath(doc, submit);
  return out;
}

// ---- The way to the form ------------------------------------------------------------------------------------------

/** The whole text of a control that leads to the sign-in form, in the languages of the user's sites. */
const ENTER_TEXT = /^(?:회원\s*)?로그인(?:\s*하기)?(?:\s*[/|·・]\s*(?:회원\s*)?가입)?$|^(?:log|sign)[\s-]?in$|^ログイン$|^登录$|^登入$/i;
/** On a page that offers several ways to sign in: the way with an account name and a password. */
const BY_PASSWORD_TEXT = /^(?:아이디|이메일|e-?mail|id)(?:\s*[/·,]?\s*(?:비밀번호|패스워드|pw|password))?(?:로|으로)?\s*(?:로그인|계속)|^(?:(?:log|sign)[\s-]?in|continue)\s+(?:with|using)\s+(?:an?\s+|your\s+)?(?:e-?mail|password|user\s?name|id)\b|^use\s+(?:a\s+|your\s+)?password\b/i;
/** An address that names a sign-in page. */
const LOGIN_ADDRESS = /(?:^|[./_-])(?:log-?in|sign-?in|wlogin)(?:[./?_-]|$)/i;
const loginAddress = (url: string): boolean => { try { const u = new URL(url); return LOGIN_ADDRESS.test(`${u.hostname}${u.pathname}`); } catch { return false; } };
const LEAVE_TEXT = /^로그\s*아웃(?:\s*하기)?$|^(?:log|sign)[\s-]?(?:out|off)$|^ログアウト$|^退出(?:登录)?$|^登出$/i;
/** A greeting by name where the account menu stands ("김손발님"): some front pages show it in place of a sign-out control. */
const GREETING = /^(?!회원님|고객님|비회원님|손님|방문자님)[^\s!?.,]{2,20}\s?님$/;
/** What a control says of itself: its text, else its label, title, value or the text of the picture in it. */
const says = (e: El): string[] => [
  e.textContent, e.getAttribute("aria-label"), e.getAttribute("title"), e.getAttribute("value"), e.querySelector("img")?.getAttribute("alt"),
].map((t) => collapseSpace(t ?? "").trim()).filter((t) => t !== "");
const CONTROLS = "a, button, [role=button], [role=link], [onclick], input[type=button], input[type=submit]";

/** `byPassword`: the way with an account name and a password, on a page that offers several. */
export interface Entry { press: string; href?: string; byPassword?: true }

/**
 * On a page without a sign-in form: the control that leads to it (`press` a CSS path, `href` its address when it is a
 * plain link), or that the page is signed in (a sign-out control and no sign-in one). Found by what the controls say, so
 * it holds for any site.
 */
export function findEntry(html: string, base: string, o: { /** Only a link with an address: the page has a form, whose own button says the same. */ linked?: true } = {}): Entry | "signed_in" | undefined {
  const doc = parsePage(html);
  const all = Array.from(doc.querySelectorAll(CONTROLS)).filter((e) => !e.closest("template"));
  const leaves = all.some((e) => says(e).some((t) => LEAVE_TEXT.test(t) || GREETING.test(t)));
  // A menu closed at this moment keeps its link hidden: a shown one goes first, a hidden one serves by its address.
  const link = (e: El): string | undefined => {
    const raw = (e.tagName === "A" ? e : e.querySelector("a"))?.getAttribute("href")?.trim();
    if (!raw || raw.startsWith("#")) return undefined;
    try { const u = new URL(raw, base); return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined; } catch { return undefined; }
  };
  const byPassword = o.linked === true ? undefined : all.find((e) => usable(e) && says(e).some((t) => BY_PASSWORD_TEXT.test(t)));
  if (byPassword !== undefined) { const href = link(byPassword); return { press: cssPath(doc, byPassword), ...(href !== undefined ? { href } : {}), byPassword: true }; }
  // Last, a link that says "log in" among other words ("Log in to go on") and whose address on this site is a sign-in page.
  const own = registrableDomain(new URL(base).hostname);
  const named = all.filter((e) => { const h = link(e); return h !== undefined && loginAddress(h) && registrableDomain(new URL(h).hostname) === own && says(e).some((t) => t.length <= 60 && /로그인|log\s?in|sign\s?in/i.test(t)); });
  const enters = [...all.filter((e) => says(e).some((t) => ENTER_TEXT.test(t))), ...named];
  const shownOne = enters.find((e) => usable(e) && link(e) !== undefined) ?? (o.linked === true ? undefined : enters.find(usable));
  if (leaves && shownOne === undefined) return "signed_in";
  const e = shownOne ?? enters.find((x) => link(x) !== undefined);
  if (e === undefined) return undefined;
  const href = link(e);
  return { press: cssPath(doc, e), ...(href !== undefined ? { href } : {}) };
}

// ---- The site ----------------------------------------------------------------------------------------------------

function httpUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new SonbalError("bad_request", `"${raw.slice(0, 200)}" is not an address`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SonbalError("bad_request", "the sign-in address must be http or https");
  return u;
}

type SiteDeps = { vault: Pick<Vault, "list" | "resolveField">; webRules: Pick<WebRules, "matchBrowser" | "loginRuleForSite"> };

/**
 * The site entry and the address of a sign-in (Gap 13). With `site`: the url given, else the rule's `browser.login.url`,
 * else the site's first origin. With only `url`: the site whose origins match its origin (with `account`, the one whose
 * username is that account first, so its totp goes with the account Chrome fills), else the rule's `browser.login.site`,
 * else the host's registrable label (www.example.co.kr → example).
 */
export function siteFor(req: LoginRequest, deps: SiteDeps): { site: string; url: string } {
  // A domain or an address given as the site ("example.com") is where to sign in, not an entry's name.
  if (req.site !== undefined && /[./:]/.test(req.site)) {
    const { site, ...rest } = req;
    return siteFor({ ...rest, url: req.url ?? (/^https?:\/\//i.test(site!) ? site! : `https://${site}`) }, deps);
  }
  if (req.site !== undefined) {
    if (!SITE_NAME_PATTERN.test(req.site)) throw new SonbalError("bad_request", "site is a site name: letters, digits, _ and -");
    const url = req.url ?? deps.webRules.loginRuleForSite(req.site)?.browser?.login?.url ?? siteOrigins(deps.vault as Vault, req.site)[0];
    if (url === undefined) throw new SonbalError("bad_request", `no sign-in address is known for ${req.site}: give url`);
    httpUrl(url);
    return { site: req.site, url };
  }
  if (req.url === undefined) throw new SonbalError("bad_request", "give url or site");
  const u = httpUrl(req.url);
  let names: string[] = [];
  try { names = [...new Set(deps.vault.list(SITE_NS).map((e) => e.profile))]; } catch { /* a locked vault: the other ways decide */ }
  const matching = names.filter((n) => {
    const origins = siteOrigins(deps.vault as Vault, n);
    const ref = { name: `${n}.password`, id: `${SITE_NS}.${n}.password`, kind: "site" as const, site: n, field: "password" };
    return origins.length > 0 && originAllowed(u.origin, ref, { checkOrigin: true, origins, pageEntry: false }).ok;
  });
  if (matching.length > 0) {
    let user: (n: string) => string | undefined = () => undefined;
    try { user = (n) => deps.vault.resolveField(SITE_NS, n, "username")?.value; } catch { /* a locked vault: the first match */ }
    const own = req.account === undefined ? undefined : matching.find((n) => { try { return user(n) === req.account; } catch { return false; } });
    return { site: own ?? matching[0]!, url: req.url };
  }
  const ruled = deps.webRules.matchBrowser(u)?.rule.browser?.login?.site;
  if (ruled) return { site: ruled, url: req.url };
  const label = registrableDomain(u.hostname).split(".")[0] ?? "";
  if (u.hostname.includes(":") || /^\d+$/.test(label) || !SITE_NAME_PATTERN.test(label)) {
    // An address with no name (127.0.0.1, [::1]): Chrome's saved password needs no vault entry, so its sign-in goes on
    // under a name made of the host and port; only a vault sign-in needs the entry's own name.
    const made = `${u.hostname}${u.port !== "" ? `-${u.port}` : ""}`.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (req.method === "vault" || made === "") throw new SonbalError("bad_request", `no site is known for ${u.origin}: give site`);
    return { site: made, url: req.url };
  }
  return { site: label, url: req.url };
}

type LoginRule = NonNullable<NonNullable<WebRule["browser"]>["login"]>;

function ruleOf(core: Pick<Core, "webRules">, url: string, site: string): LoginRule | undefined {
  let u: URL | undefined;
  try { u = new URL(url); } catch { u = undefined; }
  return (u ? core.webRules.matchBrowser(u)?.rule.browser?.login : undefined) ?? core.webRules.loginRuleForSite(site)?.browser?.login;
}

/** Presses the page's own sign-in button (the site rule's, else the form's); false when none is found. For the user's /step page. */
export async function pressSubmit(ts: ToolSession, tab: number, o: { core: Pick<Core, "webRules">; url: string; site: string; signal: AbortSignal; timeoutMs: number }): Promise<boolean> {
  const rule = ruleOf(o.core, o.url, o.site);
  if (rule?.submit && (await press(ts, tab, rule.submit, o.timeoutMs))) return true;
  const { form } = await look(ts, tab, rule, o.signal);
  return form.submit !== undefined && await press(ts, tab, form.submit, o.timeoutMs);
}

// ---- The judge ---------------------------------------------------------------------------------------------------

interface Page { url: string; title: string; html: string; text: string; form: LoginForm; doc: Doc }
type Seen = { kind: "signed_in" } | { kind: "refused"; message: string } | { kind: "ask"; asks: Exclude<LoginAsk, "unknown"> } | { kind: "pending" };

const REFUSED = /incorrect|invalid|wrong|does\s?n[o']t match|not recogni[sz]ed|failed|try again|잘못|틀렸|틀립니다|일치하지\s*않|실패|맞지\s*않/i;
const ALERTS = "[role=alert], [aria-live], [class*=error], [id*=error], [class*=alert], [class*=invalid], [class*=warn], [class*=message]";
const CAPTCHA_TEXT = /\bcaptcha\b|자동\s*입력\s*방지|보안\s*문자|i'?m not a robot|로봇이\s*아닙니다/i;
const CAPTCHA_SRC = /recaptcha|hcaptcha|turnstile|captcha/i;
const PASSKEY_TEXT = /passkey|security key|패스키|보안\s*키|windows hello|use your (?:phone|device)/i;

async function look(ts: ToolSession, tab: number, rule: LoginRule | undefined, signal?: AbortSignal): Promise<Page> {
  const s = await snapshotTab(ts, tab, signal ? { signal } : {});
  const m = s.main;
  return { url: m.url, title: m.title, html: m.html, text: m.text, form: findForm(m.html, rule), doc: parsePage(m.html) };
}

const shown = (e: El): boolean => usable(e);

const REFUSAL_SEL = `${ALERTS}, p, li, span, strong, small, div, label, em`;
const CAPTCHA_SEL = ".g-recaptcha, .h-captcha, .cf-turnstile, [class*=captcha], [id*=captcha]";

/**
 * The attribute the pre-submit probe puts on the document's root and on each element that already reads like a refusal
 * or a CAPTCHA, with the submit's number. After the submit such a signal is old only on an element that still carries
 * this submit's number in a document whose root does: a new document (a reload, the error page shown again) or a new
 * element (an SPA showing the message again) counts as the site's answer.
 */
export const BASE_ATTR = `data-${BRAND.cli}-login-base`;
/**
 * A short mark of an element's text, kept beside BASE_ATTR (as `<BASE_ATTR>-t`): the same element showing another text
 * after the submit is new. The probe computes the same (a 32-bit FNV-1a in base 36 over the collapsed text).
 */
export function textMark(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}
/** Each pre-submit probe starts with this (a test's page recognizes it). */
export const BASE_PROBE_HEAD = "(function () { /* sign-in baseline */";
/** The pre-submit probe for submit number `seq` (a constant expression: no value of the page or the vault is in it). */
export const baseProbe = (seq: number): string => `${BASE_PROBE_HEAD}
  var attr = ${JSON.stringify(BASE_ATTR)}, seq = ${JSON.stringify(String(seq))};
  var refused = new RegExp(${JSON.stringify(REFUSED.source)}, "i"), ctext = new RegExp(${JSON.stringify(CAPTCHA_TEXT.source)}, "i"), csrc = new RegExp(${JSON.stringify(CAPTCHA_SRC.source)}, "i");
  var r = 0, c = 0, i, e, t;
  var mark = function (s) { var h = 0x811c9dc5, k; for (k = 0; k < s.length; k++) { h ^= s.charCodeAt(k); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
  document.documentElement.setAttribute(attr, seq);
  var els = document.querySelectorAll(${JSON.stringify(REFUSAL_SEL)});
  for (i = 0; i < els.length; i++) {
    e = els[i]; t = (e.textContent || "").replace(/\\s+/g, " ").trim();
    if (t === "" || t.length > 500) continue;
    if (refused.test(t)) { e.setAttribute(attr, seq); e.setAttribute(attr + "-t", mark(t)); r++; }
    if (ctext.test(t)) { e.setAttribute(attr, seq); c++; }
  }
  var cs = document.querySelectorAll(${JSON.stringify(`${CAPTCHA_SEL}, iframe[src]`)});
  for (i = 0; i < cs.length; i++) {
    e = cs[i];
    if (e.tagName === "IFRAME" && !csrc.test(e.getAttribute("src") || "")) continue;
    e.setAttribute(attr, seq); c++;
  }
  return { refusals: r, captcha: c };
})()`;

/** The submit a look is judged against: its number (0: none) and whether a CAPTCHA was on the page before it. */
export interface Baseline { seq: number; captcha: boolean }
const NO_BASELINE: Baseline = { seq: 0, captcha: false };

/** Whether `e` is a signal the page showed before the submit (see BASE_ATTR): marked, and its text unchanged. */
function old(doc: Doc, e: El, base: Baseline): boolean {
  if (base.seq === 0) return false;
  const mark = String(base.seq);
  if (doc.documentElement?.getAttribute(BASE_ATTR) !== mark || e.getAttribute(BASE_ATTR) !== mark) return false;
  const was = e.getAttribute(`${BASE_ATTR}-t`);
  return was === null || was === textMark(collapseSpace(e.textContent ?? ""));
}

/** The new texts that read like a refused sign-in: alert-like elements first, then short texts, shortest first. */
export function refusalTexts(doc: Doc, base: Baseline): string[] {
  const out: string[] = [];
  for (const e of Array.from(doc.querySelectorAll(ALERTS))) {
    if (!shown(e) || old(doc, e, base)) continue;
    const t = collapseSpace(e.textContent ?? "");
    if (t !== "" && t.length <= 500 && REFUSED.test(t) && !out.includes(t)) out.push(t);
  }
  const short: string[] = [];
  for (const e of Array.from(doc.querySelectorAll("p, li, span, strong, small, div, label, em"))) {
    if (!shown(e) || old(doc, e, base)) continue;
    const t = collapseSpace(e.textContent ?? "");
    if (t !== "" && t.length <= REFUSAL_MAX && REFUSED.test(t) && !out.includes(t) && !short.includes(t)) short.push(t);
  }
  return [...out, ...short.sort((a, b) => a.length - b.length)];
}

/** Whether something new on the page says CAPTCHA: an iframe address, a widget's class or id, or a short text. */
function newCaptcha(doc: Doc, text: string, base: Baseline): boolean {
  for (const f of Array.from(doc.querySelectorAll("iframe[src]"))) {
    const src = f.getAttribute("src") ?? "";
    if (CAPTCHA_SRC.test(src) && !/size=invisible/i.test(src) && !old(doc, f, base)) return true;
  }
  for (const e of Array.from(doc.querySelectorAll(CAPTCHA_SEL))) {
    if (shown(e) && e.getAttribute("data-size") !== "invisible" && !/grecaptcha-badge/.test(e.getAttribute("class") ?? "") && !old(doc, e, base)) return true;
  }
  if (!CAPTCHA_TEXT.test(text)) return false;
  const holders = Array.from(doc.querySelectorAll(REFUSAL_SEL)).filter((e) => { const t = collapseSpace(e.textContent ?? ""); return t !== "" && t.length <= 500 && CAPTCHA_TEXT.test(t); });
  // Text in no short element: new unless this document was marked before the submit with a CAPTCHA on it.
  if (holders.length === 0) return !(base.captcha && doc.documentElement?.getAttribute(BASE_ATTR) === String(base.seq));
  return holders.some((e) => !old(doc, e, base));
}

const samePage = (a: string, b: string): boolean => {
  try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch { return a === b; }
};

function urlMatches(url: string, want: string): boolean {
  if (/^https?:\/\//i.test(want)) return url.startsWith(want);
  try { return new URL(url).pathname.startsWith(want); } catch { return false; }
}

/** One look at the page after a submit. */
function judge(p: Page, ctx: { url: string; rule: LoginRule | undefined; base?: Baseline }): Seen {
  const r = ctx.rule;
  const base = ctx.base ?? NO_BASELINE;
  if (r?.success_url && urlMatches(p.url, r.success_url)) return { kind: "signed_in" };
  if (r?.success_text && p.text.includes(r.success_text)) return { kind: "signed_in" };
  if (p.form.password || p.form.user) {
    const m = refusalTexts(p.doc, base)[0];
    if (m !== undefined) return { kind: "refused", message: m };
  }
  if (p.form.otp) return { kind: "ask", asks: "code" };
  if (newCaptcha(p.doc, p.text, base)) return { kind: "ask", asks: "captcha" };
  if (!p.form.password && PASSKEY_TEXT.test(p.text)) return { kind: "ask", asks: "passkey" };
  // Still the sign-in page's own address with its form (a long page the detector would let pass, or a first step alone).
  if ((p.form.password || p.form.user) && samePage(p.url, ctx.url)) return { kind: "pending" };
  if (!isLoginPage(p.url, p.html, p.text.length, p.title, { hiddenMarks: true })) return { kind: "signed_in" };
  return { kind: "pending" };
}

export interface JudgeContext { site: string; url: string; core: Pick<Core, "webRules">; signal?: AbortSignal }

/**
 * The judge browser_login wait polls while the user acts: signed_in, needs_user while the page still asks for a code, a
 * CAPTCHA or a passkey, else pending (a refused attempt included: the user may try again).
 */
export async function judgeOnce(ts: ToolSession, tab: number, ctx: JudgeContext): Promise<LoginState | "pending"> {
  const rule = ruleOf(ctx.core, ctx.url, ctx.site);
  const seen = judge(await look(ts, tab, rule, ctx.signal), { url: ctx.url, rule });
  return seen.kind === "signed_in" ? "signed_in" : seen.kind === "ask" ? "needs_user" : "pending";
}

/** The audit detail of a sign-in (8.3): the method, the site, the origin and the state; a given account as a constant (Q9). */
export function loginAudit(o: LoginOutcome, req: LoginRequest): Record<string, unknown> {
  return { method: o.method, site: o.site, origin: o.origin, state: o.state, ...(req.account !== undefined ? { account: ACCOUNT_AUDIT } : {}) };
}

// ---- The flow ----------------------------------------------------------------------------------------------------

async function evaluate(ts: ToolSession, tab: number, expression: string, timeoutMs: number): Promise<unknown> {
  const r = (await ts.session.command(tab, "Runtime.evaluate", { expression, returnByValue: true }, { timeoutMs })) as { result?: { value?: unknown } };
  return r.result?.value;
}

/** Presses the element at `selector` with a real mouse event at its box's centre; false when the page has no such element (now). */
async function press(ts: ToolSession, tab: number, selector: string, timeoutMs: number): Promise<boolean> {
  const s = ts.session;
  const doc = (await s.command(tab, "DOM.getDocument", { depth: 0 }, { timeoutMs })) as { root?: { nodeId?: number } };
  let quad: number[] | undefined;
  try {
    const q = (await s.command(tab, "DOM.querySelector", { nodeId: doc.root?.nodeId ?? 1, selector }, { timeoutMs })) as { nodeId?: number };
    if (!q.nodeId) return false;
    await s.command(tab, "DOM.scrollIntoViewIfNeeded", { nodeId: q.nodeId }, { timeoutMs }).catch(() => undefined);
    const box = (await s.command(tab, "DOM.getBoxModel", { nodeId: q.nodeId }, { timeoutMs })) as { model?: { content?: number[] } };
    quad = box.model?.content;
  } catch { return false; }
  if (!quad || quad.length < 8) return false;
  const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
  const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
  await s.command(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, { timeoutMs });
  await s.command(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, { timeoutMs });
  await s.command(tab, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, { timeoutMs });
  return true;
}

/** A failed sign-in's audit record (8.3): the cause, the method, the site and the origin; a given account as the constant. Never throws. */
async function auditFailure(ts: ToolSession, req: LoginRequest, cx: SignInContext, at: { method: string; site: string; origin: string }, e: unknown): Promise<string | undefined> {
  const cause = e instanceof SonbalError ? e.cause : "internal";
  const message = cx.core.redactor.redact(e instanceof Error ? e.message : String(e)).slice(0, 500);
  const key = ts.session.key.client;
  const i = key.indexOf("|");
  const route = (cx.route ?? (i < 0 ? "local" : key.slice(0, i))) as AuditSession["route"];
  const detail = { method: at.method, site: at.site, origin: at.origin, state: "failed", cause, ...(req.account !== undefined ? { account: ACCOUNT_AUDIT } : {}) };
  try {
    return await cx.core.audit.write({
      session: cx.session ?? { client: i < 0 ? key : key.slice(i + 1), id: ts.session.id, route },
      tool: "browser_login", effect: "write",
      result: { ok: false, ...(e instanceof SonbalError ? { cause: e.cause } : {}), error: message },
      bodies: { sent: detail }, bodyRule: "writes",
      // The note keeps the detail when the settings keep no bodies.
      note: `sign-in failed (${Object.entries(detail).map(([k, v]) => `${k} ${v}`).join(", ")}): ${message}`,
    });
  } catch (x) {
    ts.log.warn(`browser session ${ts.session.id}: the sign-in's audit record was not written: ${x instanceof Error ? x.message : String(x)}`);
    return undefined;
  }
}

type AuditSession = { client: string; id: string; route: "local" | "remote" | "admin" | "cli" | "attached"; node?: string };

export interface SignInContext {
  running: RunningCall;
  /** Epoch ms: the whole sign-in ends by then. */
  deadline: number;
  core: LoginCore;
  /** The calling session's route: a site entry is never typed from `remote` or `attached` (J16). */
  route: string | undefined;
  /** The MCP session for the failure's audit record (default: from the browser session's key and `route`). */
  session?: AuditSession;
  deps?: Partial<LoginDeps>;
  /** Told the id of the failure record signIn wrote, before it rethrows: the caller must not audit that failure again. */
  onAudited?: (id: string) => void;
}

/** Signs in on the tab (see the file head). Failures are thrown; what the user must do is a `needs_user` outcome (Gap 10). */
export async function signIn(ts: ToolSession, tab: number, req: LoginRequest, cx: SignInContext): Promise<LoginOutcome> {
  const { core } = cx;
  const d: LoginDeps = { ...DEFAULT_DEPS, ...cx.deps };
  const signal = cx.running.signal;
  const given = siteFor(req, core);
  const site = given.site;
  /** The page with the form: the address given, or where its sign-in link led. */
  let url = given.url;
  let rule = ruleOf(core, url, site);
  const hints: string[] = [];
  const hint = (h: string): void => { if (!hints.includes(h)) hints.push(h); };
  let origin = new URL(url).origin;
  const asker = cx.session ?? { client: ts.session.key.client.replace(/^[^|]*\|/, ""), route: (cx.route ?? "local") as AuditSession["route"] };
  const start = tab;
  let method: "chrome" | "vault" = req.method === "chrome" ? "chrome" : "vault";
  let windowMoved = false;
  const left = (): number => {
    signal.throwIfAborted();
    const ms = cx.deadline - core.clock.now();
    if (ms <= 0) throw new SonbalError("unreachable", "the sign-in did not finish: the call's time ran out");
    return ms;
  };
  const sleep = (ms: number): Promise<void> => untilAborted(core.clock.sleep(Math.max(0, Math.min(ms, cx.deadline - core.clock.now()))), signal);
  const state = (detail: string): void => {
    ts.session.report("login.state", { tabId: tab, detail, site, method });
    cx.running.step(`sign-in: ${detail}`);
  };
  const outcome = (s: LoginState, extra: Partial<LoginOutcome> = {}): LoginOutcome => {
    state(s);
    return { state: s, method, site, origin, ...(tab !== start ? { tab } : {}), ...extra, ...(windowMoved ? { window_moved: true as const } : {}), hints };
  };
  const handOff = async (asks: LoginAsk, image?: { mime: string; base64: string }): Promise<LoginOutcome> => {
    let img = image;
    if (img === undefined) {
      try { const s = await d.shot(ts, tab, {}, { signal }); img = { mime: s.mime, base64: s.base64 }; } catch { hint("the screenshot could not be taken"); }
    }
    let front = false;
    // The user may be typing in another window: theirs stays in front, and the taskbar button flashes.
    try { await ts.show(tab, { signal, behind: true }); front = true; } catch { hint(`the tab could not be opened in its window: browser_tabs show ${tab}`); }
    hint(ASK_HINT[asks]);
    return outcome("needs_user", { asks, shown: front, ...(img ? { image: img } : {}) });
  };
  const page = (): Promise<Page> => look(ts, tab, rule, signal);
  const has = (field: string): boolean => core.vault.resolveField(SITE_NS, site, field) !== undefined;
  const type = async (field: "username" | "password" | "totp", selector: string): Promise<void> => {
    if (!(await press(ts, tab, selector, left()))) {
      // The page re-rendered between the look and the press: look once more.
      const again = (await page()).form;
      const sel = field === "username" ? again.user : field === "password" ? again.password : again.otp;
      if (sel === undefined || !(await press(ts, tab, sel, left()))) throw new SonbalError("bad_request", `the sign-in form's ${field} field went away before it was filled`);
    }
    const e = await enterSecret(ts, tab, `{{secret:${SITE_NS}.${site}.${field}}}`, { mode: "insert", route: cx.route, clear: true, signal, deadline: cx.deadline, core, ...(field === "password" ? { expect: "password" as const } : {}) });
    if (field !== "totp") origin = e.origin;
    for (const h of e.hints) hint(h);
    if (!e.verified) hint(`the ${field} field may not hold the whole entry (it could not be verified)`);
  };
  let base: Baseline = NO_BASELINE;
  let submits = 0;
  const submit = async (form: LoginForm): Promise<void> => {
    // What already reads like a refusal or a CAPTCHA before the submit is not the site's answer to it, while it stays the
    // same element of the same document (BASE_ATTR).
    const seq = ++submits;
    const marked = await evaluate(ts, tab, baseProbe(seq), left()).catch(() => undefined) as { captcha?: unknown } | undefined;
    base = marked === undefined ? NO_BASELINE : { seq, captcha: typeof marked.captcha === "number" && marked.captcha > 0 };
    // Gap 9: the site rule's button, the form's own, else Enter in the focused field.
    if (rule?.submit && (await press(ts, tab, rule.submit, left()))) return;
    if (form.submit && (await press(ts, tab, form.submit, left()))) return;
    await ts.session.command(tab, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, { timeoutMs: left() });
    await ts.session.command(tab, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, { timeoutMs: left() });
  };
  const holdAccount = (value: string): void => {
    if (value !== "" && !ts.secrets.hold(value, "login").masked) hint(SHORT_ACCOUNT_HINT);
  };

  try {
    // J16 before anything is opened: the vault's site entries stay on this PC (auto checks it where it falls back to the vault).
    if (req.method === "vault") refuseSiteOffDevice(cx.route, `{{secret:${SITE_NS}.${site}.password}}`, siteWhere(cx.core));
    checkSignIn(core, new URL(url).hostname, asker, true);
    // 1. Open the page.
    let challenge: LoginOutcome | undefined;
    const open = async (to: string): Promise<boolean> => {
      const nav = await d.navigate(ts, tab, to, { deadline: cx.deadline, running: cx.running });
      if (nav.kind === "needs_user") { challenge = await handOff("captcha", nav.shot ? { mime: nav.shot.mime, base64: nav.shot.base64 } : undefined); return false; }
      if (nav.kind !== "page") throw new SonbalError("bad_request", `the sign-in address is not a page (${nav.kind === "pdf" ? "a PDF" : "a file"})`);
      url = nav.url;
      return true;
    };
    if (req.here !== true && !(await open(url))) return challenge!;
    // The form, which a script may still be drawing; else the page's own way to it (a sign-in link, a layer, a pop-up).
    const formOf = (p: Page): boolean => p.form.password !== undefined || p.form.otp !== undefined || (p.form.user !== undefined && isLoginPage(p.url, p.html, p.text.length, p.title, { hiddenMarks: true }));
    const waitForm = async (ms: number): Promise<Page> => {
      const until = core.clock.now() + Math.min(ms, left()), soon = core.clock.now() + ENTRY_SOON_MS;
      for (;;) {
        const p = await page();
        if (formOf(p) || core.clock.now() >= until) return p;
        // A front page that shows its way in is not waited on for a form; a sign-in page may still be drawing one.
        if (core.clock.now() >= soon && !loginAddress(p.url) && typeof findEntry(p.html, p.url) === "object") return p;
        await sleep(LOGIN_POLL_MS);
      }
    };
    /** A page a script draws may show its sign-in link only seconds after it loaded. */
    const waitEntry = async (): Promise<ReturnType<typeof findEntry>> => {
      const until = core.clock.now() + Math.min(ENTRY_WAIT_MS, left());
      for (;;) {
        const found = findEntry(first.html, first.url);
        if (found !== undefined || formOf(first) || core.clock.now() >= until) return found;
        await sleep(LOGIN_POLL_MS);
        first = await page();
      }
    };
    let first = await waitForm(req.here === true ? 0 : AUTOFILL_WAIT_MS);
    /** Follows the page's own way to its sign-in form; false: a check only the user can pass came up (`challenge`). */
    const enter = async (entry: Entry): Promise<boolean> => {
      const held = new Set(ts.session.ownedTabs().map((t) => t.tabId));
      const from = first.url;
      if (entry.href !== undefined) { if (!(await open(entry.href))) return false; }
      else await press(ts, tab, entry.press, left());
      state("sign-in link");
      const until = core.clock.now() + Math.min(ENTER_WAIT_MS, left());
      // Something may lie over the control (a banner): when the mouse press did nothing, the control is clicked itself.
      let clickAt = entry.href === undefined ? core.clock.now() + CLICK_AFTER_MS : Infinity;
      for (;;) {
        first = await page().catch(() => first);
        if (formOf(first)) return true;
        if (core.clock.now() >= clickAt && first.url === from) {
          clickAt = Infinity;
          await ts.session.command(tab, "Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(entry.press)})?.click()`, userGesture: true }, { timeoutMs: left() }).catch(() => undefined);
        }
        const popup = ts.session.ownedTabs().find((t) => t.openerTabId === tab && !held.has(t.tabId));
        if (popup !== undefined) { tab = popup.tabId; continue; }
        if (core.clock.now() >= until) return true;
        const next = entry.byPassword === true ? undefined : findEntry(first.html, first.url);
        if (typeof next === "object" && next.byPassword === true) return true;
        await sleep(LOGIN_POLL_MS);
      }
    };
    const followed = new Set<string>();
    while (!formOf(first) && followed.size < ENTER_MAX) {
      const entry = await waitEntry();
      if (entry === "signed_in") { hint("this tab was signed in already; nothing was done"); return outcome("signed_in", { already: true }); }
      if (entry === undefined || followed.has(`${first.url} ${entry.press}`)) break;
      followed.add(`${first.url} ${entry.press}`);
      if (!(await enter(entry))) return challenge!;
    }
    const settle = (): void => { url = first.url; rule = ruleOf(core, url, site); origin = new URL(url).origin; };
    settle();
    // Where the form is may be another host than the address given: the user's rule for that one holds too.
    if (formOf(first) || first.form.user !== undefined) checkSignIn(core, new URL(url).hostname, asker);
    // F2: the extension's clicks reveal an autofilled value only while the tab has the (emulated) focus. The call queue turns
    // that on for every owned tab for the call and off after it (spec 9.1); a command of its own here would mark the tab as
    // a client's wish and leave it on for the rest of the session (I4).

    // 2. Chrome's saved password, when asked or (auto) when Chrome filled one.
    let chrome = false;
    /** The page asks for the account first: Chrome filled that field, and fills the password on the next page. */
    let accountFirst = false;
    const filledBy = async (ms: number, user: string | undefined): Promise<"password" | "user" | undefined> => {
      const until = core.clock.now() + Math.min(ms, left());
      for (;;) {
        const n = await evaluate(ts, tab, AUTOFILL_STATE_PROBE, left()).catch(() => 0);
        if (typeof n === "number" && n > 0) return "password";
        if (user !== undefined && (await evaluate(ts, tab, fieldFilledProbe(user), left()).catch(() => false)) === true) return "user";
        if (core.clock.now() >= until) return undefined;
        await sleep(LOGIN_POLL_MS);
      }
    };
    let notListed: string | undefined;
    /** Chrome shows its list under a pressed field when it does not fill by itself (a login saved for a sister address, say). */
    const pickListed = async (p: Page): Promise<"password" | "user" | undefined> => {
      const field = p.form.user ?? p.form.password;
      if (field === undefined || left() < CHROME_UI_MS) return undefined;
      const target = await d.chromeTarget(ts, tab, p.title);
      if (target === undefined) return undefined;
      const previous = await d.foreground();
      let ok = false;
      try {
        try { await ts.show(tab, { signal }); } catch { /* the helper still finds the window by its title */ }
        await press(ts, tab, field, left());
        const r = await d.pickFirst(target, { timeoutMs: Math.min(LIST_WAIT_MS, Math.max(CHROME_UI_MS, left() - 1_000)) });
        ok = r.ok;
        notListed = r.why;
      } finally { if (previous !== undefined) await d.restoreForeground(previous).catch(() => false); }
      windowMoved = true;
      if (!ok) return undefined;
      hint(LISTED_HINT);
      return filledBy(AUTOFILL_WAIT_MS, p.form.password === undefined ? p.form.user : undefined);
    };
    if (req.method !== "vault") {
      const only = first.form.password === undefined ? first.form.user : undefined;
      let by = await filledBy(AUTOFILL_WAIT_MS, only);
      if (by === undefined && (req.method === "chrome" || !has("password"))) {
        // A front page may have a small form of its own that Chrome leaves empty: the login is saved for the site's sign-in page.
        const entry = formOf(first) ? findEntry(first.html, first.url, { linked: true }) : undefined;
        if (typeof entry === "object" && entry.href !== undefined && entry.href !== first.url) {
          if (!(await enter(entry))) return challenge!;
          settle();
          by = await filledBy(AUTOFILL_WAIT_MS, first.form.password === undefined ? first.form.user : undefined);
        }
        // Chrome opens its list only in the window in front, so it is not tried unasked: the user may be working in another one.
        if (req.method === "chrome") by ??= await pickListed(first);
      }
      chrome = by !== undefined;
      accountFirst = by === "user";
      if (!chrome && !formOf(first) && first.form.user === undefined) {
        throw new SonbalError("bad_request", `no sign-in form was found on ${url}`, { next_steps: ["Look at the page (browser_read or browser_shot): a sign-in with another service's account (Kakao, Naver, Google) has its own button there; press it, then call browser_login without url.", "Or give the sign-in page's own address as url."] });
      }
      if (!chrome) {
        const step = `secret_request("site:${site}", {url: "${origin}"})`;
        if (req.method === "chrome") throw new SonbalError("not_configured", `Chrome has no saved password for ${new URL(url).hostname}${notListed !== undefined ? ` (it filled nothing; its list: ${notListed})` : ""}`, { next_steps: ["Ask the user to sign in there once in Chrome and let Chrome save the password; after that this works by itself.", step] });
        refuseSiteOffDevice(cx.route, `{{secret:${SITE_NS}.${site}.password}}`, siteWhere(cx.core));
        if (!has("password")) throw new SonbalError("not_configured", `no saved password for ${site}: Chrome filled none and the vault has no ${SITE_NS}.${site} entry`, { next_steps: [
          "Ask the user to sign in there once in their browser and let it save the password; after that this works by itself.",
          "If they say it is saved there already: browser_login with method \"chrome\" also looks in the browser's own list (its window comes to the front for a moment).", step] });
      }
    }
    method = chrome ? "chrome" : "vault";
    state("opened");

    let form = (await page()).form;
    if (chrome && accountFirst && form.user !== undefined && form.password === undefined) {
      await press(ts, tab, form.user, left());
      const v = await evaluate(ts, tab, fieldValueProbe(form.user), left()).catch(() => "");
      holdAccount(typeof v === "string" ? v : "");
      if (!req.submit) { hint("this is a two-step sign-in: the password page comes after the first step is submitted"); return outcome("filled"); }
      await submit(form);
      state("step");
      const until = core.clock.now() + Math.min(STEP_WAIT_MS, left());
      let p: Page | undefined;
      for (;;) {
        await sleep(LOGIN_POLL_MS);
        p = await page().catch(() => undefined);
        if (p?.form.password !== undefined || (p !== undefined && judge(p, { url, rule, base }).kind !== "pending") || core.clock.now() >= until) break;
      }
      const asked = p === undefined ? undefined : judge(p, { url, rule, base });
      if (p?.form.password === undefined) return handOff(asked?.kind === "ask" ? asked.asks : "unknown");
      form = p.form;
      if ((await filledBy(AUTOFILL_WAIT_MS, undefined)) === undefined && (req.method !== "chrome" || (await pickListed(p)) === undefined)) {
        hint("Chrome filled the account but not the password on the next page");
        return handOff("unknown");
      }
    }
    if (chrome) {
      if (!form.password) throw new SonbalError("bad_request", "Chrome filled a password, but no password field was found in the page");
      if (!(await press(ts, tab, form.password, left()))) throw new SonbalError("bad_request", "the password field went away before it was pressed");
      const readUser = async (): Promise<string> => {
        if (form.user === undefined) return "";
        const v = await evaluate(ts, tab, fieldValueProbe(form.user), left()).catch(() => "");
        return typeof v === "string" ? v : "";
      };
      let added = await ts.autofill.probe(tab, { signal });
      let user = await readUser();
      holdAccount(user);
      if (req.account !== undefined && req.account !== user) {
        // Chrome's list opens under a pressed field (F3); the window is brought to the front for it and sent back.
        const p = await page();
        form = p.form;
        const target = await d.chromeTarget(ts, tab, p.title);
        if (target === undefined) {
          await press(ts, tab, form.user ?? form.password!, left());
          hint("Chrome's saved-account list could not be reached here: the user chooses the account in the list under the field");
          return handOff("unknown");
        }
        if (left() < CHROME_UI_MS) throw new SonbalError("unreachable", "the sign-in did not finish: too little time was left to choose the account");
        // The user's own window in front now is read first and given back at the end, also when a step throws: the helper
        // can only restore what is in front when it starts, and by then the browser has been brought forward.
        const previous = await d.foreground();
        let r: ChromeUiResult;
        let back = false;
        try {
          // Chrome opens its account list only in the window in front (measured on a real Chrome, B3 Task 13): the window is
          // brought forward before the field is pressed, and the helper then finds the list under it.
          try { await ts.show(tab, { signal }); } catch { /* the helper still finds the window by its title */ }
          await press(ts, tab, form.user ?? form.password!, left());
          r = await d.pickAccount(target, req.account, { timeoutMs: Math.min(30_000, Math.max(CHROME_UI_MS, left() - 1_000)) });
        } finally {
          if (previous !== undefined) back = await d.restoreForeground(previous).catch(() => false);
        }
        ts.session.report("autofill.picked", { tabId: tab, ok: r.ok, restored: back });
        windowMoved = true;
        hint(back ? PICKED_HINT : PICKED_NOT_BACK_HINT);
        if (!r.ok) {
          hint(`the account could not be chosen in Chrome's list: ${r.why ?? "unknown reason"}`);
          return handOff("unknown");
        }
        added += await ts.autofill.probe(tab, { signal });
        user = await readUser();
        holdAccount(user);
      }
      if (added === 0 && user === "") hint(HIDDEN_HINT);
      if (ts.session.certificatePassed(tab)) hint(CERT_SECRET_NOTE);
    } else {
      if (!form.user && !form.password) throw new SonbalError("bad_request", `no sign-in form was found on ${url}`, { next_steps: ["give the sign-in page's own address as url"] });
      if (form.user) {
        if (has("username")) {
          await type("username", form.user);
          form = (await page()).form;   // found again after the input (an SPA may have re-rendered it)
        } else hint(`there is no ${SITE_NS}.${site}.username entry; the user field was left as it is`);
      }
      if (!form.password) {
        if (!req.submit) {
          hint("this is a two-step sign-in: the password page comes after the first step is submitted");
          return outcome("filled");
        }
        await submit(form);
        state("step");
        const until = core.clock.now() + Math.min(STEP_WAIT_MS, left());
        for (;;) {
          await sleep(LOGIN_POLL_MS);
          const p = await page().catch(() => undefined);
          if (p?.form.password) { form = p.form; break; }
          // A refusal, a code, a CAPTCHA or a passkey instead of the password page: the judge says which.
          if (p && judge(p, { url, rule, base }).kind !== "pending") break;
          if (core.clock.now() >= until) break;
        }
      }
      if (form.password) await type("password", form.password);
    }

    // 4. Submit (unless the second step never showed its password field: then the judge looks at what it showed).
    if (!req.submit) return outcome("filled");
    if (chrome || form.password) {
      await submit(form);
      state("submitted");
    }
    // Chrome offers to save only what was typed (the vault's entry); its own fill brings no bubble to wait for.
    if (method === "vault" && (req.savePassword === "save" || req.savePassword === "dismiss")) {
      // On a slow site the bubble comes seconds after the press (FC-25: a 3 s answer on a busy PC was missed): the look starts
      // once the page has left the sign-in form (or shows a refusal, a code or a CAPTCHA), within SUBMIT_LAND_MS.
      const landBy = Math.min(cx.deadline, core.clock.now() + SUBMIT_LAND_MS);
      while (core.clock.now() < landBy) {
        const p = await page().catch(() => undefined);
        if (p && judge(p, { url, rule, base }).kind !== "pending") break;
        await sleep(LOGIN_POLL_MS);
      }
      // The window is found by the active tab's title, and the title changes when the submit's page loads (measured on a real
      // Chrome, B3 Task 13): when no window shows the title read, the title is read again and the press tried again.
      let r: ChromeUiResult | undefined;
      for (let i = 0; i < SAVE_BUBBLE_TRIES; i++) {
        if (i > 0 && left() < CHROME_UI_MS) break;   // no time for another look
        const target = await d.chromeTarget(ts, tab, (await page().catch(() => undefined))?.title ?? "");
        if (target === undefined) { hint("the save-password bubble was not answered: the browser window cannot be reached here"); r = undefined; break; }
        r = await d.answerSaveBubble(target, req.savePassword, { timeoutMs: CHROME_UI_MS });
        if (r.ok || r.why?.startsWith(UIA_CHROME_WHY.noWindow) !== true) break;
        await sleep(SAVE_BUBBLE_RETRY_MS);
      }
      if (r !== undefined && !r.ok) hint(`the save-password bubble was not answered: ${r.why ?? "unknown reason"}`);
    }

    // 5. Judge.
    const until = Math.min(cx.deadline, core.clock.now() + LOGIN_JUDGE_MS);
    let codeTried = false;
    // A CAPTCHA that was there before the submit and is still unsolved is what the user is asked for at the end.
    let asks: LoginAsk = base.captcha ? "captcha" : "unknown";
    for (;;) {
      await sleep(LOGIN_POLL_MS);
      const p = await page().catch(() => undefined);   // between two loads
      const seen: Seen = p ? judge(p, { url, rule, base }) : { kind: "pending" };
      if (seen.kind === "signed_in") {
        // Where the site went: a page that asks for something first (an old password to change, a dormant account) is the AI's to see.
        return outcome("signed_in", { page: { url: p!.url.slice(0, 300), title: collapseSpace(p!.title).trim().slice(0, 100) } });
      }
      if (seen.kind === "refused") {
        const m = core.redactor.redact(seen.message).slice(0, REFUSAL_MAX);
        throw new SonbalError("upstream_error", `the site refused the sign-in: ${m}`, { next_steps: [`check the ${SITE_NS}.${site} entry (secret_request("site:${site}"))`] });
      }
      if (seen.kind === "ask") {
        if (seen.asks === "code" && !codeTried && has("totp") && p?.form.otp) {
          codeTried = true;
          await type("totp", p.form.otp);
          await submit(p.form);
          state("code");
          continue;
        }
        if (seen.asks !== "code" || !codeTried) return handOff(seen.asks);
        asks = "code";   // the code went in: the page may still be checking it
      }
      if (core.clock.now() >= until) return handOff(asks);
    }
  } catch (e) {
    const id = await auditFailure(ts, req, cx, { method, site, origin }, e);
    if (id !== undefined) cx.onAudited?.(id);
    throw e;
  }
}
