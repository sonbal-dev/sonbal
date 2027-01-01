// The daemon side of a site request (design 2026-12-18-browser-session-requests): TabSiteSender opens (or reuses) a tab
// of the site in the connector's own browser session, checks the sign-in, runs the in-tab fetch through
// Runtime.evaluate, and maps what the tab gave back: an answer, needs_user, the browser's error, a body over the limit.
// A FakeBackend plays the browser (the in-tab code itself runs in real Chrome in site-fetch-page.test.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SiteRequest } from "../../../src/core/site-request.js";
import { SonbalError } from "../../../src/core/types.js";
import { Toolset } from "../../../src/mcp/toolset.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import type { LoginOutcome } from "../../../src/web/control/login.js";
import { SITE_CLIENT, siteSessionName, TabSiteSender } from "../../../src/web/control/site-fetch.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { TEST_SESSION, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let navigated: Array<{ tab: number; url: string }>;
let pageText: string;
let tabAnswer: () => unknown;
let signIns: string[];

const REQ: SiteRequest = {
  connector: "kbland", site: "https://x.test", templates: { authorization: "bearer {{cookie:accessToken_}}", webservice: "1" },
  url: "https://api.x.test/list/main", method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}', maxBytes: 1_000_000, session: TEST_SESSION,
};
const answer = (o: unknown) => ({ result: { type: "object", value: o } });
const evaluated = (): string[] => backend.sent.filter((s) => s.method === "Runtime.evaluate").map((s) => (s.params as { expression: string }).expression);
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  try { await p; } catch (e) { return e as SonbalError; }
  throw new Error("it did not fail");
};

function sender(o: { idleMs?: number; signIn?: () => LoginOutcome } = {}): TabSiteSender {
  return new TabSiteSender({
    login: () => ({ core, popupAppearMs: 50, signedInWaitMs: 300, signIn: async (_ts, _tab, req) => { signIns.push(req.url ?? ""); return (o.signIn ?? (() => ({ state: "signed_in", method: "chrome", site: "x", origin: "x", hints: [] }) as LoginOutcome))(); } }),
    tools: () => tools,
    navigate: async (ts, tab, url) => {
      navigated.push({ tab, url });
      return { kind: "page", url, title: "", status: 200, challenge: "none" };
    },
    ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}),
  });
}

beforeEach(async () => {
  backend = new FakeBackend();
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, gate, sessions);
  core.control = control;
  const toolset = new Toolset(core);
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  navigated = [];
  signIns = [];
  pageText = "Home";
  tabAnswer = () => answer({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"rows":[1]}').toString("base64"), url: "https://api.x.test/list/main", ms: 12 });
  backend.answer("Runtime.evaluate", (_tab, _s, p) => {
    const e = (p as { expression: string }).expression;
    return e.includes("innerText") ? answer(pageText.includes(JSON.parse(/\)\(("[^"]*")\)$/.exec(e)![1]!) as string)) : tabAnswer();
  });
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("TabSiteSender", () => {
  it("opens a tab of the site in the connector's own session, runs the fetch there, and gives the answer back", async () => {
    const s = sender();
    const a = await s.send(REQ);
    expect(a).toEqual({ status: 200, headers: { "content-type": "application/json" }, body_base64: Buffer.from('{"rows":[1]}').toString("base64"), final_url: "https://api.x.test/list/main", elapsed_ms: 12 });
    const ts = tools.get({ client: SITE_CLIENT, name: siteSessionName("kbland") })!;
    expect(ts).toBeDefined();
    const [tab] = ts.session.owned();
    expect(navigated).toEqual([{ tab: tab!.tabId, url: "https://x.test/" }]);
    // The request goes into the page as data, templates unfilled; the daemon never has a value to send.
    const [expr] = evaluated();
    expect(expr).toContain('"bearer {{cookie:accessToken_}}"');
    expect(expr).toContain('credentials: "include"');
    expect(backend.sent.filter((x) => x.method === "Runtime.evaluate").every((x) => x.tabId === tab!.tabId)).toBe(true);
    // The next request reuses the tab: no new tab, no navigation.
    await s.send(REQ);
    expect(navigated).toHaveLength(1);
    expect(ts.session.owned()).toHaveLength(1);
  });

  it("opens login_check first when the definition names one", async () => {
    await sender().send({ ...REQ, login_check: "/my/page" });
    expect(navigated.map((n) => n.url)).toEqual(["https://x.test/my/page"]);
  });

  it("an empty template or a signed-out cookie is needs_user naming the site, never a value", async () => {
    tabAnswer = () => answer({ missing: ["cookie:accessToken_"] });
    const e = await failure(sender().send(REQ));
    expect(e).toBeInstanceOf(SonbalError);
    expect(e.cause).toBe("needs_user");
    expect(e.message).toMatch(/Not signed in to https:\/\/x\.test in Chrome \(cookie:accessToken_ is empty\)/);
    tabAnswer = () => answer({ signedOut: "the cookie sid is not set" });
    expect(await failure(sender().send({ ...REQ, logged_in: { cookie: "sid" } }))).toMatchObject({ cause: "needs_user", message: expect.stringContaining("the cookie sid is not set") });
    expect(evaluated().at(-1)).toContain('"loggedInCookie":"sid"');
  });

  it("logged_in text: the page is opened again once, then needs_user when the text is still not there", async () => {
    pageText = "Sign in";
    const e = await failure(sender().send({ ...REQ, logged_in: { text: "Log out" }, login_check: "/me" }));
    expect(e).toMatchObject({ cause: "needs_user", message: expect.stringContaining('does not show "Log out"') });
    expect(navigated.map((n) => n.url)).toEqual(["https://x.test/me"]);   // a fresh tab is not opened twice
    pageText = "Log out";
    expect(await sender().send({ ...REQ, logged_in: { text: "Log out" }, login_check: "/me" })).toMatchObject({ status: 200 });
  });

  describe("automatic sign-in (design 2026-12-19-session-auto-login)", () => {
    const LOGIN_REQ: SiteRequest = { ...REQ, login: { url: "/menu", click: ["Sign in", "With Naver"] } };
    let clicked: string[];
    let signedIn: boolean;
    beforeEach(() => {
      clicked = []; signedIn = false;
      tabAnswer = () => signedIn ? answer({ status: 200, headers: {}, body: Buffer.from("{}").toString("base64"), url: REQ.url, ms: 5 }) : answer({ missing: ["cookie:accessToken_"] });
      backend.answer("Runtime.evaluate", (_tab, _s, p) => {
        const e = (p as { expression: string }).expression;
        if (e.includes("scrollIntoView")) { const t = JSON.parse(/\)\((".*")\)$/.exec(e)![1]!) as string; clicked.push(t); if (t === "With Naver") signedIn = true; return answer(true); }
        if (e.includes("input[type=password]")) return answer(false);
        if (e === "location.href") return answer("https://nid.x.test/login");
        if (e.includes('"checkOnly":true')) return answer(signedIn ? { ready: true } : { missing: ["cookie:accessToken_"] });
        return tabAnswer();
      });
    });

    it("signed out: presses the steps, opens the site again and sends once more; the steps come back for the audit", async () => {
      const a = await sender().send(LOGIN_REQ);
      expect(a).toMatchObject({ status: 200, signed_in: ['opened /menu', 'pressed "Sign in"', 'pressed "With Naver"', "signed in"] });
      expect(clicked).toEqual(["Sign in", "With Naver"]);
      expect(navigated.map((n) => n.url)).toEqual(["https://x.test/", "https://x.test/menu", "https://x.test/"]);
    });

    it("the pop-up the last step opened is closed once the tab is signed in; one left open while signing in stays", async () => {
      const popupAt = (opener: number, id: number, url: string): void => {
        backend.tabList.push(tabOf(id, { url, openerTabId: opener }));
        backend.emit({ kind: "tab", what: "created", tab: tabOf(id, { url, openerTabId: opener }), via: "tabs.onCreated", armed: { targetId: `T${id}`, armed: true } });
      };
      let delay = 0;
      backend.answer("Runtime.evaluate", (tab, _s, p) => {
        const e = (p as { expression: string }).expression;
        if (e.includes("scrollIntoView")) {
          const t = JSON.parse(/\)\((".*")\)$/.exec(e)![1]!) as string; clicked.push(t);
          if (t === "With Naver") { popupAt(tab, 700, "https://x.test/socialLoginPop.html"); delay = 2; }
          return answer(true);
        }
        if (e.includes("input[type=password]")) return answer(false);
        if (e.includes('"checkOnly":true')) { if (delay > 0 && --delay === 0) signedIn = true; return answer(signedIn ? { ready: true } : { missing: ["cookie:accessToken_"] }); }
        return tabAnswer();
      });
      const a = await sender().send(LOGIN_REQ);
      expect(a).toMatchObject({ status: 200, signed_in: expect.arrayContaining(["followed the sign-in pop-up", "signed in", "closed the sign-in pop-up"]) });
      expect(backend.calls).toContain("closeTab(700)");
      expect(backend.tabList.some((t) => t.tabId === 700)).toBe(false);
    });

    it("a pop-up is left open when the sign-in does not finish (the user may need it)", async () => {
      backend.answer("Runtime.evaluate", (tab, _s, p) => {
        const e = (p as { expression: string }).expression;
        if (e.includes("scrollIntoView")) {
          const t = JSON.parse(/\)\((".*")\)$/.exec(e)![1]!) as string; clicked.push(t);
          if (t === "With Naver") { backend.tabList.push(tabOf(701, { url: "https://x.test/pop", openerTabId: tab })); backend.emit({ kind: "tab", what: "created", tab: tabOf(701, { url: "https://x.test/pop", openerTabId: tab }), via: "tabs.onCreated", armed: { targetId: "T701", armed: true } }); }
          return answer(true);
        }
        if (e.includes("input[type=password]")) return answer(false);
        return answer({ missing: ["cookie:accessToken_"] });
      });
      expect(await failure(sender().send(LOGIN_REQ))).toMatchObject({ cause: "needs_user" });
      expect(backend.calls).not.toContain("closeTab(701)");
    });

    it("still signed out after the steps: needs_user saying what was tried; nothing is tried twice", async () => {
      backend.answer("Runtime.evaluate", (_tab, _s, p) => {
        const e = (p as { expression: string }).expression;
        if (e.includes("scrollIntoView")) { clicked.push("x"); return answer(true); }
        if (e.includes("input[type=password]")) return answer(false);
        return answer({ missing: ["cookie:accessToken_"] });
      });
      const e = await failure(sender().send(LOGIN_REQ));
      expect(e).toMatchObject({ cause: "needs_user", message: expect.stringContaining("still signed out after the automatic sign-in") });
      expect(JSON.stringify(e.extra)).toContain("Sonbal tried to sign in by itself");
      expect(JSON.stringify(e.extra)).toContain("not signed in 0 s after the last step");
      expect(clicked).toHaveLength(2);
    });

    it("no login steps, or the setting off (no login on the request): needs_user at once, nothing pressed", async () => {
      expect(await failure(sender().send(REQ))).toMatchObject({ cause: "needs_user" });
      expect(clicked).toEqual([]);
      expect(navigated.map((n) => n.url)).toEqual(["https://x.test/"]);
    });

    it("no click: the login address is a form, filled by signIn; a step only the user can do is needs_user", async () => {
      signedIn = false;
      const form: SiteRequest = { ...REQ, connector: "naverland", login: { url: "https://nid.x.test/login" } };
      let n = 0;
      const ok = await sender({ signIn: () => { signedIn = true; n++; return { state: "signed_in", method: "chrome", site: "x", origin: "x", hints: [] }; } }).send(form);
      expect(ok).toMatchObject({ status: 200, signed_in: ["opened /login", "filled the sign-in form on nid.x.test (the tab): signed_in"] });
      expect(n).toBe(1);
      expect(signIns).toEqual(["https://nid.x.test/login"]);
      signedIn = false;
      const e = await failure(sender({ signIn: () => ({ state: "needs_user", asks: "captcha", method: "chrome", site: "x", origin: "x", hints: [] }) }).send({ ...form, connector: "naverland2" }));
      expect(e).toMatchObject({ cause: "needs_user", message: expect.stringContaining("captcha") });
    });

    it("login.signed_out: a 200 answer whose body has that text counts as signed out; other answers are left alone", async () => {
      const body = (t: string): string => Buffer.from(t).toString("base64");
      let calls = 0;
      tabAnswer = () => answer({ status: 200, headers: {}, body: body(++calls === 1 ? '{"isSuccess":false,"detailCode":"1002","result":{"isLogin":false}}' : '{"isSuccess":true}'), url: REQ.url, ms: 1 });
      const req: SiteRequest = { ...LOGIN_REQ, connector: "kso", login: { url: "/menu", click: ["Sign in", "With Naver"], signed_out: '"isLogin":false' } };
      expect(await sender().send(req)).toMatchObject({ status: 200, signed_in: expect.any(Array) });
      expect(calls).toBe(2);
      calls = 1;   // every answer is the signed-in one now: no sign-in, one request
      const plain = await sender().send({ ...req, connector: "kso2" });
      expect(plain).toMatchObject({ status: 200 });
      expect(plain).not.toHaveProperty("signed_in");
      expect(calls).toBe(2);
    });

    it("a 401 answer counts as signed out when the request carries login steps", async () => {
      let calls = 0;
      tabAnswer = () => (++calls === 1 ? answer({ status: 401, headers: {}, body: "", url: REQ.url, ms: 1 }) : answer({ status: 200, headers: {}, body: "", url: REQ.url, ms: 1 }));
      expect(await sender().send({ ...LOGIN_REQ, connector: "k401" })).toMatchObject({ status: 200, signed_in: expect.any(Array) });
    });
  });

  it("a 401 for a site without login steps asks the user to sign in there", async () => {
    tabAnswer = () => answer({ status: 401, headers: {}, body: "", url: REQ.url, ms: 1 });
    expect(await failure(sender().send({ ...REQ, connector: "k401n" }))).toMatchObject({ cause: "needs_user", extra: { next_steps: expect.arrayContaining([expect.stringContaining("Ask the user to sign in")]) } });
  });

  it("the browser's fetch error is unreachable, a big body bad_request with the setting, a script error upstream_error", async () => {
    tabAnswer = () => answer({ error: "Failed to fetch" });
    expect(await failure(sender().send(REQ))).toMatchObject({ cause: "unreachable", message: expect.stringMatching(/Failed to fetch.*connection/) });
    tabAnswer = () => answer({ tooLarge: 5000 });
    expect(await failure(sender().send(REQ))).toMatchObject({ cause: "bad_request", extra: { setting: "web.max_bytes" } });
    tabAnswer = () => ({ exceptionDetails: { text: "Uncaught", exception: { description: "ReferenceError: x" } } });
    expect(await failure(sender().send(REQ))).toMatchObject({ cause: "upstream_error" });
  });

  it("without the browser tools (no browser on this daemon): no_browser", async () => {
    const s = new TabSiteSender({ tools: () => undefined });
    expect(await failure(s.send(REQ))).toMatchObject({ cause: "no_browser" });
  });

  it("the session ends after it was not used for idleMs", async () => {
    await sender({ idleMs: 50 }).send(REQ);
    const key = { client: SITE_CLIENT, name: siteSessionName("kbland") };
    expect(tools.get(key)).toBeDefined();
    await new Promise((r) => setTimeout(r, 300));
    expect(tools.get(key)).toBeUndefined();
  });

  it("session names stay within the browser session name rules", () => {
    expect(siteSessionName("kbland")).toBe("conn-kbland");
    expect(siteSessionName("a_very_long_connector_id_beyond_the_limit")).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
  });
});
