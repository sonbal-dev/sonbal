// The sign-in flow (B3 Task 11): the page is opened, the form found in the snapshot, the vault's entry typed by the gate
// (or Chrome's fill revealed and held), the form submitted, a TOTP code filled, and the result judged. The browser is a
// FakeBackend driven by the fixture site (test/fixtures/login-pages.ts); the clock is fake (sleeps move it).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { SITE_NS } from "../../../src/core/site.js";
import { parseTotp, totpCode } from "../../../src/core/totp.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { UIA_CHROME_WHY } from "../../../src/web/control/uia-chrome.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import {
  AUTOFILL_WAIT_MS, findEntry, findForm, judgeOnce, LISTED_HINT, LOGIN_JUDGE_MS, PICKED_HINT, signIn, siteFor, type LoginDeps, type LoginRequest,
} from "../../../src/web/control/login.js";
import { signInRule } from "../../../src/web/control/sign-in-rule.js";
import type { RunningCall } from "../../../src/web/control/queue.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { LoginSite, loginPages } from "../../fixtures/login-pages.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const ORIGIN = "http://127.0.0.1:8765";
const OTHER = "http://[::1]:8765";
const USER = "test-user";
const PASSWORD = "Pw-4f9a-demo-123";
const OTHER_PASSWORD = "Pw-77c1-other-456";
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";   // RFC 6238's "12345678901234567890"

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let ts: ToolSession;
let tab: number;
let site: LoginSite;
let picks: { account: string; pid: number }[];
let saves: string[];
let order: string[];
/** The saved login Chrome lists under a pressed field without having filled it. */
let listed: { user: string; password: string; userField: string; passwordField: string } | undefined;

async function start(o: { config?: string; pages?: Parameters<typeof loginPages>[1]; at?: string } = {}): Promise<void> {
  clock = fakeClock(1_700_000_010_000 - (1_700_000_010_000 % 30_000) + 5_000);   // 5 s into a 30 s period
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { url: `${ORIGIN}/login` }));
  core = await testCore({ clock, ...(o.config !== undefined ? { config: o.config } : {}) });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab(`${ORIGIN}/start`)).tabId;
  site = new LoginSite(backend, loginPages(ORIGIN, o.pages), o.at ?? `${ORIGIN}/login`);
  picks = [];
  saves = [];
  order = [];
  listed = undefined;
}

async function vaultEntry(withTotp = false): Promise<void> {
  await core.vault.set(SITE_NS, "demo", "username", USER, { source: "tool", secret: true });
  await core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
  if (withTotp) await core.vault.set(SITE_NS, "demo", "totp", SEED, { source: "tool", secret: true });
}

beforeEach(() => start());
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

const running = (): RunningCall => ({ id: "call_test", tab, signal: new AbortController().signal, step: () => {} });
const deps = (): LoginDeps => ({
  navigate: async (_ts, _tab, url) => { site.go(url); return { kind: "page", url, title: "Sign in", status: 200, challenge: "none" }; },
  shot: async () => ({ mime: "image/png", base64: "iVBORw0KGgo=", width: 1, height: 1, scale: 1, dpr: 1, notes: [], bytes: 8, sha256: "x" }),
  chromeTarget: async () => ({ pid: 4242, windowTitle: "Sign in" }),
  pickAccount: async (t, account) => {
    picks.push({ account, pid: t.pid });
    order.push("pick");
    site.autofill = { ...site.autofill!, user: account, password: OTHER_PASSWORD, revealed: true };
    return { ok: true, restored: true };
  },
  pickFirst: async (t) => {
    order.push("pick first");
    if (listed === undefined) return { ok: false, why: "Chrome showed no account list" };
    picks.push({ account: listed.user, pid: t.pid });
    site.autofill = { ...listed, revealed: true };
    return { ok: true, restored: true };
  },
  answerSaveBubble: async (_t, choice) => { saves.push(choice); return { ok: true }; },
  foreground: async () => { order.push("foreground"); return 777; },
  restoreForeground: async (h) => { order.push(`restore ${h}`); return true; },
});
const cx = (extra: Partial<Parameters<typeof signIn>[3]> = {}): Parameters<typeof signIn>[3] =>
  ({ running: running(), deadline: clock.now() + 120_000, core, route: "local", deps: deps(), ...extra });
const req = (extra: Partial<LoginRequest> = {}): LoginRequest => ({ url: `${ORIGIN}/login`, site: "demo", method: "vault", submit: true, ...extra });
const inserts = (): string[] => backend.sent.filter((s) => s.method === "Input.insertText").map((s) => (s.params as { text: string }).text);

describe("signIn: the vault", () => {
  it("one step: the username and the password go into their fields, the form is submitted, and /home is signed_in", async () => {
    await vaultEntry();
    const report = vi.spyOn(ts.session, "report");
    const r = await signIn(ts, tab, req(), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "vault", site: "demo", origin: ORIGIN });
    expect(site.typed.map((t) => t.field)).toEqual(["#user", "#password"]);
    expect(site.values).toEqual({});   // moved on to /home
    expect(inserts()).toEqual([USER, PASSWORD]);
    expect(site.clicks).toContain("#go");
    expect(site.page.url).toBe(`${ORIGIN}/home`);
    expect(report).toHaveBeenCalledWith("login.state", expect.objectContaining({ detail: "signed_in", site: "demo", method: "vault" }));
    // Nothing of the values in the events.
    const events = JSON.stringify(ts.session.events.since(0));
    expect(events).not.toContain(PASSWORD);
    expect(events).not.toContain(USER);
  });

  it("two steps: the password is typed only after the second page's form was found, into its field", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/two-step` }), cx());
    expect(r.state).toBe("signed_in");
    expect(site.typed).toEqual([
      { field: "#email", text: USER, url: `${ORIGIN}/two-step` },
      { field: "#pw2", text: PASSWORD, url: `${ORIGIN}/two-step/password` },
    ]);
  });

  it("a step on another origin with check_origin on fails origin_mismatch, and the password is never typed", async () => {
    await start({ config: "browser:\n  secrets:\n    check_origin: true\n", pages: { stepOrigin: OTHER }, at: `${ORIGIN}/two-step` });
    await vaultEntry();
    await core.vault.set(SITE_NS, "demo", "origins", ORIGIN, { source: "tool", secret: false });
    await expect(signIn(ts, tab, req({ url: `${ORIGIN}/two-step` }), cx())).rejects.toMatchObject({ cause: "origin_mismatch" });
    expect(inserts()).toEqual([USER]);
    expect(site.page.url).toBe(`${OTHER}/two-step/password`);
  });

  it("an SPA that re-renders its form after the username: the new form is found, and the password goes in once", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/spa` }), cx());
    expect(r.state).toBe("signed_in");
    expect(site.typed.map((t) => t.field)).toEqual(["#u1", "#p2"]);
    expect(inserts().filter((t) => t === PASSWORD)).toHaveLength(1);
  });

  it("a refused password with the form still there is upstream_error, quoting the page's message masked", async () => {
    await start({ pages: { check: () => false } });
    await vaultEntry();
    const e = (await signIn(ts, tab, req(), cx()).catch((x: unknown) => x)) as { cause: string; message: string };
    expect(e).toMatchObject({ cause: "upstream_error" });
    expect(e.message).toMatch(/^the site refused the sign-in: Incorrect password for \*\*\*\. Try again\.$/);
    expect(inserts().filter((t) => t === PASSWORD)).toHaveLength(1);
  });

  it("a start on the error page whose failure shows it again (a new document, the same text) is upstream_error", async () => {
    await start({ pages: { check: () => false }, at: `${ORIGIN}/login-error` });
    await vaultEntry();
    await expect(signIn(ts, tab, req({ url: `${ORIGIN}/login-error` }), cx())).rejects.toMatchObject({ cause: "upstream_error" });
  });

  it("an SPA that re-shows the same error text in a new element after a failed attempt is upstream_error", async () => {
    await start({ pages: { check: () => false }, at: `${ORIGIN}/spa-error` });
    await vaultEntry();
    await expect(signIn(ts, tab, req({ url: `${ORIGIN}/spa-error` }), cx())).rejects.toMatchObject({ cause: "upstream_error" });
  });

  it("a failed attempt is audited with its cause and the constant account, never a value", async () => {
    await start({ pages: { check: () => false } });
    await vaultEntry();
    await signIn(ts, tab, req({ account: USER }), cx()).catch(() => undefined);
    const rows = (await core.audit.query({ limit: 20 })).filter((r) => r.tool === "browser_login");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: { ok: false, cause: "upstream_error" } });
    expect(rows[0]!.note).toContain(`method vault, site demo, origin ${ORIGIN}, state failed, cause upstream_error, account (given)`);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(USER);
  });

  it("text already on the sign-in page that reads like an error is not a refusal: a good sign-in is signed_in", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/noisy-text` }), cx());
    expect(r.state).toBe("signed_in");
  });

  it("a CAPTCHA holder already on the sign-in page is not a CAPTCHA step: a good sign-in is signed_in", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/noisy-captcha` }), cx());
    expect(r.state).toBe("signed_in");
  });

  it("auto falls back to the vault when Chrome filled nothing", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ method: "auto" }), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "vault" });
    expect(inserts()).toEqual([USER, PASSWORD]);
  });

  it("submit false fills and stops: filled, and nothing is pressed after the fields", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ submit: false }), cx());
    expect(r.state).toBe("filled");
    expect(site.clicks).toEqual(["#user", "#password"]);
    expect(inserts()).toEqual([USER, PASSWORD]);
  });

  it("save_password save answers Chrome's bubble after the submit", async () => {
    await vaultEntry();
    await signIn(ts, tab, req({ savePassword: "save" }), cx());
    expect(saves).toEqual(["save"]);
  });

  it("save_password: while no window shows the title yet (the submit's page is loading), the title is read again and the press retried", async () => {
    await vaultEntry();
    const titles: string[] = [];
    let asked = 0;
    const d = {
      ...deps(),
      chromeTarget: async (_ts: unknown, _tab: number, title: string) => { titles.push(title); return { pid: 4242, windowTitle: title }; },
      answerSaveBubble: async (_t: unknown, choice: string) => {
        if (++asked === 1) return { ok: false, why: UIA_CHROME_WHY.noWindow };
        saves.push(choice);
        return { ok: true };
      },
    };
    const r = await signIn(ts, tab, req({ savePassword: "dismiss" }), cx({ deps: d }));
    expect(r.state).toBe("signed_in");
    expect(titles).toHaveLength(2);
    expect(saves).toEqual(["dismiss"]);
    expect(r.hints.join(" ")).not.toMatch(/save-password bubble was not answered/);
  });

  it("save_password: on a slow site the bubble is looked for once the submit's page has loaded (FC-25)", async () => {
    await vaultEntry();
    const pages = loginPages(ORIGIN);
    pages[`${ORIGIN}/login`] = { ...pages[`${ORIGIN}/login`]!, submit: (s) => s.goLater(`${ORIGIN}/home`, 4) };
    site = new LoginSite(backend, pages, `${ORIGIN}/login`);
    const seenAt: string[] = [];
    const d = { ...deps(), answerSaveBubble: async (_t: unknown, choice: string) => { seenAt.push(site.page.url); saves.push(choice); return { ok: true }; } };
    const r = await signIn(ts, tab, req({ savePassword: "save" }), cx({ deps: d }));
    expect(r.state).toBe("signed_in");
    expect(seenAt).toEqual([`${ORIGIN}/home`]);
  });

  it("save_password: a window that never shows the title ends the tries and says so", async () => {
    await vaultEntry();
    const d = { ...deps(), answerSaveBubble: async () => ({ ok: false, why: UIA_CHROME_WHY.noWindow }) };
    const r = await signIn(ts, tab, req({ savePassword: "dismiss" }), cx({ deps: d }));
    expect(r.hints.join(" ")).toContain(`the save-password bubble was not answered: ${UIA_CHROME_WHY.noWindow}`);
  });
});

describe("signIn: TOTP and the hand-off", () => {
  it("an OTP field after the submit with a totp entry: the code of the moment is typed and submitted → signed_in", async () => {
    const code = (): string => totpCode(parseTotp(SEED), clock.now()).code;
    await start({ pages: { after: "otp", code } });
    await vaultEntry(true);
    const r = await signIn(ts, tab, req(), cx());
    expect(r.state).toBe("signed_in");
    expect(site.typed.map((t) => t.field)).toEqual(["#user", "#password", "#code"]);
    expect(site.typed[2]!.text).toMatch(/^\d{6}$/);
  });

  it("an OTP field without a totp entry: needs_user, asks code, the window shown, a screenshot", async () => {
    await start({ pages: { after: "otp", code: () => "000000" } });
    await vaultEntry();
    const r = await signIn(ts, tab, req(), cx());
    expect(r).toMatchObject({ state: "needs_user", asks: "code", shown: true });
    // The user's window stays in front.
    expect(backend.calls.filter((c) => c.startsWith("updateWindow")).join()).toMatch(/"attention":true/);
    expect(backend.calls.join()).not.toContain('"focused":true');
    expect(r.image).toEqual({ mime: "image/png", base64: "iVBORw0KGgo=" });
  });

  it("a wrong TOTP code: typed once, then needs_user asking for the code", async () => {
    await start({ pages: { after: "otp", code: () => "not-it" } });
    await vaultEntry(true);
    const r = await signIn(ts, tab, req(), cx());
    expect(r).toMatchObject({ state: "needs_user", asks: "code" });
    expect(site.typed.filter((t) => t.field === "#code")).toHaveLength(1);
  });

  it("a passkey page after the submit: needs_user, asks passkey", async () => {
    await start({ pages: { after: "passkey" } });
    await vaultEntry();
    const r = await signIn(ts, tab, req(), cx());
    expect(r).toMatchObject({ state: "needs_user", asks: "passkey" });
  });

  it("a CAPTCHA after the submit: needs_user, asks captcha", async () => {
    await start({ pages: { after: "captcha" } });
    await vaultEntry();
    const r = await signIn(ts, tab, req(), cx());
    expect(r).toMatchObject({ state: "needs_user", asks: "captcha" });
  });

  it("a page that stays on the form until the time is up: needs_user, asks unknown, after LOGIN_JUDGE_MS", async () => {
    await vaultEntry();
    site.page.submit = () => {};
    const t0 = clock.now();
    const r = await signIn(ts, tab, req(), cx());
    expect(r).toMatchObject({ state: "needs_user", asks: "unknown" });
    expect(clock.now() - t0).toBeGreaterThanOrEqual(LOGIN_JUDGE_MS);
  });

  it("judgeOnce: pending on the form, signed_in on the home page", async () => {
    const ctx = { site: "demo", url: `${ORIGIN}/login`, core };
    expect(await judgeOnce(ts, tab, ctx)).toBe("pending");
    site.go(`${ORIGIN}/home`);
    expect(await judgeOnce(ts, tab, ctx)).toBe("signed_in");
  });
});

describe("signIn: Chrome's saved password", () => {
  const filled = (): void => { site.autofill = { user: USER, password: PASSWORD, userField: "#user", passwordField: "#password", revealed: false }; };

  it("the password Chrome filled is revealed by one press and held; nothing is typed", async () => {
    filled();
    const r = await signIn(ts, tab, req({ method: "chrome" }), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "chrome" });
    expect(inserts()).toEqual([]);
    expect(site.clicks[0]).toBe("#password");
    expect(core.redactor.redact(`x ${PASSWORD} y`)).not.toContain(PASSWORD);
    expect(core.redactor.redact(`x ${USER} y`)).not.toContain(USER);
    // I4: the call's focus emulation is the queue's (on for the call, off after it); signIn sends none of its own, so the
    // tab is not left marked as a client's wish for the rest of the session (spec 9.1).
    expect(backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled" && s.sessionId === undefined)).toEqual([]);
    expect(ts.session.clientWantsFocus(tab)).toBe(false);
  });

  it("another account: the username field is pressed, the account picked once, and the window move said", async () => {
    filled();
    const r = await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx());
    expect(picks).toEqual([{ account: "other-user", pid: 4242 }]);
    expect(r).toMatchObject({ state: "signed_in", method: "chrome", window_moved: true });
    expect(r.hints).toContain(PICKED_HINT);
    expect(PICKED_HINT).toBe("the browser window was brought to the front to choose the account, then sent back");
    expect(site.clicks.slice(0, 2)).toEqual(["#password", "#user"]);
    expect(core.redactor.redact(OTHER_PASSWORD)).not.toContain(OTHER_PASSWORD);
  });

  it("the window is brought forward before the username field is pressed (Chrome opens its list only in the front window)", async () => {
    filled();
    const seen: string[][] = [];
    const real = ts.show.bind(ts);
    ts.show = (async (...a: Parameters<typeof ts.show>) => { seen.push([...site.clicks]); return real(...a); }) as typeof ts.show;
    await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx());
    // Only the password press (the reveal) came before it; the username press came after.
    expect(seen).toEqual([["#password"]]);
    expect(site.clicks.slice(0, 2)).toEqual(["#password", "#user"]);
  });

  it("a Chrome sign-in on a tab whose certificate warning was passed carries the 6.2 note", async () => {
    filled();
    ts.session.report("certificate_warning_passed", { tabId: tab, host: "127.0.0.1" });
    const r = await signIn(ts, tab, req({ method: "chrome" }), cx());
    expect(r.hints).toContain("a secret was entered on a site whose certificate could not be verified");
  });

  it("the chrome method does not answer a save bubble (nothing came from the vault)", async () => {
    filled();
    await signIn(ts, tab, req({ method: "chrome", savePassword: "save" }), cx());
    expect(saves).toEqual([]);
  });

  it("a failed pick says the window was moved; whether it was sent back is whether the user's window got the focus again", async () => {
    filled();
    const d = { ...deps(), pickAccount: async () => ({ ok: false, why: "Chrome showed no account list", restored: true }) };
    const r = await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx({ deps: d }));
    expect(r).toMatchObject({ state: "needs_user", window_moved: true });
    expect(r.hints).toContain("the browser window was brought to the front to choose the account, then sent back");
    const d2 = { ...deps(), restoreForeground: async () => false };
    filled();
    const r2 = await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx({ deps: d2 }));
    expect(r2.hints).toContain("the browser window was brought to the front to choose the account and may still be in front");
    // The foreground could not be read: nothing can be given back, and the hint says so.
    const d3 = { ...deps(), foreground: async () => undefined };
    filled();
    const r3 = await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx({ deps: d3 }));
    expect(r3.hints).toContain("the browser window was brought to the front to choose the account and may still be in front");
  });

  it("the user's window in front before the window is shown is the one given back, after the pick", async () => {
    filled();
    const real = ts.show.bind(ts);
    ts.show = (async (...a: Parameters<typeof ts.show>) => { order.push("show"); return real(...a); }) as typeof ts.show;
    await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx());
    expect(order).toEqual(["foreground", "show", "pick", "restore 777"]);
  });

  it("the foreground is given back also when a step throws", async () => {
    filled();
    const d = { ...deps(), pickAccount: async () => { throw new Error("helper crashed"); } };
    await expect(signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx({ deps: d }))).rejects.toThrow(/helper crashed/);
    expect(order).toContain("restore 777");
  });

  it("auto on a hub or attached route still uses Chrome's fill; it refuses only where it would fall back to the vault (J16)", async () => {
    filled();
    await vaultEntry();
    const r = await signIn(ts, tab, req({ method: "auto" }), cx({ route: "remote" }));
    expect(r).toMatchObject({ state: "signed_in", method: "chrome" });
    site.autofill = undefined;
    await expect(signIn(ts, tab, req({ method: "auto" }), cx({ route: "attached" }))).rejects.toThrow(/J16/);
    expect(inserts()).toEqual([]);
  });

  it("another account without a window to act on: needs_user, nothing picked", async () => {
    filled();
    const d = { ...deps(), chromeTarget: async () => undefined };
    const r = await signIn(ts, tab, req({ method: "chrome", account: "other-user" }), cx({ deps: d }));
    expect(r.state).toBe("needs_user");
    expect(picks).toEqual([]);
  });

  it("auto uses Chrome's fill when there is one", async () => {
    filled();
    await vaultEntry();
    const r = await signIn(ts, tab, req({ method: "auto" }), cx());
    expect(r.method).toBe("chrome");
    expect(inserts()).toEqual([]);
  });

  it("auto with no fill and no vault entry: not_configured with secret_request for the site, after the autofill wait", async () => {
    const t0 = clock.now();
    const e = (await signIn(ts, tab, req({ method: "auto" }), cx()).catch((x: unknown) => x)) as { cause: string; extra: { next_steps: string[] } };
    expect(e).toMatchObject({ cause: "not_configured" });
    expect(e.extra.next_steps).toContain(`secret_request("site:demo", {url: "${ORIGIN}"})`);
    expect(clock.now() - t0).toBeGreaterThanOrEqual(AUTOFILL_WAIT_MS);
  });

  it("a hub route refuses before anything is opened (J16)", async () => {
    await vaultEntry();
    await expect(signIn(ts, tab, req(), cx({ route: "remote" }))).rejects.toMatchObject({ cause: "bad_request" });
    expect(site.page.url).toBe(`${ORIGIN}/login`);
    expect(backend.sent.filter((s) => s.method.startsWith("Input."))).toEqual([]);
  });
});

describe("signIn: from any page of the site", () => {
  const filled = (userField = "#user", passwordField = "#password"): void => { site.autofill = { user: USER, password: PASSWORD, userField, passwordField, revealed: false }; };

  it("a front page: its sign-in link is followed, and Chrome's login used there", async () => {
    filled();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/front`, method: "auto" }), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "chrome" });
    expect(site.page.url).toBe(`${ORIGIN}/home`);
  });

  it("a sign-in button that shows the form without an address of its own is pressed", async () => {
    filled();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/front-layer`, method: "auto" }), cx());
    expect(r.state).toBe("signed_in");
    expect(site.clicks[0]).toBe("#open");
  });

  it("a front page's own small form that Chrome leaves empty: the sign-in page is tried before Chrome's list", async () => {
    filled();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/front-form`, method: "auto" }), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "chrome", page: { url: `${ORIGIN}/home`, title: "Home" } });
    expect(order).toEqual([]);
  });

  it("a page that offers several ways to sign in: the one with an account and a password", async () => {
    filled();
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/front-ways`, method: "auto" }), cx());
    expect(r.state).toBe("signed_in");
    expect(site.clicks[0]).toBe("#by-id");
  });

  it("a page that is signed in already says so, and nothing is pressed", async () => {
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/home`, method: "auto" }), cx());
    expect(r).toMatchObject({ state: "signed_in", already: true });
    expect(site.clicks).toEqual([]);
  });

  it("here: the page the tab shows is not opened again", async () => {
    filled();
    const navigate = vi.fn(deps().navigate);
    const r = await signIn(ts, tab, req({ here: true, method: "auto" }), cx({ deps: { ...deps(), navigate } }));
    expect(r.state).toBe("signed_in");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("the account first, the password on the next page: both as Chrome fills them, nothing typed", async () => {
    filled("#email", "#pw2");
    const r = await signIn(ts, tab, req({ url: `${ORIGIN}/two-step`, method: "auto" }), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "chrome" });
    expect(site.clicks).toEqual(["#email", "#next", "#pw2", "#go2"]);
    expect(inserts()).toEqual([]);
  });

  it("a form Chrome did not fill: the login at the top of its list is chosen, and the user's window given back", async () => {
    listed = { user: USER, password: PASSWORD, userField: "#user", passwordField: "#password" };
    // Not unasked: Chrome shows its list only in the window in front.
    await expect(signIn(ts, tab, req({ method: "auto" }), cx())).rejects.toMatchObject({ cause: "not_configured" });
    expect(order).toEqual([]);
    const r = await signIn(ts, tab, req({ method: "chrome" }), cx());
    expect(r).toMatchObject({ state: "signed_in", method: "chrome", window_moved: true });
    expect(r.hints).toContain(LISTED_HINT);
    expect(order).toEqual(["foreground", "pick first", "restore 777"]);
  });

  it("the vault's entry is used before Chrome's list is opened", async () => {
    await vaultEntry();
    const r = await signIn(ts, tab, req({ method: "auto" }), cx());
    expect(r.method).toBe("vault");
    expect(order).toEqual([]);
  });

  it("no form and no way to one: says so, and what to do with another service's button", async () => {
    const e = (await signIn(ts, tab, req({ url: `${ORIGIN}/passkey`, method: "auto" }), cx()).catch((x: unknown) => x)) as { cause: string; message: string };
    expect(e).toMatchObject({ cause: "bad_request" });
    expect(e.message).toMatch(/no sign-in form/);
  });
});

describe("signIn: the user's rule for the site (browser.sign_in)", () => {
  const filled = (): void => { site.autofill = { user: USER, password: PASSWORD, userField: "#user", passwordField: "#password", revealed: false }; };
  const again = async (config: string): Promise<void> => { await sessions.close(); await gate.close(); await core.close(); await start({ config }); filled(); };

  it("never: refused before the page is opened", async () => {
    await again("browser:\n  sign_in:\n    never: [127.0.0.1]\n");
    const navigate = vi.fn(deps().navigate);
    await expect(signIn(ts, tab, req({ method: "auto" }), cx({ deps: { ...deps(), navigate } }))).rejects.toMatchObject({ cause: "blocked_by_policy" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("ask: waits for the user's yes, which lets one sign-in through", async () => {
    await again("browser:\n  sign_in:\n    default: ask\n");
    await expect(signIn(ts, tab, req({ method: "auto" }), cx())).rejects.toMatchObject({ cause: "needs_approval" });
    await expect(signIn(ts, tab, req({ method: "auto" }), cx())).rejects.toMatchObject({ cause: "needs_approval" });
    const open = core.approvals.pending();
    expect(open).toHaveLength(1);
    expect(site.clicks).toEqual([]);
    await core.approvals.decide(open[0]!.id, "approve", "admin");
    expect((await signIn(ts, tab, req({ method: "auto" }), cx())).state).toBe("signed_in");
    filled();
    await expect(signIn(ts, tab, req({ method: "auto" }), cx())).rejects.toMatchObject({ cause: "needs_approval" });
  });

  it("the strictest list wins, and a listed site differs from the default", async () => {
    await again("browser:\n  sign_in:\n    default: never\n    allow: [example.com, b.example]\n    ask: [b.example]\n");
    expect([signInRule(core, "www.example.com"), signInRule(core, "b.example"), signInRule(core, "other.org")]).toEqual(["allow", "ask", "never"]);
  });
});

describe("findEntry", () => {
  const at = "https://www.shop.example/main";
  it("reads what a control says, not where it stands", () => {
    expect(findEntry(`<a href="/member/login"><img alt="\ub85c\uadf8\uc778"></a>`, at)).toMatchObject({ href: "https://www.shop.example/member/login" });
    expect(findEntry(`<a href="javascript:go()">\ub85c\uadf8\uc778/\ud68c\uc6d0\uac00\uc785</a>`, at)).toMatchObject({ press: "body > a:nth-of-type(1)" });
    expect(findEntry(`<button>\uce74\uce74\uc624\ub85c \ub85c\uadf8\uc778</button><p>\ub85c\uadf8\uc778\uc774 \ud544\uc694\ud569\ub2c8\ub2e4</p>`, at)).toBeUndefined();
    expect(findEntry(`<a href="/logout">\ub85c\uadf8\uc544\uc6c3</a>`, at)).toBe("signed_in");
    expect(findEntry(`<a href="#a">\uac04\ud3b8\uc778\uc99d\uc73c\ub85c \ub85c\uadf8\uc778</a><a href="#!">\uc544\uc774\ub514 \ub85c\uadf8\uc778 <span>\ub4f1\ub85d\ud55c \uc544\uc774\ub514\ub85c</span></a>`, at)).toEqual({ press: "body > a:nth-of-type(2)", byPassword: true });
    expect(findEntry(`<a hidden href="https://sign.shop.example/login?s=1">Log in to go on</a><a href="https://nid.other.example/login">Log in with Other</a>`, at)).toMatchObject({ href: "https://sign.shop.example/login?s=1" });
    expect(findEntry(`<a href="/my">\uae40\uc190\ubc1c\ub2d8</a>`, at)).toBe("signed_in");
    expect(findEntry(`<a href="/my">\ud68c\uc6d0\ub2d8</a>`, at)).toBeUndefined();
    expect(findEntry(`<a href="/out" hidden>Log out</a><a href="/in">Log in</a>`, at)).toMatchObject({ href: "https://www.shop.example/in" });
  });
});

describe("findForm and siteFor", () => {
  it("a domain given as the site is where to sign in", () => {
    const d = { vault: core.vault, webRules: core.webRules };
    expect(siteFor({ site: "www.example.co.kr", method: "auto", submit: true }, d)).toEqual({ site: "example", url: "https://www.example.co.kr" });
    expect(siteFor({ site: "example.co.kr", url: "https://m.example.co.kr/x", method: "auto", submit: true }, d)).toEqual({ site: "example", url: "https://m.example.co.kr/x" });
  });


  it("finds the user, password, OTP and submit fields by CSS path", () => {
    const html = `<form><input id="user" type="email"><input name="pw" type="password"><input type="hidden" name="csrf"><button>Log in</button></form>`;
    expect(findForm(html)).toEqual({ user: "#user", password: `input[name="pw"]`, submit: "body > form:nth-of-type(1) > button:nth-of-type(1)" });
    expect(findForm(`<form><input id="c" name="verification_code" maxlength="6"></form>`).otp).toBe("#c");
    expect(findForm(`<form><input id="c" name="verification_code"></form>`).otp).toBeUndefined();
    expect(findForm(`<form><input id="x" autocomplete="one-time-code"></form>`).otp).toBe("#x");
    expect(findForm(`<form><input id="r"></form>`, { otp: "#r" }).otp).toBe("#r");
    // A newsletter or search box on a page without a password field is not a user field.
    expect(findForm(`<h1>Home</h1><form class="newsletter"><input type="email" name="email"><button>Subscribe</button></form>`).user).toBeUndefined();
    expect(findForm(`<form><input id="email" type="email" name="email" autocomplete="username"><button>Next</button></form>`).user).toBe("#email");
    // A page that changes a password is not a sign-in form.
    expect(findForm(`<form><input type="password" id="old"><input type="password" id="new"><button>Save</button></form>`)).toEqual({});
  });

  it("a site: the url given, else the rule's login url, else the first origin; none is bad_request", async () => {
    await core.vault.set(SITE_NS, "demo", "origins", `${ORIGIN}\nhttps://b.example`, { source: "tool", secret: false });
    const d = { vault: core.vault, webRules: core.webRules };
    expect(siteFor({ site: "demo", url: `${ORIGIN}/x`, method: "auto", submit: true }, d)).toEqual({ site: "demo", url: `${ORIGIN}/x` });
    expect(siteFor({ site: "demo", method: "auto", submit: true }, d)).toEqual({ site: "demo", url: ORIGIN });
    core.webRules.add("demo_login", "id: demo_login\nmatch:\n  hosts: [127.0.0.1]\nbrowser:\n  login: { site: demo, url: \"http://127.0.0.1:8765/login\" }\n");
    expect(siteFor({ site: "demo", method: "auto", submit: true }, d)).toEqual({ site: "demo", url: `${ORIGIN}/login` });
    expect(() => siteFor({ site: "none", method: "auto", submit: true }, d)).toThrow(/give url/);
  });

  it("a url: the site whose origins match, else the rule's site, else the host's registrable label", async () => {
    await core.vault.set(SITE_NS, "demo", "origins", ORIGIN, { source: "tool", secret: false });
    const d = { vault: core.vault, webRules: core.webRules };
    expect(siteFor({ url: `${ORIGIN}/login`, method: "auto", submit: true }, d).site).toBe("demo");
    expect(siteFor({ url: "https://www.example.co.kr/login", method: "auto", submit: true }, d)).toEqual({ site: "example", url: "https://www.example.co.kr/login" });
    core.webRules.add("ex", "id: ex\nmatch:\n  hosts: [www.example.co.kr]\nbrowser:\n  login: { site: exsite }\n");
    expect(siteFor({ url: "https://www.example.co.kr/login", method: "auto", submit: true }, d).site).toBe("exsite");
  });

  it("an address with no name: Chrome's password goes on under the host and port, a vault sign-in asks for the site (FC-16)", () => {
    const d = { vault: core.vault, webRules: core.webRules };
    expect(siteFor({ url: "http://127.0.0.1:18777/login", method: "chrome", submit: true }, d)).toEqual({ site: "127-0-0-1-18777", url: "http://127.0.0.1:18777/login" });
    expect(siteFor({ url: "http://[::1]/login", method: "auto", submit: true }, d).site).toBe("1");
    expect(() => siteFor({ url: "http://127.0.0.1:18777/login", method: "vault", submit: true }, d)).toThrow(/give site/);
  });

  it("a url with an account: of the sites matching the origin, the one whose username is the account (FC-07)", async () => {
    for (const [n, user] of [["one", "alice"], ["two", "bob"]] as const) {
      await core.vault.set(SITE_NS, n, "origins", ORIGIN, { source: "tool", secret: false });
      await core.vault.set(SITE_NS, n, "username", user, { source: "tool", secret: true });
    }
    const d = { vault: core.vault, webRules: core.webRules };
    expect(siteFor({ url: `${ORIGIN}/login`, account: "bob", method: "chrome", submit: true }, d).site).toBe("two");
    expect(siteFor({ url: `${ORIGIN}/login`, account: "alice", method: "chrome", submit: true }, d).site).toBe("one");
    expect(siteFor({ url: `${ORIGIN}/login`, account: "carol", method: "chrome", submit: true }, d).site).toBe("one");
    expect(siteFor({ url: `${ORIGIN}/login`, method: "chrome", submit: true }, d).site).toBe("one");
  });
});
