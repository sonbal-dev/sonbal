// Loopback pages for the B4 end-to-end test (test/e2e/browser-input.test.ts). Test strings only.
//
//   /canvas    a canvas that logs keydown/keyup (key, code, shiftKey), pointerdown/pointerup with times, and draws typed characters
//   /remote    a fake remote-desktop client: logs `code` only, ignores a press released in under 50 ms, logs a paste event's
//              clipboardData text, and records document.visibilityState
//   /editor    a custom editor that refuses beforeinput of insertText and takes only a paste
//   /detect    F5's Runtime.enable check: an Error whose `name` getter a console client reads (the count is reported)
//   /frames    a page with a cross-origin iframe (?child=<the other host's origin>) holding /frame-child: a button that logs its click
//   /blocked   a static "Access Denied" page, a bot check by src/web/bot-check.ts's rules
//
// Every page reports what it saw to POST /log ({page, n, ev}); `site.of(page)` returns the events in the page's own order.
// The server listens on 127.0.0.1 only. `quiet` (127.0.0.1) and `loud` (localhost) are two hosts of the same server, so a test
// can name one in browser.quiet_sites and leave the other loud.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface InputLog { page: string; n: number; ev: Record<string, any> }
export interface DetectSample { t: number; hits: number }

export interface InputPages {
  port: number;
  /** http://127.0.0.1:<port>: the host a test puts in browser.quiet_sites. */
  quiet: string;
  /** http://localhost:<port>: the same server, a host nothing is quiet on. */
  loud: string;
  /** What the pages reported, in arrival order. */
  logs: InputLog[];
  /** The /detect page's reports of how many times a console client read its Error's accessor. */
  detect: DetectSample[];
  /** The events one page reported, in the page's own order (its sequence numbers). */
  of(page: string): Record<string, any>[];
  /** Forgets what `page` reported (and the detect samples for "detect"). */
  clear(page?: string): void;
  /** Accessor reads per second between `from` (ms epoch) and now, from the page's reports; undefined with fewer than two samples. */
  detectRate(from: number): number | undefined;
  close(): Promise<void>;
}

const page = (title: string, body: string, script: string, style = ""): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><style>html,body{margin:0}${style}</style><body>${body}<script>
const PAGE = ${JSON.stringify(title.toLowerCase())};
let seq = 0;
const L = (ev) => { try { fetch("/log", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ page: PAGE, n: seq++, ev }) }); } catch {} };
${script}</script></body>`;

const CANVAS = page("Canvas", `<canvas id="c" tabindex="0" width="500" height="200" style="display:block;border:1px solid #888"></canvas>`, `
const c = document.getElementById("c"), g = c.getContext("2d");
let text = "";
const draw = () => { g.clearRect(0, 0, 500, 200); g.font = "24px sans-serif"; g.fillText(text, 10, 50); };
c.addEventListener("keydown", (e) => {
  L({ type: "keydown", key: e.key, code: e.code, shift: e.shiftKey, trusted: e.isTrusted });
  if (e.key.length === 1 || (e.key.length === 2 && /[\\uD800-\\uDBFF]/.test(e.key[0]))) { text += e.key; draw(); L({ type: "drawn", text }); }
});
c.addEventListener("keyup", (e) => L({ type: "keyup", key: e.key, code: e.code, shift: e.shiftKey }));
document.addEventListener("pointerdown", (e) => { c.focus(); L({ type: "pointerdown", x: e.clientX, y: e.clientY, t: performance.now() }); });
document.addEventListener("pointerup", (e) => L({ type: "pointerup", x: e.clientX, y: e.clientY, t: performance.now() }));
`);

// A fake remote-desktop client. It forwards a press to the "remote PC" only when it was held for 50 ms (a real client's
// debounce, as the product's held click is for), logs key codes and no characters, and takes a paste as the clipboard text.
const REMOTE = page("Remote", `<div id="screen" tabindex="0" style="position:absolute;left:0;top:0;width:600px;height:400px;background:#234"></div>`, `
const s = document.getElementById("screen");
let down = null;
const vis = () => document.visibilityState;
L({ type: "visibility", state: vis() });
document.addEventListener("visibilitychange", () => L({ type: "visibility", state: vis() }));
document.addEventListener("keydown", (e) => { if (!e.repeat) L({ type: "key", code: e.code }); });
s.addEventListener("pointerdown", (e) => { s.focus(); down = { x: e.clientX, y: e.clientY, t: performance.now(), moves: [] }; });
s.addEventListener("pointermove", (e) => { if (down && e.buttons) down.moves.push({ x: e.clientX, y: e.clientY }); });
document.addEventListener("pointerup", (e) => {
  const d = down; down = null;
  if (!d) return;
  const held = performance.now() - d.t;
  if (held < 50) return;   // the remote client never saw a press this short
  L({ type: "down", x: d.x, y: d.y });
  for (const m of d.moves) L({ type: "move", x: m.x, y: m.y });
  L({ type: "up", x: e.clientX, y: e.clientY, held: Math.round(held) });
});
document.addEventListener("paste", (e) => { e.preventDefault(); L({ type: "paste", text: e.clipboardData.getData("text/plain"), visibility: vis(), trusted: e.isTrusted }); });
`);

// A custom editor the page-side setter does not know (no textarea, no editing host, no Monaco or CodeMirror): a focusable
// element that keeps its own model, takes text only from a paste, and refuses beforeinput of insertText.
const EDITOR = page("Editor", `<div id="ed" tabindex="0" role="textbox" aria-label="Custom editor" style="min-height:120px;width:500px;border:1px solid #888;font:16px monospace;white-space:pre-wrap"></div>`, `
const ed = document.getElementById("ed");
let model = "";
const show = () => { ed.textContent = model; L({ type: "model", text: model }); };
ed.addEventListener("beforeinput", (e) => { if (e.inputType === "insertText" || e.inputType === "insertLineBreak") e.preventDefault(); });
ed.addEventListener("paste", (e) => { e.preventDefault(); model = e.clipboardData.getData("text/plain"); show(); L({ type: "paste", text: model }); });
`);

// F5's check, as the field facts measured it: the accessor reads of a console client, counted and reported every 250 ms.
const DETECT = page("Detect", `<p><label>Detect field <input id="t" type="password" aria-label="Detect field"></label></p><p><button id="b" type="button">Press</button></p><p>Runtime.enable check</p>`, `
let hits = 0;
const mk = () => { const e = new Error("probe"); Object.defineProperty(e, "name", { get() { hits++; return "x"; } }); return e; };
setInterval(() => { for (const api of ["debug", "log", "error", "dir", "table", "warn", "info", "trace"]) { try { console[api](mk()); } catch (_) {} } }, 200);
setInterval(() => { try { fetch("/detect-hits", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ hits }) }); } catch (_) {} }, 250);
document.getElementById("b").addEventListener("click", () => L({ type: "clicked" }));
`);

// A page with a cross-origin iframe at an offset (the other host of the same server), for a click through a child session.
const frames = (child: string): string => page("Frames", `<div style="height:90px;padding:8px">Top of the page</div><iframe id="f" src="${child}/frame-child" style="position:absolute;left:60px;top:140px;width:320px;height:120px;border:1px solid #888"></iframe>`, ``);
const CHILD = page("Child", `<p><button id="cb" type="button" style="margin:10px;padding:10px">Child press</button></p>`, `document.getElementById("cb").addEventListener("click", (e) => L({ type: "clicked", x: e.clientX, y: e.clientY }));`);

const BLOCKED = `<!doctype html><meta charset="utf-8"><title>Access Denied</title><body><h1>Access Denied</h1><p>You don't have permission to access "http://site.example/" on this server.</p><p>Reference #18.4f2e1c</p></body>`;

const readBody = (req: IncomingMessage): Promise<string> => new Promise((ok) => { let b = ""; req.setEncoding("utf8").on("data", (d: string) => { b += d; }).on("end", () => ok(b)); });

export async function startInputPages(): Promise<InputPages> {
  const logs: InputLog[] = [];
  const detect: DetectSample[] = [];
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST") {
      const body = await readBody(req);
      try {
        const j = JSON.parse(body) as Record<string, any>;
        if (u.pathname === "/log") logs.push({ page: String(j.page), n: Number(j.n), ev: j.ev });
        else if (u.pathname === "/detect-hits") detect.push({ t: Date.now(), hits: Number(j.hits) });
      } catch { /* not ours */ }
      res.writeHead(204); res.end(); return;
    }
    const html = (s: string, status = 200): void => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(s); };
    switch (u.pathname) {
      case "/canvas": return html(CANVAS);
      case "/remote": return html(REMOTE);
      case "/editor": return html(EDITOR);
      case "/detect": return html(DETECT);
      case "/blocked": return html(BLOCKED);
      case "/frames": return html(frames(u.searchParams.get("child") ?? ""));
      case "/frame-child": return html(CHILD);
      case "/blank": return html(`<!doctype html><meta charset="utf-8"><title>Blank</title><body>blank</body>`);
      default: res.writeHead(404); res.end();
    }
  };
  const server: Server = createServer((q, r) => { void handler(q, r); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    port, quiet: `http://127.0.0.1:${port}`, loud: `http://localhost:${port}`, logs, detect,
    of: (p) => logs.filter((l) => l.page === p).sort((a, b) => a.n - b.n).map((l) => l.ev),
    clear: (p) => {
      if (p === undefined) { logs.length = 0; detect.length = 0; return; }
      for (let i = logs.length - 1; i >= 0; i--) if (logs[i]!.page === p) logs.splice(i, 1);
      if (p === "detect") detect.length = 0;
    },
    detectRate: (from) => {
      const s = detect.filter((d) => d.t >= from);
      if (s.length < 2) return undefined;
      const a = s[0]!, z = s[s.length - 1]!;
      return z.t > a.t ? ((z.hits - a.hits) * 1000) / (z.t - a.t) : undefined;
    },
    close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}
