// Loopback pages for the browser-control e2e (test/e2e/control.test.ts): the dialog and pop-up traps of the field checks
// (spike cdp-relay-3's pages, rewritten here), a form, a dialog loop, a page nested 120 deep, a page whose evaluate returns
// 5 MB, and the servers behind Chrome's warnings: a self-signed HTTPS server (the certificate warning), a plain-http server
// for http-only host names (HTTPS-First's warning, with the names mapped by --host-resolver-rules), and a page Chrome's
// Safe Browsing test switch marks. Nothing here reaches a real site.
//
// One HTTP server listens on 127.0.0.1 and [::1] on the same port, so three mutually cross-site origins share it:
//   A = http://127.0.0.1:<port>  the shop
//   B = http://localhost:<port>  the payment (PG) layer
//   C = http://[::1]:<port>      the card company
// Any route answers on any host; the host decides the origin. ?delay=<ms> holds the response.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { makeLeaf } from "../helpers/certs.js";

/** The texts a test looks for. */
export const TEXT = {
  prompt: "Enter the 6-digit code",
  promptDefault: "000000",
  iframeAlert: "Card company authentication was cancelled.",
  nestedConfirm: "Cancel this payment?",
  popupAlert: "Install the security program to continue.",
  blockedAlert: "Pop-ups are blocked. Allow pop-ups, press OK and pay again.",
  loop: "This page keeps asking.",
  pre: "A dialog that opened while no debugger was attached.",
  http: "This page is served over plain http only, and the session read it past Chrome's warning.",
  cert: "This page has a self-signed certificate, and the session read it past Chrome's warning.",
} as const;

/** How deep /deep nests its divs, and the text in the innermost one. */
export const DEEP_LEVELS = 120;
export const DEEP_TEXT = "The innermost element of a deeply nested page.";
/** The size of the string /big's `bigText()` returns. */
export const BIG_CHARS = 5 * 1024 * 1024;

const page = (title: string, body: string, script = ""): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:14px sans-serif">${body}<script>${script}</script></body>`;
const status = `<p>Status: <b id="status">idle</b></p>`;
const setStatus = "const S=(v)=>{document.getElementById('status').textContent=v};addEventListener('message',(e)=>{if(typeof e.data==='string'&&e.data.startsWith('done'))S(e.data)});";

/** The routes by path (also served by test/fixtures/browser-tools-pages.ts, for spike 3's dialog pages). */
export function controlRoutes(A: string, B: string, C: string): Record<string, (q: URLSearchParams) => string> {
  return {
    "/blank": () => page("Blank", "<h1>Blank</h1>"),
    // s1: a button posts to a cross-site iframe (B), which raises alert().
    "/s1": () => page("Shop S1", `<h1>Shop</h1><button id="pay">Pay</button>${status}<iframe id="pg" src="${B}/pg" width="460" height="160"></iframe>`,
      `${setStatus}document.getElementById('pay').onclick=()=>{S('paying');document.getElementById('pg').contentWindow.postMessage('pay','*')};`),
    // s1n: the iframe B nests iframe C, which raises confirm() (two levels deep).
    "/s1n": () => page("Shop S1n", `<h1>Shop (nested)</h1><button id="pay">Pay</button>${status}<iframe id="pg" src="${B}/pg?nest=1" width="480" height="260"></iframe>`,
      `${setStatus}document.getElementById('pay').onclick=()=>{S('paying');document.getElementById('pg').contentWindow.postMessage('pay','*')};`),
    "/pg": (q) => q.get("nest")
      ? page("PG layer", `<h2>PG layer (B)</h2><iframe id="card" src="${C}/card-frame" width="440" height="140"></iframe>`,
        "addEventListener('message',(e)=>{if(e.data==='pay')document.getElementById('card').contentWindow.postMessage('pay','*');else if(typeof e.data==='string'&&e.data.startsWith('done'))parent.postMessage(e.data,'*')});")
      : page("PG layer", `<h2>PG layer (B)</h2><p id="o"></p>`,
        `addEventListener('message',(e)=>{if(e.data!=='pay')return;alert(${JSON.stringify(TEXT.iframeAlert)});document.getElementById('o').textContent='after alert';parent.postMessage('done:alert','*')});`),
    "/card-frame": () => page("Card frame", `<h3>Card company frame (C)</h3><p id="o"></p>`,
      `addEventListener('message',(e)=>{if(e.data!=='pay')return;const ok=confirm(${JSON.stringify(TEXT.nestedConfirm)});document.getElementById('o').textContent='confirm='+ok;parent.postMessage('done:confirm='+ok,'*')});`),
    // s2: a button opens C/card in a pop-up window; s2l: the pop-up raises alert() as soon as it loads.
    "/s2": () => page("Shop S2", `<h1>Shop</h1><button id="open">Pay with card</button>${status}`,
      `${setStatus}document.getElementById('open').onclick=()=>{const w=window.open('${C}/card','card','width=440,height=400');S('opened:'+!!w)};`),
    // ?popupDelay=<ms> holds the pop-up's answer that long (the card company's network).
    "/s2l": (q) => page("Shop S2L", `<h1>Shop</h1><button id="open">Pay with card</button>${status}`,
      `${setStatus}document.getElementById('open').onclick=()=>{const w=window.open('${C}/card?onload=alert&delay=${Number(q.get("popupDelay") ?? 0)}','card','width=440,height=400');S('opened:'+!!w)};`),
    "/card": (q) => page("Card auth", `<h1>Card company authentication</h1><button id="ok">Confirm</button><p id="o"></p>`,
      "document.getElementById('ok').onclick=()=>{document.getElementById('o').textContent='ok clicked'};"
      + (q.get("onload") === "alert" ? `alert(${JSON.stringify(TEXT.popupAlert)});document.getElementById('o').textContent='after load alert';` : "")),
    // s3: a button opens A/isp (same site as the shop); 200 ms after its load, with no gesture, it opens B/isp-app, which
    // the pop-up blocker stops, and then it raises alert().
    "/s3": () => page("Shop S3", `<h1>Shop</h1><button id="isp">Pay with BC card (ISP)</button>${status}`,
      `${setStatus}document.getElementById('isp').onclick=()=>{const w=window.open('/isp','isp','width=520,height=420');S('opened:'+!!w)};`),
    "/isp": () => page("ISP request", `<h1>Loading the service...</h1><p id="o"></p>`,
      `setTimeout(()=>{const w=window.open('${B}/isp-app','ispapp','width=320,height=240');
        if(!w){document.body.dataset.state='blocked';alert(${JSON.stringify(TEXT.blockedAlert)});document.getElementById('o').textContent='after blocked alert'}
        else{document.body.dataset.state='opened';document.getElementById('o').textContent='ISP app window opened'}},200);`),
    "/isp-app": () => page("ISP app", "<h1>ISP app launcher (B)</h1>"),
    // bu: a beforeunload handler (Chrome asks only after a user gesture on the page).
    "/bu": () => page("Form with changes", `<h1>Unsaved form</h1><input id="t" aria-label="Note">${status}`,
      "addEventListener('beforeunload',(e)=>{e.preventDefault();e.returnValue=''});"),
    // pr: a button raises prompt() with a default answer.
    "/pr": () => page("Prompt", `<h1>Prompt</h1><button id="ask">Ask</button>${status}`,
      `document.getElementById('ask').onclick=()=>{setTimeout(()=>{const v=prompt(${JSON.stringify(TEXT.prompt)},${JSON.stringify(TEXT.promptDefault)});document.getElementById('status').textContent='prompt:'+v},0)};`),
    // pre: a quiet page; the test raises a dialog in it while no debugger is attached.
    "/pre": () => page("Pre", `<h1>Pre-attach</h1>${status}`),
    "/form": () => page("Form", `<h1>Sign up</h1><form id="f" onsubmit="event.preventDefault();document.getElementById('status').textContent='sent:'+this.name.value"><label>Name <input name="name" id="name"></label> <button id="send">Send</button></form>${status}`),
    // loop: alert() again as soon as the last one is answered.
    "/loop": () => page("Dialog loop", "<h1>Loop</h1>", `let n=0;setTimeout(function again(){n++;alert(${JSON.stringify(TEXT.loop)}+' '+n);setTimeout(again,50)},300);`),
    "/deep": () => page("Deep", `${"<div>".repeat(DEEP_LEVELS)}<span id="deepest">${DEEP_TEXT}</span>${"</div>".repeat(DEEP_LEVELS)}`),
    "/big": () => page("Big", "<h1>Big</h1>", `window.bigText=()=>{let s='';const unit='0123456789abcdef'.repeat(64);while(s.length<${BIG_CHARS})s+=unit;return s.slice(0,${BIG_CHARS})};`),
  };
}

const listenOn = (s: Server, host: string, port = 0): Promise<number> =>
  new Promise((ok, fail) => { s.once("error", fail); s.listen(port, host, () => { s.off("error", fail); ok((s.address() as AddressInfo).port); }); });
const shut = (s: Server): Promise<void> => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); });

export interface ControlPages {
  port: number;
  A: string; B: string; C: string;
  /** The port of the self-signed HTTPS server (its certificate names `certNames`, 127.0.0.1 and localhost). */
  certPort: number;
  /** The port of the plain-http server behind http-only host names (every path answers a page with TEXT.http). */
  httpPort: number;
  /** Paths asked of the pages server, in order (with the host). */
  hits: string[];
  close(): Promise<void>;
}

/** Starts the pages (A, B, C on one port), the self-signed HTTPS server for `certNames` and the plain-http server. */
export async function startControlPages(o: { certNames: string[] }): Promise<ControlPages> {
  const servers: Server[] = [];
  const hits: string[] = [];
  let A = "", B = "", C = "";
  let table: ReturnType<typeof controlRoutes> = {};
  const handler = (q: IncomingMessage, r: ServerResponse): void => {
    const url = new URL(q.url ?? "/", "http://x");
    hits.push(`${q.headers.host ?? ""}${url.pathname}`);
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
  const port = await listenOn(v4, "127.0.0.1");
  const v6 = createServer(handler);
  servers.push(v6);
  await listenOn(v6, "::1", port);
  A = `http://127.0.0.1:${port}`; B = `http://localhost:${port}`; C = `http://[::1]:${port}`;
  table = controlRoutes(A, B, C);

  const now = Date.now();
  const leaf = makeLeaf({ names: [...o.certNames, "127.0.0.1", "localhost"], selfSigned: true, notBefore: new Date(now - 86_400_000), notAfter: new Date(now + 30 * 86_400_000) });
  // Every answer closes its connection, so each navigation has its own TLS handshake (and its own certificate error):
  // a pooled connection a passed tab opened must not carry another tab past the warning.
  const https = createHttps({ key: leaf.keyPem, cert: leaf.certPem }, (_q, r) => {
    r.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
    r.end(page("Certificate page", `<h1>Certificate page</h1><p>${TEXT.cert}</p>`));
  });
  servers.push(https as unknown as Server);
  const certPort = await listenOn(https as unknown as Server, "127.0.0.1");

  const plain = createServer((_q, r) => {
    r.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    r.end(page("Plain http page", `<h1>Plain http page</h1><p>${TEXT.http}</p>`));
  });
  servers.push(plain);
  const httpPort = await listenOn(plain, "127.0.0.1");

  return { port, A, B, C, certPort, httpPort, hits, close: async () => { await Promise.all(servers.map(shut)); } };
}
