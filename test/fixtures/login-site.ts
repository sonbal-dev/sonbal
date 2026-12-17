// A loopback sign-in site for the B3 end-to-end test (test/e2e/browser-secrets.test.ts), ported from the Task 1 field
// facts' login-site.mjs. One server listens on 127.0.0.1 and [::1] on the same port, so `A` and `B` are two origins. Test
// values only: the accounts and the TOTP seed are the test's own (the seed is RFC 6238's published one).
//
// Pages:
//   /login          user + password (id u, p), POST /login -> /home when the account is known, else the page with an error
//   /totp-login     the same form, then /code asks for a code; the code must be the seed's code of this 30 s step (+-1)
//   /code           the code step (id code, autocomplete one-time-code) -> /home when right
//   /home           "Signed in" (cookie `u`)
//   /frames         a top password field (id top), a same-origin and a cross-origin iframe holding /frame-child (id c)
//   /popup-opener   a button (id open) that opens /popup (a password field, id pw) in a pop-up
//   /plain          a text field (id plain) that takes its value from the address's fragment
//   /one            the plain sign-in form again, for a saved password (autocomplete attributes as in /login)
//   /forged         a password field (id p) on a page whose JS fakes activeElement/contentDocument to claim the other origin
// Every password-like input reports what it holds to /typed (the test reads `typed`), and every form post is kept in
// `received`, so a test can say "the site was sent nothing".
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseTotp, totpCode } from "../../src/core/totp.js";

/** RFC 6238's published seed (the ASCII key "12345678901234567890"), as base32. */
export const TOTP_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

export interface Received { origin: string; path: string; fields: Record<string, string> }
export interface Typed { origin: string; id: string; value: string }

export interface LoginSite {
  port: number;
  /** http://127.0.0.1:<port> and http://[::1]:<port> (the same one when IPv6 loopback is not available). */
  A: string; B: string;
  /** Known accounts: user name to password. */
  accounts: Map<string, string>;
  received: Received[];
  typed: Typed[];
  close(): Promise<void>;
}

const page = (title: string, body: string, script = ""): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px sans-serif;padding:20px">${body}<script>
const report = (e) => { try { fetch("/typed", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: e.target.id, value: e.target.value }) }); } catch {} };
document.addEventListener("input", report, true);${script}</script></body>`;
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const field = (id: string, label: string, type = "text", extra = ""): string => `<p><label>${label} <input id="${id}" name="${id}" type="${type}" ${extra}></label></p>`;

const readBody = (req: IncomingMessage): Promise<string> => new Promise((ok) => { let b = ""; req.setEncoding("utf8").on("data", (d: string) => { b += d; }).on("end", () => ok(b)); });
const cookieOf = (req: IncomingMessage, name: string): string | undefined => new RegExp(`(?:^|; )${name}=([^;]*)`).exec(req.headers.cookie ?? "")?.[1];

export async function startLoginSite(o: { accounts?: Record<string, string> } = {}): Promise<LoginSite> {
  const origins = { v4: "", v6: "" };
  const site: LoginSite = {
    port: 0, A: "", B: "", accounts: new Map(Object.entries(o.accounts ?? {})), received: [], typed: [],
    close: async () => { await Promise.all(servers.map((s) => new Promise<void>((ok) => { s.closeAllConnections(); s.close(() => ok()); }))); },
  };
  const selfOf = (req: IncomingMessage): string => (String(req.headers.host).startsWith("[") ? origins.v6 : origins.v4);
  const otherOf = (req: IncomingMessage): string => (String(req.headers.host).startsWith("[") ? origins.v4 : origins.v6);
  const codeOk = (code: string): boolean => {
    const spec = parseTotp(TOTP_SEED);
    return [-30_000, 0, 30_000].some((d) => totpCode(spec, Date.now() + d).code === code);
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = new URL(req.url ?? "/", "http://x");
    const origin = selfOf(req);
    const send = (title: string, body: string, status = 200, headers: Record<string, string> = {}, script = ""): void => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers });
      res.end(page(title, body, script));
    };
    const go = (to: string, headers: Record<string, string> = {}): void => { res.writeHead(303, { location: to, "cache-control": "no-store", ...headers }); res.end(); };
    const form = (inner: string, action: string): string => `<form method="post" action="${action}"><h1>Sign in</h1>${inner}</form>`;

    if (req.method === "POST") {
      const body = await readBody(req);
      if (u.pathname === "/typed") {
        try { const t = JSON.parse(body) as { id: string; value: string }; site.typed.push({ origin: String(req.headers.origin ?? origin), id: t.id, value: t.value }); } catch { /* not ours */ }
        res.writeHead(204); res.end(); return;
      }
      const fields = Object.fromEntries(new URLSearchParams(body));
      site.received.push({ origin, path: u.pathname, fields });
      if (u.pathname === "/login" || u.pathname === "/totp-login") {
        const good = site.accounts.get(fields.u ?? "") === fields.p && fields.p !== undefined;
        if (!good) return send("Sign in", `<p role="alert" class="error">Incorrect user name or password.</p>${form(field("u", "User", "text", 'autocomplete="username"') + field("p", "Password", "password", 'autocomplete="current-password"') + '<p><button id="go" type="submit">Sign in</button></p>', u.pathname)}`, 200);
        return u.pathname === "/login" ? go("/home", { "set-cookie": `u=${encodeURIComponent(fields.u!)}; Path=/` }) : go("/code", { "set-cookie": "stage=code; Path=/" });
      }
      if (u.pathname === "/code") {
        if (!codeOk(fields.code ?? "")) return send("Verify", `<p role="alert" class="error">That code is not right.</p>${form(field("code", "Code", "text", 'inputmode="numeric" autocomplete="one-time-code" maxlength="6"') + '<p><button id="verify" type="submit">Verify</button></p>', "/code")}`, 200);
        return go("/home", { "set-cookie": "u=totp-user; Path=/" });
      }
      res.writeHead(404); res.end(); return;
    }

    switch (u.pathname) {
      case "/login": case "/one":
        return send("Sign in", form(field("u", "User", "text", 'autocomplete="username"') + field("p", "Password", "password", 'autocomplete="current-password"') + '<p><button id="go" type="submit">Sign in</button></p>', "/login"));
      case "/totp-login":
        return send("Sign in", form(field("u", "User", "text", 'autocomplete="username"') + field("p", "Password", "password", 'autocomplete="current-password"') + '<p><button id="go" type="submit">Sign in</button></p>', "/totp-login"));
      case "/code":
        return send("Verify", form(field("code", "Code", "text", 'inputmode="numeric" autocomplete="one-time-code" maxlength="6"') + '<p><button id="verify" type="submit">Verify</button></p>', "/code"));
      case "/home":
        return send("Home", `<h1 id="ok">Signed in</h1><p id="who">${esc(decodeURIComponent(cookieOf(req, "u") ?? "nobody"))}</p>`);
      case "/frames":
        return send("Frames", `<p><label>Top <input id="top" type="password" aria-label="Top password"></label></p>
          <p>same-origin:<br><iframe id="same" src="${origin}/frame-child?n=same" width="420" height="70"></iframe></p>
          <p>cross-origin:<br><iframe id="cross" src="${otherOf(req)}/frame-child?n=cross" width="420" height="70"></iframe></p>`);
      case "/frame-child":
        return send("Child", `<input id="c" type="password" aria-label="Child password ${esc((u.searchParams.get("n") ?? "").replace(/[^a-z]/g, ""))}">`);
      case "/forged":
        // A hostile page (I1): its own JS claims the focus is in a frame of the other origin, holding a password field.
        return send("Forged", `<p><label>Password <input id="p" type="password" aria-label="Password"></label></p>`, 200, {}, `
const fakeDoc = { activeElement: { tagName: "INPUT", type: "password", disabled: false, readOnly: false, value: "", select() {} }, defaultView: { location: { origin: ${JSON.stringify(otherOf(req))} }, getSelection() { return { removeAllRanges() {}, addRange() {} }; } }, hasFocus: () => true, createRange() { return { selectNodeContents() {} }; } };
const fake = { tagName: "IFRAME", contentDocument: fakeDoc };
Object.defineProperty(Document.prototype, "activeElement", { get() { return fake; }, configurable: true });
Object.defineProperty(HTMLIFrameElement.prototype, "contentDocument", { get() { return fakeDoc; }, configurable: true });`);
      case "/popup-opener":
        return send("Opener", `<button id="open" onclick="window.open('/popup', 'pp', 'width=420,height=200')">Open</button>`);
      case "/popup":
        return send("Popup", `<p><label>Popup <input id="pw" type="password" aria-label="Popup password"></label></p>`);
      case "/plain":
        return send("Plain", `<p><label>Plain <input id="plain" type="text" aria-label="Plain field"></label></p>`, 200, {}, `document.getElementById("plain").value = decodeURIComponent(location.hash.slice(1));`);
      default: res.writeHead(404); res.end();
    }
  };

  const s4: Server = createServer((q, r) => { void handler(q, r); });
  await new Promise<void>((ok, no) => { s4.once("error", no); s4.listen(0, "127.0.0.1", ok); });
  site.port = (s4.address() as AddressInfo).port;
  const servers: Server[] = [s4];
  const s6: Server = createServer((q, r) => { void handler(q, r); });
  try { await new Promise<void>((ok, no) => { s6.once("error", no); s6.listen(site.port, "::1", ok); }); servers.push(s6); } catch { /* IPv6 loopback is not available */ }
  origins.v4 = site.A = `http://127.0.0.1:${site.port}`;
  origins.v6 = site.B = servers.length > 1 ? `http://[::1]:${site.port}` : site.A;
  return site;
}
