// Renders a page in Cloudflare Browser Run's /content quick action and returns its HTML, so Sonbal's site rules and
// converter apply as for any rendered page. Keys come from Sonbal's vault with each call (ctx.keys).
//
// Limits: on the Workers Free plan the browser time is 10 minutes a day. Cloudflare reports each call's browser time in
// the X-Browser-Ms-Used header; this plugin adds it up per UTC day in its state folder and stops for the day at the
// budget (daily_minutes), saying when it resets. A 429 is retried after its Retry-After when that is short, else
// reported with the wait.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API = "https://api.cloudflare.com/client/v4/accounts";
/** The endpoint's current name first; accounts that still have only the old one answer 404 there. */
const PATHS = ["browser-run/content", "browser-rendering/content"];
const RETRY_MAX_S = 10;
/** One navigation's limit: with a 429 retry or the DOM-ready retry the call stays under the manifest's timeout_ms (120 s). */
const NAV_MAX_MS = 40_000;
const DEFAULT_MINUTES = 10;
/** The DOM-ready retry's navigation limit, so both tries fit the manifest's timeout_ms. */
const RETRY_NAV_MS = 25_000;

/** An error Sonbal reads: `sonbalCause` (a failure cause) and `retryInS` (when to try again). */
function fail(message, cause, retryInS) {
  return Object.assign(new Error(message), cause ? { sonbalCause: cause } : {}, retryInS ? { retryInS } : {});
}

const today = (now) => new Date(now).toISOString().slice(0, 10);
function toMidnight(now) {
  const d = new Date(now);
  return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now) / 1000);
}

function usage(dir, now) {
  try {
    const u = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"));
    if (u.day === today(now) && typeof u.ms === "number") return u;
  } catch { /* none yet */ }
  return { day: today(now), ms: 0 };
}

function addUsage(dir, now, ms) {
  const u = usage(dir, now);
  u.ms += ms;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "usage.json"), JSON.stringify(u));
  return u;
}

const WAIT = { load: "load", domcontentloaded: "domcontentloaded", networkidle: "networkidle2" };
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(signal.reason); }, { once: true });
});

/**
 * Sonbal calls render(req, ctx) with req = { url, wait?, timeout_ms, max_bytes } and ctx = { keys, stateDir, signal }.
 * `fetchImpl` and `now` are for tests.
 */
export async function render(req, ctx, fetchImpl = fetch, now = Date.now) {
  const { account_id: account, api_token: token } = ctx.keys;
  if (!/^[0-9a-f]{32}$/i.test(account ?? "")) throw fail("account_id is not a Cloudflare account id (32 hexadecimal characters)", "not_configured");
  const minutes = ctx.keys.daily_minutes === undefined || ctx.keys.daily_minutes === "" ? DEFAULT_MINUTES : Number(ctx.keys.daily_minutes);
  if (!Number.isFinite(minutes) || minutes < 0) throw fail("daily_minutes must be a number of minutes (0: no limit)", "not_configured");
  const used = usage(ctx.stateDir, now());
  if (minutes > 0 && used.ms >= minutes * 60_000) {
    throw fail(`today's ${minutes} browser minutes are used (${Math.round(used.ms / 1000)} s); Browser Run is not called again until 00:00 UTC`, "rate_limited", toMidnight(now()));
  }
  const body = {
    url: req.url,
    gotoOptions: { waitUntil: WAIT[req.wait?.until ?? "load"] ?? "load", timeout: Math.min(Math.max(req.timeout_ms ?? 30_000, 5_000), NAV_MAX_MS) },
    ...(req.wait?.extra_ms ? { waitForTimeout: Math.min(req.wait.extra_ms, 10_000) } : {}),
  };
  const post = async (body) => {
  let res;
  for (const path of PATHS) {
    for (let attempt = 0; ; attempt++) {
      res = await fetchImpl(`${API}/${account}/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: ctx.signal,
      });
      const ms = Number(res.headers.get("x-browser-ms-used"));
      if (Number.isFinite(ms) && ms > 0) addUsage(ctx.stateDir, now(), ms);
      if (res.status !== 429) break;
      const after = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(after) && after > 0 ? after : 5 * (attempt + 1);
      if (attempt >= 1 || wait > RETRY_MAX_S) {
        throw fail(`Browser Run answered 429 (too many requests${after ? `; Retry-After ${after} s` : ""})`, "rate_limited", Math.ceil(wait));
      }
      await sleep(wait * 1000, ctx.signal);
    }
    if (res.status !== 404) break;
  }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { res, text, json };
  };
  let { res, text, json } = await post(body);
  const extraNotes = [];
  // A page that never reaches its load event (endless requests) or navigates away while waiting: once more at DOM ready.
  const why0 = json?.errors?.map((e) => e.message).join("; ") ?? "";
  if (res.status === 422 && body.gotoOptions.waitUntil !== "domcontentloaded" && /timeout was reached|execution context was destroyed/i.test(why0)) {
    ({ res, text, json } = await post({ url: req.url, gotoOptions: { waitUntil: "domcontentloaded", timeout: RETRY_NAV_MS }, waitForTimeout: 3000 }));
    extraNotes.push(`Browser Run: the page did not finish loading (${why0.split(".")[0]}); read at DOM ready plus 3 s instead`);
  }
  if (res.status === 401 || res.status === 403) {
    throw fail(`Browser Run refused the token (HTTP ${res.status}); it needs the permission Browser Rendering - Edit on this account`, "not_configured");
  }
  if (!res.ok || json?.success === false) {
    const why = json?.errors?.map((e) => e.message).filter(Boolean).join("; ") || text.replace(/\s+/g, " ").slice(0, 200);
    throw fail(`Browser Run answered HTTP ${res.status}${why ? `: ${why}` : ""}`, res.status >= 500 ? "unreachable" : "upstream_error");
  }
  const html = typeof json?.result === "string" ? json.result : undefined;
  if (html === undefined) throw fail("Browser Run's answer had no HTML (result)", "upstream_error");
  const u = usage(ctx.stateDir, now());
  const notes = [...extraNotes, ...(minutes > 0 ? [`Cloudflare Browser Run: ${Math.round(u.ms / 1000)} of ${minutes * 60} browser seconds used today (UTC)`] : [])];
  // Browser Run does not report the page's own status or final address: the asked one and 200 stand for them.
  return { final_url: req.url, status: 200, challenge: "none", kind: "html", html, notes };
}
