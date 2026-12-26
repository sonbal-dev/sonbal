// Step 1 of a read: the direct fetch. Every redirect is checked again; a failure a browser may get past (a bot refusal, a
// network error, an HTML error page; see ../direct-failure.ts) is handed on.
import { timed } from "../../core/phases.js";
import { SonbalError } from "../../core/types.js";
import { blockSkipDetail } from "../block-rest.js";
import { decodeText } from "../charset.js";
import { isFrameset, type HtmlFrame } from "../convert/html-types.js";
import { BROWSER_FIRST_MS, BROWSER_FIRST_NS, Cooldowns } from "../cooldown.js";
import { STEP_CODES, errorText, networkBlockQuote, routeOfError, routeOfStatus, stepCode } from "../direct-failure.js";
import { fetchRaw, type RawResponse } from "../fetch.js";
import { FRAMES_BUDGET_MS, contentFrames, fetchFrames } from "../frameset.js";
import { isBadPcAnswer, pcFetchRaw } from "../pc-fetch.js";
import { PcUnavailable } from "../pc-renderer.js";
import { PLUGIN_PREFIX } from "../plugin-renderer.js";
import { sniff } from "../sniff.js";
import { NOT_FOUND_ADVICE, NOT_FOUND_KEEP, NOT_FOUND_NOTE, READ_BUDGET_MS, RENDER_VIAS, asSonbal, hopCheck, hostOf, refuseAdminPage, statusFailure, type ReadResult, type Step } from "./base.js";
import type { Got } from "./convert.js";
import type { ReadRun, ReadTools } from "./open.js";

/** The decoded HTML of an answer that is a frameset page, else undefined. The check is on the raw bytes; only a frameset is decoded. */
export function framesetHtml(raw: RawResponse): string | undefined {
  if (sniff({ bytes: raw.bytes, contentType: raw.contentType, ...(raw.filename !== undefined ? { filename: raw.filename } : {}), url: raw.finalUrl }).format !== "html") return undefined;
  const utf16 = (raw.bytes[0] === 0xff && raw.bytes[1] === 0xfe) || (raw.bytes[0] === 0xfe && raw.bytes[1] === 0xff);
  const text = utf16 ? decodeText(raw.bytes, raw.contentTypeHeader, true) : new TextDecoder("latin1").decode(raw.bytes);
  if (!isFrameset(text)) return undefined;
  return utf16 ? text : decodeText(raw.bytes, raw.contentTypeHeader, true);
}

/** The decoded HTML of a page with an <iframe> in it, else undefined: most pages are not decoded for this. */
function framedHtml(raw: RawResponse): string | undefined {
  if (!/html/i.test(raw.contentType) || !/<iframe\b/i.test(new TextDecoder("latin1").decode(raw.bytes))) return undefined;
  return decodeText(raw.bytes, raw.contentTypeHeader, true);
}

function fetchDetail(raw: RawResponse): string {
  const n = raw.redirects.length;
  return `${raw.status} ${raw.contentType}, ${raw.bytes.length} bytes${n ? `, ${n} redirect${n === 1 ? "" : "s"}` : ""}`;
}

/** A wait this short that a site asks for (Retry-After on a 429 or 503) is waited out in the read. */
const SHORT_WAIT_S = 5;

/** The page as this process (or the session's PC) fetches it, without a browser. */
export async function readDirect(run: ReadRun, tools: ReadTools) {
  const { core, args, o, startedAt, attached, steps, failWith, rule, target, fetchNode, host, renderers } = run;
  const { rests, directNet, fetchVia, restFailure, restRefusals, restCheck, directRest, blockedBy, mirrored, convertRaw } = tools;

  // 1. The direct read, unless a browser route was asked. Every redirect is checked like the first address, before it is followed.
  const mayRender = args.render !== "never" && args.via !== "direct" && rule?.render !== "never";
  const hop = fetchNode !== undefined ? (next: string): void => refuseAdminPage(core, next, steps) : hopCheck(core, attached, steps);
  const visited: string[] = [];
  let direct: Got | undefined;
  /**
   * The direct read failed in a way a browser may get past (spec 2.4). `markFirst`: a browser success then marks the
   * site "browser first" (a bot refusal, a redirect loop: ruling W10); other failures leave no mark.
   */
  let directError: SonbalError | undefined;
  let markFirst = false;
  /** The last address the direct fetch went to (a redirect's, once a hop was followed): the one a failure is about. */
  let lastAddress = target;
  let directFailedAt = target;
  // A redirect to a host this network rests on is not followed.
  const tracked = (next: string): void => { hop(next); restCheck(hostOf(next)); lastAddress = next; };
  /** The direct read met the site's bot protection (a 401, 403, ... page): a browser's static refusal then starts a rest. */
  let directRefused = false;
  // A site that punishes non-browser requests (a rule's direct: false, or one whose bot protection refused the direct
  // read before while a browser read it: ruling R38) is read in the browser first: the direct request alone can get this
  // network blocked there for a while, the user's own browser included. Only when a browser can read here.
  const browserFirst = Cooldowns.shared(core.kv, core.clock, (m) => core.log.warn(m), { ns: BROWSER_FIRST_NS, durationMs: BROWSER_FIRST_MS });
  const canRender = renderers.some((r) => !(r instanceof PcUnavailable));
  const skipDirect = args.via === "auto" && mayRender && canRender
    && (rule?.direct === false || browserFirst.active("direct", host) !== undefined);
  if (skipDirect && directRest === undefined) {
    steps.push({ step: "fetch", via: "direct", ok: false, cause: "skipped", detail: rule?.direct === false
      ? `skipped (the site rule ${rule.id} reads this site in the browser first)`
      : "skipped (this site's bot protection refused a direct read before; read in the browser first)" });
  }
  if (!RENDER_VIAS.has(args.via) && !args.via.startsWith(PLUGIN_PREFIX) && !skipDirect && directRest === undefined) {
    let next = target;
    let refreshed = false, waited = false;
    for (;;) {
      let raw: RawResponse;
      lastAddress = next;
      if (next !== target) restCheck(hostOf(next));   // a <meta refresh> to a resting host
      try {
        raw = fetchNode !== undefined
          ? await pcFetchRaw(core, fetchNode, next, { hop: tracked, ...(o.signal ? { signal: o.signal } : {}) })
          : await timed("fetch", () => fetchRaw(core, next, { hop: tracked, deadline: startedAt + READ_BUDGET_MS, ...(o.signal ? { signal: o.signal } : {}) }), ["site_wait"]);
      } catch (e) {
        const se = asSonbal(e);
        if (restRefusals.has(se)) throw se;
        // The session's PC refused: its own network rests on the host. The hub keeps that rest for the PC's network.
        if (fetchNode !== undefined && se.extra.block_rest) {
          const m = await mirrored(directNet, hostOf(lastAddress) || host, se);
          steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: blockSkipDetail(m.rest.leftMs) });
          throw restFailure(m.rest, undefined, m.resting, m.pcHolds);
        }
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: se.cause, detail: se.message, code: stepCode(se, isBadPcAnswer(se)) });
        // A redirect loop goes to the browser, which keeps the cookies the hops set, and marks the site browser first
        // after a browser success (as a bot refusal does).
        if (mayRender && se.extra.redirect_loop) { directError = se; markFirst = true; break; }
        // A network error goes to a browser that can read here, judged on the address that failed (P5).
        if (mayRender && canRender && routeOfError(se, lastAddress) === "browser") { directError = se; directFailedAt = lastAddress; break; }
        throw failWith(se);
      }
      // A block answer (ruling R2), whatever its type or status, fails the read and makes this network rest on the host.
      const answeredBy = hostOf(raw.finalUrl) || hostOf(next);
      const quote = networkBlockQuote(raw, next);
      if (quote !== undefined) {
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: `${raw.status}: ${quote}`, code: String(raw.status) });
        throw await blockedBy(directNet, answeredBy, `it answered ${raw.status}: ${quote}`, raw.retryAfterS, raw.status);
      }
      // A 429 that does not say how long to wait, twice (the second to a request sent after the first came back).
      if (raw.status === 429 && !raw.siteWait) {
        const started = rests.tooManyRequests(directNet, answeredBy, raw.sentMark ?? rests.sendMark());
        if (started) {
          steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: `429: ${errorText(raw) || "too many requests"}`, code: "429" });
          await started.saved;
          throw restFailure(started.rest, 429, started.resting);
        }
      }
      // The site itself said to come back in a few seconds: that long, once.
      if (!waited && raw.siteWait && raw.retryInS !== undefined && raw.retryInS <= SHORT_WAIT_S && !o.signal?.aborted) {
        waited = true;
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: `${raw.status}; read again after the ${raw.retryInS} s the site asked for`, code: String(raw.status) });
        await new Promise<void>((done) => { const t = setTimeout(done, raw.retryInS! * 1000); o.signal?.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true }); });
        continue;
      }
      if (raw.status >= 400) {
        const se = statusFailure(raw, steps, fetchVia);
        visited.push(next, ...raw.redirects, raw.finalUrl);
        const route = mayRender ? routeOfStatus(raw) : "final";
        // A browser may get past the bot protection; an HTML error page may be one the site gives programs only.
        if (route === "bot") { directError = se; markFirst = true; directRefused = true; break; }
        if (route === "browser" && canRender) { directError = se; break; }
        throw se;
      }
      if (raw.status >= 300) {
        // Redirects with a Location were followed; one left over had none, or one that is not an address. Its body is no content.
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "upstream_error", detail: `${raw.status} without a usable Location`, code: STEP_CODES.noLocation });
        throw new SonbalError("upstream_error", `the site answered a redirect (${raw.status}) without a usable Location`, { http_status: raw.status, steps });
      }
      steps.push({ step: "fetch", via: fetchVia, ok: true, detail: fetchDetail(raw) });
      const fetchedAt = core.clock.now();
      visited.push(next, ...raw.redirects, raw.finalUrl);
      // A frameset page has no text of its own: its same-origin frames are fetched through the same guards (W1).
      let frames: HtmlFrame[] | undefined;
      const setHtml = framesetHtml(raw), pageHtml = setHtml ?? framedHtml(raw);
      const sources = setHtml === undefined && pageHtml !== undefined ? contentFrames(pageHtml, raw.finalUrl) : undefined;
      if (pageHtml !== undefined && (sources === undefined || sources.length > 0)) {
        const got = await fetchFrames(core, raw.finalUrl, pageHtml, {
          hop, via: fetchVia, deadline: startedAt + FRAMES_BUDGET_MS, ...(sources !== undefined ? { sources } : {}), ...(o.signal ? { signal: o.signal } : {}),
          fetch: (url, signal) => fetchNode !== undefined
            ? pcFetchRaw(core, fetchNode, url, { hop, signal })
            : fetchRaw(core, url, { hop, signal }),
        });
        steps.push(got.step);
        visited.push(...got.visited);
        frames = got.frames;
      }
      const c = await convertRaw(raw, fetchVia, fetchedAt, !refreshed, false, frames);
      if ("early" in c) return { early: c.early };
      if (c.got.body.notFound && args.render !== "always") {
        // The page converted, but it is the site's not-found page: its convert step says so instead of a second one.
        const notFoundStep: Step = { step: "convert", via: "html", ok: false, cause: "upstream_error", detail: NOT_FOUND_NOTE, code: STEP_CODES.soft404 };
        const last = steps[steps.length - 1];
        if (last?.step === "convert" && last.ok) steps[steps.length - 1] = notFoundStep; else steps.push(notFoundStep);
        throw new SonbalError("upstream_error", NOT_FOUND_NOTE, { steps, next_steps: [NOT_FOUND_ADVICE, NOT_FOUND_KEEP] });
      }
      // A page with little text that sends the reader on with <meta refresh> is followed once, checked like a redirect.
      const refresh = c.got.body.refresh;
      if (!refresh) { direct = { ...c.got, visited }; break; }
      refreshed = true;
      steps.push({ step: "refresh", via: fetchVia, ok: true, detail: c.got.body.refreshWhy !== undefined ? `${c.got.body.refreshWhy}: ${refresh}; read there` : `the page has a <meta refresh> to ${refresh} and little text; followed` });
      hop(refresh);
      next = refresh;
    }
  }

  return { mayRender, visited, direct, directError, markFirst, directFailedAt, directRefused, browserFirst };
}

/** What the direct read left for the browser step: its page, or why there is none. */
export type DirectRead = Exclude<Awaited<ReturnType<typeof readDirect>>, { early: ReadResult }>;
