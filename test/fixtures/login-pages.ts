// Sign-in pages for the sign-in flow's tests (B3 Task 11): one-step, two-step, OTP, a refused password, CAPTCHA, an SPA
// that re-renders its form, and a step on another origin. `LoginSite` plays them on a FakeBackend as a browser would for
// the commands the flow sends: the snapshot, DOM.querySelector / DOM.getBoxModel, mouse presses (focus, buttons),
// Input.insertText, the Enter key, and the constant probes (focus, read-back, autofill). Test values only.
import { AUTOFILL_PROBE } from "../../src/web/control/autofill.js";
import { AUTOFILL_STATE_PROBE, BASE_PROBE_HEAD, fieldFilledProbe, fieldValueProbe } from "../../src/web/control/login.js";
import { FOCUS_CLEAR_PROBE, FOCUS_PROBE, VERIFY_PROBE } from "../../src/web/control/secret-input.js";
import { parsePage, visibleText } from "../../src/web/detect.js";
import type { FakeBackend } from "../helpers/fake-backend.js";

export interface FixturePage {
  url: string;
  title?: string;
  /** The page's markup (the body's content). */
  body: string;
  /** The text fields by selector, with their input type, in the page's order. */
  fields?: Record<string, string>;
  /** Clickable buttons by selector. */
  buttons?: string[];
  /** A submit (a button press or Enter in a field): `via` is the button's selector or "Enter". */
  submit?: (site: LoginSite, via: string) => void;
  /** Text was typed into a field. */
  input?: (site: LoginSite, field: string) => void;
}

export interface Typed { field: string; text: string; url: string }

const BOX_TOP = 10;
const BOX_STEP = 40;

export class LoginSite {
  page: FixturePage;
  values: Record<string, string> = {};
  focused: string | undefined;
  private selected = false;
  private version = 1;
  /** Every Input.insertText, with the field it went into. */
  readonly typed: Typed[] = [];
  /** Every element pressed (fields and buttons), and "Enter" for the key. */
  readonly clicks: string[] = [];
  /** The document as a probe changed it (attributes it set), until the page changes. */
  private changed: { version: number; html: string } | undefined;
  /** A navigation the page makes later: after this many more snapshots (a slow server after a submit). */
  private later: { looks: number; url: string } | undefined;
  /** Chrome's fill of a saved login: hidden from scripts until a press on one of its fields (F2). */
  autofill: { user: string; password: string; userField: string; passwordField: string; revealed: boolean } | undefined;

  constructor(private readonly backend: FakeBackend, private readonly pages: Record<string, FixturePage>, start: string) {
    this.page = this.find(start);
    this.install();
  }

  private find(url: string): FixturePage {
    const p = this.pages[url];
    if (!p) throw new Error(`no fixture page ${url}`);
    return p;
  }

  /** The page moves to `url` (a navigation): values and focus reset. */
  go(url: string): void {
    this.page = this.find(url);
    this.values = {};
    this.focused = undefined;
    this.version++;
  }

  /** The page moves to `url` after `looks` more snapshots still show the current page. */
  goLater(url: string, looks: number): void { this.later = { looks, url }; }

  /** The page replaces its form (an SPA re-render) with `next`, keeping the values by position. */
  rerender(next: FixturePage): void {
    const old = Object.keys(this.page.fields ?? {});
    const now = Object.keys(next.fields ?? {});
    const values: Record<string, string> = {};
    old.forEach((k, i) => { if (now[i] !== undefined && this.values[k] !== undefined) values[now[i]!] = this.values[k]!; });
    this.page = next;
    this.values = values;
    this.focused = undefined;
    this.version++;
  }

  private elements(): string[] { return [...Object.keys(this.page.fields ?? {}), ...(this.page.buttons ?? [])]; }
  get origin(): string { return new URL(this.page.url).origin; }
  html(): string {
    if (this.changed?.version === this.version) return this.changed.html;
    return `<!doctype html><html><head><title>${this.page.title ?? "Sign in"}</title></head><body>${this.page.body}</body></html>`;
  }

  /** Runs a probe that changes the document (the sign-in baseline) on the page's markup; later snapshots show the change. */
  private runOnPage(expression: string): unknown {
    const doc = parsePage(this.html());
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const value = new Function("document", `return ${expression}`)(doc) as unknown;
    this.changed = { version: this.version, html: `<!doctype html>${doc.documentElement!.outerHTML}` };
    return value;
  }

  private install(): void {
    const b = this.backend;
    b.snapshotAnswer = () => {
      if (this.later && this.later.looks-- <= 0) { const u = this.later.url; this.later = undefined; this.go(u); }
      const html = this.html();
      const text = visibleText(html);
      return { main: { url: this.page.url, html, shadowRoots: 0, title: this.page.title ?? "Sign in", contentType: "text/html", text, status: 200, images: 0 }, frames: [] };
    };
    b.answer("DOM.getDocument", () => ({ root: { nodeId: 1 } }));
    b.answer("DOM.querySelector", (_t, _s, p) => {
      const i = this.elements().indexOf((p as { selector: string }).selector);
      return { nodeId: i < 0 ? 0 : this.version * 1000 + i };
    });
    b.answer("DOM.getBoxModel", (_t, _s, p) => {
      const id = (p as { nodeId: number }).nodeId;
      if (Math.floor(id / 1000) !== this.version) throw new Error("Could not find node with given id");
      const y = BOX_TOP + (id % 1000) * BOX_STEP;
      return { model: { content: [10, y, 110, y, 110, y + 30, 10, y + 30], width: 100, height: 30 } };
    });
    b.answer("Input.dispatchMouseEvent", (_t, _s, p) => {
      const e = p as { type: string; y: number };
      if (e.type !== "mousePressed") return {};
      const el = this.elements()[Math.floor((e.y - BOX_TOP) / BOX_STEP)];
      if (el === undefined) return {};
      this.clicks.push(el);
      if (this.page.fields?.[el] !== undefined) {
        this.focused = el;
        if (this.autofill && (el === this.autofill.userField || el === this.autofill.passwordField)) this.autofill.revealed = true;
      } else this.page.submit?.(this, el);
      return {};
    });
    b.answer("Input.insertText", (_t, _s, p) => {
      const text = (p as { text: string }).text;
      const f = this.focused;
      if (f === undefined) return {};
      this.values[f] = this.selected ? text : (this.values[f] ?? "") + text;
      this.selected = false;
      this.typed.push({ field: f, text, url: this.page.url });
      this.page.input?.(this, f);
      return {};
    });
    b.answer("Input.dispatchKeyEvent", (_t, _s, p) => {
      const e = p as { type: string; key?: string };
      if (e.type === "keyDown" && e.key === "Enter") { this.clicks.push("Enter"); this.page.submit?.(this, "Enter"); }
      return {};
    });
    // The browser's frame tree: where the secret probes take the origin from (never from the page's answer).
    b.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: this.origin, url: this.page.url } } }));
    b.answer("Runtime.evaluate", (_t, _s, p) => {
      const expr = (p as { expression: string }).expression;
      if (expr.startsWith(BASE_PROBE_HEAD)) return { result: { value: this.runOnPage(expr) } };
      const f = this.focused;
      if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) {
        if (expr === FOCUS_CLEAR_PROBE && f !== undefined) this.selected = true;
        return { result: { value: f !== undefined
          ? { frame: false, hasFocus: true, origin: this.origin, tag: "INPUT", type: this.page.fields![f], editable: true, cleared: expr === FOCUS_CLEAR_PROBE }
          : { frame: false, hasFocus: true, origin: this.origin, tag: "BODY", editable: false } } };
      }
      if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: f !== undefined ? this.values[f] ?? "" : "" } } };
      const a = this.autofill;
      if (expr === AUTOFILL_PROBE) return { result: { value: a?.revealed && this.page.fields?.[a.passwordField] !== undefined ? [a.password] : [] } };
      if (expr === AUTOFILL_STATE_PROBE) return { result: { value: a && this.page.fields?.[a.passwordField] !== undefined ? 1 : 0 } };
      for (const sel of Object.keys(this.page.fields ?? {})) {
        if (expr === fieldFilledProbe(sel)) return { result: { value: a !== undefined && sel === a.userField } };
        if (expr !== fieldValueProbe(sel)) continue;
        if (a?.revealed && sel === a.userField) return { result: { value: a.user } };
        return { result: { value: this.values[sel] ?? "" } };
      }
      return { result: { value: true } };
    });
  }
}

const form = (inner: string): string => `<h1>Sign in</h1><form action="/session" method="post">${inner}</form>`;
const user = (id = "user"): string => `<label>User <input id="${id}" name="username" type="text" autocomplete="username"></label>`;
const password = (id = "password"): string => `<label>Password <input id="${id}" name="password" type="password" autocomplete="current-password"></label>`;
const button = (id: string, text: string): string => `<button id="${id}" type="submit">${text}</button>`;

/** The pages of one fixture site at `origin`, keyed by address. `check` judges the values a submit sends. */
export function loginPages(origin: string, o: {
  check?: (values: Record<string, string>) => boolean;
  /** The second step lives here (another origin). */
  stepOrigin?: string;
  /** What a submit with good values leads to: the home page, or a step that asks for more. */
  after?: "home" | "otp" | "captcha" | "passkey";
  /** The OTP page accepts this code. */
  code?: () => string;
} = {}): Record<string, FixturePage> {
  const ok = o.check ?? (() => true);
  const step = o.stepOrigin ?? origin;
  const next = (s: LoginSite): void => s.go(o.after === "otp" ? `${origin}/otp` : o.after === "captcha" ? `${origin}/captcha` : o.after === "passkey" ? `${origin}/passkey` : `${origin}/home`);
  // A sign-in page with a fixed help line that reads like an error, or a CAPTCHA holder, before anything is sent; the
  // server answers slowly (the first look after the submit still shows the page).
  const noisy = (path: string, noise: string): FixturePage => ({
    url: `${origin}${path}`, body: form(`${noise}${user()}${password()}${button("go", "Sign in")}`),
    fields: { "#user": "text", "#password": "password" }, buttons: ["#go"],
    submit: (s) => (ok(s.values) ? s.goLater(`${origin}/home`, 1) : s.go(`${origin}/login-error`)),
  });
  const pages: Record<string, FixturePage> = {
    [`${origin}/login`]: {
      url: `${origin}/login`, body: form(`${user()}${password()}${button("go", "Sign in")}`),
      fields: { "#user": "text", "#password": "password" }, buttons: ["#go"],
      submit: (s) => (ok(s.values) ? next(s) : s.go(`${origin}/login-error`)),
    },
    [`${origin}/login-error`]: {
      url: `${origin}/login-error`,
      body: `<div role="alert" class="error">Incorrect password for test-user. Try again.</div>${form(`${user()}${password()}${button("go", "Sign in")}`)}`,
      fields: { "#user": "text", "#password": "password" }, buttons: ["#go"],
      // A failure shows this page again: a new document with the same message.
      submit: (s) => (ok(s.values) ? next(s) : s.go(`${origin}/login-error`)),
    },
    [`${origin}/two-step`]: {
      url: `${origin}/two-step`, body: form(`${user("email")}${button("next", "Next")}`),
      fields: { "#email": "text" }, buttons: ["#next"],
      submit: (s) => s.go(`${step}/two-step/password`),
    },
    [`${step}/two-step/password`]: {
      url: `${step}/two-step/password`, body: form(`${password("pw2")}${button("go2", "Sign in")}`),
      fields: { "#pw2": "password" }, buttons: ["#go2"],
      submit: (s) => next(s),
    },
    [`${origin}/otp`]: {
      url: `${origin}/otp`, title: "Two-step verification",
      body: `<h1>Enter the code</h1><form><input id="code" name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6"><button id="verify" type="submit">Verify</button></form>`,
      fields: { "#code": "text" }, buttons: ["#verify"],
      submit: (s) => { if (o.code && s.values["#code"] === o.code()) s.go(`${origin}/home`); },
    },
    [`${origin}/captcha`]: {
      url: `${origin}/captcha`, title: "Security check",
      body: `<h1>One more step</h1><div class="g-recaptcha" data-sitekey="test"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=test"></iframe></div><p>I'm not a robot</p>`,
    },
    [`${origin}/passkey`]: { url: `${origin}/passkey`, title: "Verify it's you", body: `<h1>Verify it's you</h1><p>Use your passkey to continue.</p><button id="pk">Continue</button>` },
    [`${origin}/home`]: {
      url: `${origin}/home`, title: "Home",
      body: `<h1>Welcome back</h1><p>Your dashboard.</p><a href="/logout">Sign out</a><form class="newsletter"><input type="email" name="email" placeholder="Your e-mail"><button>Subscribe</button></form>`,
    },
    [`${origin}/front-ways`]: { url: `${origin}/front-ways`, title: "Portal", body: `<a href="/ways">Log in</a>` },
    [`${origin}/ways`]: { url: `${origin}/ways`, title: "Choose", body: `<button id="by-phone">Sign in with your phone</button><button id="by-id">Sign in with email</button>`, buttons: ["#by-phone", "#by-id"], submit: (s, via) => { if (via === "#by-id") s.go(`${origin}/login`); } },
    // A front page with a small form of its own, and a link to the sign-in page.
    [`${origin}/front-form`]: {
      url: `${origin}/front-form`, title: "Board", body: `<header><a href="/login" hidden>Log in to go on</a></header>${form(`${user("fu")}${password("fp")}${button("fgo", "Log in")}`)}`,
      fields: { "#fu": "text", "#fp": "password" }, buttons: ["#fgo"],
    },
    // A front page whose header has the way in: a link, or a button that shows the form as a layer.
    [`${origin}/front`]: { url: `${origin}/front`, title: "Shop", body: `<header><a href="/login"><span>\ub85c\uadf8\uc778</span></a><a href="/join">Join</a></header><h1>Shop</h1>`, buttons: [] },
    [`${origin}/front-layer`]: {
      url: `${origin}/front-layer`, title: "Shop", body: `<header><button id="open">Log in</button></header><h1>Shop</h1>`, buttons: ["#open"],
      submit: (s) => s.go(`${origin}/login`),
    },
    [`${origin}/noisy-text`]: noisy("/noisy-text", `<p class="hint">Invalid characters are not allowed in the user name.</p>`),
    [`${origin}/noisy-captcha`]: noisy("/noisy-captcha", `<div class="captcha-holder"></div>`),
  };
  const spa2: FixturePage = {
    url: `${origin}/spa`, body: form(`${user("u2")}${password("p2")}${button("go-b", "Sign in")}`),
    fields: { "#u2": "text", "#p2": "password" }, buttons: ["#go-b"], submit: (s) => next(s),
  };
  // An SPA whose error line is already shown; a failed attempt replaces it with a new element of the same text.
  const spaError = (n: number): FixturePage => ({
    url: `${origin}/spa-error`,
    body: `<div id="err-${n}" role="alert" class="error">Incorrect password for test-user. Try again.</div>${form(`${user(`su${n}`)}${password(`sp${n}`)}${button(`sgo${n}`, "Sign in")}`)}`,
    fields: { [`#su${n}`]: "text", [`#sp${n}`]: "password" }, buttons: [`#sgo${n}`],
    submit: (s) => (ok(s.values) ? next(s) : s.rerender(spaError(n + 1))),
  });
  pages[`${origin}/spa-error`] = spaError(1);
  pages[`${origin}/spa`] = {
    url: `${origin}/spa`, body: form(`${user("u1")}${password("p1")}${button("go-a", "Sign in")}`),
    fields: { "#u1": "text", "#p1": "password" }, buttons: ["#go-a"], submit: (s) => next(s),
    input: (s, field) => { if (field === "#u1") s.rerender(spa2); },
  };
  return pages;
}
