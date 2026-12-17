// Loopback pages for the browser tools' end-to-end test (test/e2e/browser-tools.test.ts): a form with a normal and a
// password field, a two-level cross-origin iframe input, an attachment link, a file input, real Monaco, CodeMirror 6 and
// CodeMirror 5 pages (served from test/.cache/editors/, which scripts/editors-fetch.mjs fills), a page nested 120 deep,
// spike 3's dialog pages (test/fixtures/control-pages.ts's routes), a bot-check page that clears after 5 s and one that
// never clears, a PDF, a page taller than 2000 px, a page with an iframe for browser_read, a page with a link to an
// address the test names, and a page that holds a value the test registers in the vault. Nothing here reaches a real site.
//
// As in control-pages.ts, one server listens on 127.0.0.1 and [::1] on one port, so three origins share it:
//   A = http://127.0.0.1:<port>, B = http://localhost:<port>, C = http://[::1]:<port>.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import { controlRoutes } from "./control-pages.js";

/** The texts and values a test looks for. */
export const PAGE = {
  attachmentName: "report.txt",
  attachment: "Quarterly report, line one.\nLine two.\n",
  checked: "The check passed and this is the page.",
  iframeText: "This paragraph sits inside the frame of the read page.",
  readHeading: "A page with a frame",
  tallPx: 5000,
} as const;

/** The editor builds the editor pages need, under test/.cache/editors/. */
export const EDITOR_FILES = { monaco: "monaco/min/vs/loader.js", cm6: "cm6/cm6.js", cm5: "cm5/lib/codemirror.js" } as const;

/** A page; `head` holds tags put before the page's own script (editor builds). */
const html = (title: string, body: string, script = "", head: string[] = []): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:14px sans-serif">${body}${head.join("")}<script>${script}</script></body>`;
const status = `<p>Status: <b id="status">idle</b></p>`;
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** A one-page PDF with the text "PDF page" (hand-made; offsets are not checked by Chrome's viewer). */
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
  + "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n"
  + "4 0 obj<</Length 40>>stream\nBT /F1 18 Tf 20 40 Td (PDF page) Tj ET\nendstream endobj\n"
  + "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");

const MIME: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".json": "application/json" };

export interface ToolPages {
  port: number;
  A: string; B: string; C: string;
  /** The value /secret shows; the test sets it to the value it registered in the vault. */
  secret: string;
  /** Paths asked, in order (with the host). */
  hits: string[];
  close(): Promise<void>;
}

function routes(o: { A: string; B: string; C: string; pages: ToolPages }): Record<string, (q: URLSearchParams) => string> {
  const { A, B, C } = o;
  return {
    ...controlRoutes(A, B, C),
    // A form: a normal field and a password field; Send shows how many characters each holds (never the values).
    "/tform": () => html("Sign in form", `<h1>Sign in</h1><form id="f" onsubmit="event.preventDefault();document.getElementById('status').textContent='sent:'+this.user.value.length+'/'+this.pw.value.length">`
      + `<label>Name <input name="user" id="user"></label> <label>Password <input name="pw" id="pw" type="password"></label> <button id="send">Send</button></form>${status}`),
    // A two-level cross-origin iframe (A > B > C) whose input posts its value up to the top page's status.
    "/xframe": () => html("Checkout", `<h1>Checkout</h1>${status}<iframe id="pg" src="${B}/xframe-mid" width="520" height="260"></iframe>`,
      "addEventListener('message',(e)=>{if(typeof e.data==='string'&&e.data.startsWith('card:'))document.getElementById('status').textContent=e.data});"),
    "/xframe-mid": () => html("PG layer", `<h2>PG layer (B)</h2><iframe id="card" src="${C}/xframe-card" width="480" height="160"></iframe>`,
      "addEventListener('message',(e)=>{if(typeof e.data==='string'&&e.data.startsWith('card:'))parent.postMessage(e.data,'*')});"),
    "/xframe-card": () => html("Card company", `<h3>Card company (C)</h3><label>Card number <input id="cardno"></label><button id="ok">Pay</button>`,
      "document.getElementById('ok').onclick=()=>parent.postMessage('card:'+document.getElementById('cardno').value,'*');"),
    // An attachment link; the file itself is served by the handler (content-disposition: attachment).
    "/attach": () => html("Reports", `<h1>Reports</h1><a id="dl" href="/files/${PAGE.attachmentName}">Download the report</a>`),
    // A file input that shows the chosen files' names and sizes.
    "/upload": () => html("Upload", `<h1>Upload</h1><input type="file" id="file" multiple aria-label="File">${status}`,
      "document.getElementById('file').onchange=async(e)=>{const fs=[...e.target.files];const parts=await Promise.all(fs.map(async(f)=>f.name+':'+(await f.text()).length));document.getElementById('status').textContent='files:'+parts.join(',')};"),
    // Real editors, from the cached builds.
    "/monaco": () => html("Monaco", `<h1>Monaco</h1><div id="ed" style="width:600px;height:240px;border:1px solid #888"></div>`,
      "require.config({paths:{vs:'/editors/monaco/min/vs'}});require(['vs/editor/editor.main'],()=>{window.ed=monaco.editor.create("
      + "document.getElementById('ed'),{value:'start',language:'javascript',autoClosingBrackets:'always',autoClosingQuotes:'always'});document.title='Monaco ready'});",
      ['<script src="/editors/monaco/min/vs/loader.js"></script>']),
    "/cm6": () => html("CodeMirror 6", `<h1>CodeMirror 6</h1><div id="ed"></div>`,
      "window.view=new CM6.EditorView({doc:'start',parent:document.getElementById('ed')});document.title='CodeMirror 6 ready';",
      ['<script src="/editors/cm6/cm6.js"></script>']),
    "/cm5": () => html("CodeMirror 5", `<h1>CodeMirror 5</h1><textarea id="ta">start</textarea>`,
      "window.cm=CodeMirror.fromTextArea(document.getElementById('ta'),{lineNumbers:true,autoCloseBrackets:true});document.title='CodeMirror 5 ready';",
      ['<link rel="stylesheet" href="/editors/cm5/lib/codemirror.css">', '<script src="/editors/cm5/lib/codemirror.js"></script>']),
    // A bot check that clears itself after 5 s (the way a challenge script replaces the page), and one that never does.
    "/check-clears": () => html("Just a moment...", "<h1>Just a moment...</h1><p>Checking your browser before accessing the site.</p>",
      "setTimeout(()=>location.replace('/checked'),5000);"),
    "/checked": () => html("Checked", `<h1>Welcome</h1><p>${PAGE.checked}</p>`),
    "/check-never": () => html("Just a moment...", "<h1>Just a moment...</h1><p>Checking your browser before accessing the site.</p>"),
    // Taller than 2000 px.
    "/tall": () => html("Tall", `<div style="height:${PAGE.tallPx}px;background:linear-gradient(#fff,#9cf)"><h1>Tall page</h1></div>`),
    // A page with a frame (same origin, so read_url and browser_read both see its text).
    "/read": () => html("Frame page", `<h1>${PAGE.readHeading}</h1><p>The page around the frame has a paragraph of its own, long enough to be the article text that both readers keep. See <a href="${A}/wiki/%EC%84%9C%EC%9A%B8?utm_source=x">서울</a>.</p>`
      + `<iframe src="${A}/read-frame" width="500" height="120"></iframe>`),
    "/read-frame": () => html("Frame", `<p>${PAGE.iframeText}</p>`),
    // A link to the address in ?to= (the test passes its daemon's admin page).
    "/link": (q) => html("Links", `<h1>Links</h1><a id="go" href="${esc(q.get("to") ?? "/blank")}">Go there</a>`),
    // A page that shows the registered value in its text.
    "/secret": () => html("Account", `<h1>Account</h1><p id="key">Account key: ${esc(o.pages.secret)}</p>`),
  };
}

const listenOn = (s: Server, host: string, port = 0): Promise<number> =>
  new Promise((ok, fail) => { s.once("error", fail); s.listen(port, host, () => { s.off("error", fail); ok((s.address() as AddressInfo).port); }); });
const shut = (s: Server): Promise<void> => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); });

/** Starts the pages (A, B, C on one port). `editorsDir` is test/.cache/editors (the editor pages need its builds). */
export async function startToolPages(o: { editorsDir: string }): Promise<ToolPages> {
  const servers: Server[] = [];
  const pages: ToolPages = {
    port: 0, A: "", B: "", C: "", secret: "", hits: [],
    close: async () => { await Promise.all(servers.map(shut)); },
  };
  let table: ReturnType<typeof routes> = {};
  const handler = (q: IncomingMessage, r: ServerResponse): void => {
    const url = new URL(q.url ?? "/", "http://x");
    pages.hits.push(`${q.headers.host ?? ""}${url.pathname}`);
    if (url.pathname.startsWith("/editors/")) {
      const rel = normalize(decodeURIComponent(url.pathname.slice("/editors/".length)));
      const file = join(o.editorsDir, rel);
      if (rel.startsWith("..") || rel.includes(`..${sep}`) || !existsSync(file) || !statSync(file).isFile()) { r.writeHead(404); r.end("not found"); return; }
      r.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
      r.end(readFileSync(file));
      return;
    }
    if (url.pathname === `/files/${PAGE.attachmentName}`) {
      r.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${PAGE.attachmentName}"` });
      r.end(PAGE.attachment);
      return;
    }
    if (url.pathname === "/doc.pdf") {
      r.writeHead(200, { "content-type": "application/pdf", "content-length": PDF.length });
      r.end(PDF);
      return;
    }
    const route = table[url.pathname];
    if (!route) { r.writeHead(404); r.end("not found"); return; }
    const delay = Number(url.searchParams.get("delay") ?? 0);
    setTimeout(() => {
      r.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      r.end(route(url.searchParams));
    }, delay);
  };
  const v4 = createServer(handler);
  servers.push(v4);
  pages.port = await listenOn(v4, "127.0.0.1");
  const v6 = createServer(handler);
  servers.push(v6);
  await listenOn(v6, "::1", pages.port);
  pages.A = `http://127.0.0.1:${pages.port}`; pages.B = `http://localhost:${pages.port}`; pages.C = `http://[::1]:${pages.port}`;
  table = routes({ A: pages.A, B: pages.B, C: pages.C, pages });
  return pages;
}
