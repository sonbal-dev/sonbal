// Step 2 of a read: the renderers in order. The user's own browser (and a PC's) has the last word: a sign-in page,
// members-only notice or bot check it loaded ends the read (design 4, 5.4).
import { phases, timed } from "../../core/phases.js";
import { SonbalError, type FailureExtra } from "../../core/types.js";
import { STATIC_DENY_WHY, blockSkipDetail } from "../block-rest.js";
import { PARTS_TO_COME } from "../convert/lost.js";
import { Cooldowns, NEEDS_SIGN_IN_MS, NEEDS_SIGN_IN_NS } from "../cooldown.js";
import { networkBlockQuote } from "../direct-failure.js";
import type { RawResponse } from "../fetch.js";
import { isPcSideUrl as pcSide } from "../pc-address.js";
import { PcRenderer, PcUnavailable } from "../pc-renderer.js";
import { CERT_TEXT, DIALOGS_MAX, MIN_RENDER_MS, STAGES_SEP, stagesText, type CertKind, type PageDialog, type RenderRequest, type RenderResult, type Renderer } from "../render-types.js";
import { ACCEPT_EXTENSION_ADVICE, BOT_CHECK_UNRESOLVED, BUDGET_SKIPPED, BUDGET_STOPPED, COOLDOWN_ADVICE, EMPTY_RENDER, INSTALL_EXTENSION_ADVICE, NAME_NOT_RESOLVED, NEVER_REACHED, NOT_FOUND_NOTE, NO_CONNECT_RENDER_MS, NO_RENDERER, PC_SIDE_REFUSAL, READ_BUDGET_MS, RENDER_MARGIN_MS, RENDER_RETRY_ADVICE, RENDER_TIMEOUT_MS, SITE_REFUSED, SITE_REFUSED_ADVICE, asSonbal, bad, collapse, extensionReserve, hostOf, ownPassCheckAdvice, ownSignInAdvice, passCheckAdvice, signInAdvice, type EmptyWhy, type ReadResult, warningPassFor } from "./base.js";
import type { Got } from "./convert.js";
import type { DirectRead } from "./direct.js";
import type { ReadRun, ReadTools } from "./open.js";

/** A browser window that others cover draws nothing, and a page that loads its parts as they are seen never loads them there. */
const PARTS_RETRY_MS = 20_000;

/** A line of its own, in what the browser showed. */
const STILL_LOADING = /^\W{0,4}(?:loading\s?(?:\.{2,}|…)|(?:\S+\s){0,2}(?:불러오는 중|로딩\s?중)\S*)\s*$/im;

const LOADING_NOTE = "a part of the page still said it was loading when it was read, so its content may be missing; a fresh read (fresh: true) may have it";

const PARTS_MISSING = 'some parts of the page had not loaded when it was read (they load when they are seen, and the browser window may have been covered by others); a fresh read (fresh: true) may have them';

/** A browser read that met HTTP authentication, which only the user can answer. */
export const HTTP_AUTH = "the site asks for a user name and password (HTTP authentication)";

/** Dialogs quoted in the note, and characters of each. */
const DIALOGS_QUOTED = 5;

const DIALOG_QUOTE_CHARS = 200;

/** The note for a read that passed a certificate warning. */
export const certNote = (k: CertKind): string => `the connection's certificate could not be verified (${CERT_TEXT[k]}); the page was read anyway`;

/** The note for a read in the user's own browser that passed Chrome's HTTPS-First warning (W6 Task 20). */
export const HTTP_NOTE = "the page was read over an unencrypted http connection (Chrome's HTTPS-First warning was passed)";

/** The notes on top for the warnings a browser read passed: HTTP_NOTE, or certNote once for a certificate. */
function passedNotes(res: RenderResult): string[] {
  const w = res.warningPassed;
  const notes = [...(w?.kind === "https_first" ? [HTTP_NOTE] : w?.kind === "certificate" ? [certNote(w.cert)] : []), ...(res.certificate ? [certNote(res.certificate)] : [])];
  return [...new Set(notes)];
}

/** The note for the windows a page opened during a browser read (they are closed with the read, never read). */
export const popupsNote = (n: number): string => `the page opened ${n} window${n === 1 ? "" : "s"} (closed)`;

export const DIALOG_SAID = "the page showed ";

/** A dialog by which a site turns a reader away: it saw unusual activity, or it blocks the network. Opening the page again only adds to it. */
export const DIALOG_REFUSES = /비정상적인?\s*(?:활동|접근|접속|트래픽|요청)|(?:접근|접속|이용|IP)[이가은는]?\s*(?:차단|제한)(?:되|됩|하)|(?:unusual|abnormal|suspicious)\s+(?:activity|traffic|access)|automated\s+(?:access|requests|queries)|access\s+(?:is |has been |was )?(?:denied|blocked)|(?:IP|address|network)\s+(?:is |has been |was )?blocked/i;

/** What the page's dialogs said, and how they were answered. */
export function dialogNote(dialogs: PageDialog[]): string {
  const quoted = dialogs.slice(0, DIALOGS_QUOTED).map((d) => {
    const m = collapse(d.message);
    return `${d.type} "${m.length > DIALOG_QUOTE_CHARS ? `${m.slice(0, DIALOG_QUOTE_CHARS)}...` : m}"`;
  });
  const more = dialogs.length > DIALOGS_QUOTED ? ` and ${dialogs.length - DIALOGS_QUOTED} more` : "";
  const count = dialogs.length >= DIALOGS_MAX ? `${DIALOGS_MAX} or more dialogs` : dialogs.length === 1 ? "a dialog" : `${dialogs.length} dialogs`;
  return `${DIALOG_SAID}${count}, answered as a person reading it would (confirm: OK, prompt: its default): ${quoted.join("; ")}${more}`;
}

/**
 * A renderer that did not give the page: why, for the Note, the advice and the final failure. `skipped`: the renderer
 * could not take the read (the extension's error with extra.skip: not installed, an excluded host, ...).
 */
interface RenderFailure {
  via: string;
  /**
   * `refused`: a static block page (SITE_REFUSED): no check to pass, so no browser_open advice and no cooldown.
   * `blocked`: skipped, the renderer's network rests on the site after it blocked that network (block-rest.ts).
   */
  kind: "cooldown" | "bot_check" | "refused" | "blocked" | "login" | "not_found" | "no_browser" | "no_pc" | "skipped" | "error";
  detail: string;
  error: SonbalError;
  /** The renderer is the user's own browser (authoritative): its advice is to act in that browser. */
  own?: boolean;
}

/** Failure kinds that make way for another renderer's own cause as the main failure. */
export const SECONDARY_KINDS = new Set<RenderFailure["kind"]>(["cooldown", "blocked", "no_pc", "skipped"]);

/** Skips that hold for the next 5 minutes (settings), so a server-HTML fallback after them may be cached. */
const STABLE_SKIPS = new Set<FailureExtra["extension"]>(["not_installed", "excluded", "dedicated", "deny"]);

/** A renderer's page or file as a direct answer would carry it. The browser's HTML is UTF-8 already (its <meta charset> no longer applies). */
export function renderedRaw(res: RenderResult): RawResponse | undefined {
  const common = { finalUrl: res.final_url, status: res.status, redirects: [], elapsedMs: 0 };
  if (res.kind === "file" && res.file) {
    const type = res.file.mime.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
    return { ...common, contentType: type, contentTypeHeader: res.file.mime, ...(res.file.name ? { filename: res.file.name } : {}), bytes: res.file.bytes };
  }
  if (res.html === undefined) return undefined;
  return { ...common, contentType: "text/html", contentTypeHeader: "text/html; charset=utf-8", bytes: new TextEncoder().encode(res.html) };
}

/** What to do after the renderers failed: their own advice, the browser_open one after a bot check or a sign-in page. */
export function renderAdvice(failures: RenderFailure[], url: string): string[] {
  const out: string[] = [];
  for (const f of failures) {
    if (f.kind === "skipped" || f.kind === "blocked") continue;   // the extension's own advice is added by the reader (install once per session)
    const passCheck = f.own ? ownPassCheckAdvice(url) : passCheckAdvice(url);
    if (f.kind === "bot_check") out.push(passCheck);
    else if (f.kind === "refused") out.push(SITE_REFUSED_ADVICE);
    else if (f.kind === "cooldown") out.push(passCheck, COOLDOWN_ADVICE);
    else if (f.kind === "login") out.push(f.own ? ownSignInAdvice(url) : signInAdvice(url));
    else if (f.error.extra.next_steps?.length) out.push(...f.error.extra.next_steps);
    else if (f.kind === "error" && f.error.cause === "unreachable") out.push(RENDER_RETRY_ADVICE);
  }
  return [...new Set(out)];
}

/**
 * Whether a server-HTML fallback may be cached: only when the browser read failed for a reason that holds for the
 * next 5 minutes (no browser found, no renderer set up). A bot check, a cooldown, a sign-in page, no PC to render on or a
 * failure that may pass (a browser still being prepared, a crash, a timeout) is tried again on the next call.
 */
export const fallbackCacheable = (failures: RenderFailure[]): boolean =>
  failures.every((f) => f.kind === "no_browser" || (f.kind === "skipped" && STABLE_SKIPS.has(f.error.extra.extension)));

/** `r` with `more` next_steps (advice for this session only, so never in the cached copy). */
export function withAdvice(r: ReadResult, more: string[]): ReadResult {
  if (more.length === 0) return r;
  return { ...r, next_steps: [...new Set([...(r.next_steps ?? []), ...more])] };
}

/** The failure's extra without the renderer-internal skip flag. */
export function publicExtra(extra: FailureExtra): FailureExtra {
  const out = { ...extra };
  delete out.skip;
  delete out.final;
  return out;
}

/** How the browser step has gone so far. */
interface Tries {
  failures: RenderFailure[];
  /** Set when the budget ran out during a render (the core's clock may not show it: the budget's timer is real time). */
  budgetOver: boolean;
  /** The user's own browser loaded the page and it asked for a sign-in or a check: no other renderer, no server HTML. */
  ended: boolean;
  /** The last page a renderer gave with no text and no content image, and whether any such page was a frameset. */
  emptyGot?: Got;
  emptyFrameset: boolean;
  /** A page whose parts had not all loaded, kept while the next renderer is tried. */
  partial?: Got;
}

/** What one renderer's turn came to: the answer, or whether the next renderer is asked. */
type Turn = ReadResult | "next" | "stop";

/** The browser step's beginning: the request every renderer gets, the time left, and the list of what failed. */
function startAttempts(run: ReadRun, tools: ReadTools, fetched: DirectRead) {
  const { core, session, o, startedAt, steps, rule, target, renderers } = run;
  const { direct } = fetched;

  // 2. The renderers, in order (design 6.3; design 4, 5.4): a cooling-down one is skipped, a bot check it cannot wait
  // out starts its cooldown, and the next one is tried; one that cannot take the read (extra.skip) makes way for the
  // next. The user's own browser (an authoritative renderer) has the last word: a sign-in page, members-only notice or
  // bot check it loaded ends the loop.
  const cooldowns = Cooldowns.shared(core.kv, core.clock, (m) => core.log.warn(m));
  const needsSignIn = Cooldowns.shared(core.kv, core.clock, (m) => core.log.warn(m), { ns: NEEDS_SIGN_IN_NS, durationMs: NEEDS_SIGN_IN_MS });
  const failures: RenderFailure[] = [];
  const tries: Tries = { failures, budgetOver: false, ended: false, emptyFrameset: false };
  /** Records a renderer's failure: its step (at `at` in `steps`, by default last) and its failure. */
  const failed = (r: Renderer, kind: RenderFailure["kind"], cause: SonbalError["cause"], detail: string, error?: SonbalError, at = steps.length): void => {
    // A browser read that failed after timing some stages (the extension at its deadline): they stay in its step.
    const stages = error?.extra.stages;
    for (const x of stages ?? []) phases().addStage(`${r.id}.${x.stage}`, x.ms);
    if (kind !== "skipped") phases().addTried(`${r.id}: ${detail}`);
    steps.splice(at, 0, {
      step: "render", via: r.id, ok: false, cause, detail: stages?.length && !detail.includes(STAGES_SEP) ? `${detail}${STAGES_SEP}${stagesText(stages)}` : detail,
      ...(stages?.length ? { stages } : {}),
    });
    failures.push({ via: r.id, kind, detail, error: error ?? new SonbalError(cause, detail), ...(r.authoritative ? { own: true } : {}) });
  };
  /** The extension's advice for this session: install it (once per session), accept a pending connection. */
  const extensionAdvice = (): string[] => {
    const skipped = (why: FailureExtra["extension"]): boolean => failures.some((f) => f.kind === "skipped" && f.error.extra.extension === why);
    return [
      ...(skipped("not_installed") && core.extension.adviseInstallOnce(session.id) ? [INSTALL_EXTENSION_ADVICE] : []),
      ...(skipped("pending") ? [ACCEPT_EXTENSION_ADVICE] : []),
    ];
  };
  if (renderers.length === 0) steps.push({ step: "render", via: "none", ok: false, cause: "unreachable", detail: NO_RENDERER });
  const noConnect = steps.some((s) => s.step === "fetch" && !s.ok && (s.code === "UND_ERR_CONNECT_TIMEOUT" || s.code === "ETIMEDOUT"));
  const renderMs = noConnect ? NO_CONNECT_RENDER_MS : RENDER_TIMEOUT_MS;
  const req: RenderRequest = {
    url: target, timeout_ms: renderMs, max_bytes: core.config.get().web.max_bytes,
    denyPrivate: core.config.get().network.private_addresses === "deny",
    ...(rule?.wait ? { wait: { ...rule.wait } } : {}), ...(o.onProgress ? { onProgress: o.onProgress } : {}),
  };
  const budgetLeft = (): number => (tries.budgetOver ? 0 : READ_BUDGET_MS - (core.clock.now() - startedAt));
  const directWhy = (): EmptyWhy => ({ ...(direct?.body.frameset ? { frameset: true } : {}), ...(direct?.body.login || direct?.body.membersOnly ? { login: true } : {}), ...(direct?.body.botCheck ? { botCheck: true } : {}) });
  /** What the failed attempts say about an empty result: a bot check, the budget. */
  const attemptsWhy = (): EmptyWhy => ({
    ...(failures.some((f) => f.kind === "bot_check") ? { botCheck: true } : {}),
    ...(failures.some((f) => f.kind === "refused") ? { refused: true } : {}),
    ...(failures.some((f) => f.kind === "login") ? { login: true } : {}),
    ...(tries.budgetOver || failures.some((f) => f.detail === BUDGET_SKIPPED || f.detail === BUDGET_STOPPED) ? { budgetOver: true } : {}),
  });

  return { tries, cooldowns, needsSignIn, failures, failed, extensionAdvice, renderMs, req, budgetLeft, directWhy, attemptsWhy };
}

export type Attempts = ReturnType<typeof startAttempts>;

/** Lets one renderer load the page: its result, or whose turn is next. */
async function askRenderer(run: ReadRun, tools: ReadTools, fetched: DirectRead, attempts: Attempts, r: Renderer, at: number): Promise<RenderResult | "next" | "stop"> {
  const { core, args, o, startedReal, failWith, rule, host, renderers } = run;
  const { rests, restFailure, netOf, mirrored } = tools;
  const { tries, cooldowns, needsSignIn, failed, renderMs, req, budgetLeft } = attempts;

  // A PC that cannot take the read (no browser, none online): its failure is the step, and no job is sent.
  if (r instanceof PcUnavailable) { failed(r, "no_pc", r.error.cause, r.error.message, r.error); return "next"; }
  // The network this renderer reads from: an attached PC's own, else this daemon's.
  const renderNet = netOf(r);
  const netRest = rests.active(renderNet, host);
  if (netRest !== undefined) {
    failed(r, "blocked", "rate_limited", blockSkipDetail(netRest.leftMs), restFailure(netRest));
    return "next";
  }
  const rest = args.fresh ? undefined : cooldowns.active(r.id, host);
  if (rest !== undefined) {
    const min = Math.ceil(rest / 60_000);
    failed(r, "cooldown", "rate_limited", `skipped (bot-check cooldown, ${min} min left)`, new SonbalError("rate_limited",
      `${r.label} rests on ${host} for ${min} more min after a bot check it could not wait out`, { retry_in_s: Math.ceil(rest / 1000) }));
    return "next";
  }
  // This machine's browser met a sign-in page here lately and the user's read the site: straight to that one, when it is there.
  if (!r.authoritative && needsSignIn.active(r.id, host) !== undefined && renderers.slice(at + 1).some((n) => !(n instanceof PcUnavailable))) {
    failed(r, "skipped", "upstream_error", "skipped (this site asked that browser to sign in; the user's reads it)");
    return "next";
  }
  const left = budgetLeft();
  if (left < MIN_RENDER_MS) { failed(r, "error", "unreachable", BUDGET_SKIPPED); return "next"; }
  if (!r.announcesRead) o.onProgress?.(`reading ${host} in ${r.label}`);
  // The budget's end stops the renderer through its signal (a wait for the extension and its read can outlast it).
  const budget = new AbortController();
  const timer = setTimeout(() => { tries.budgetOver = true; budget.abort(); }, left);
  timer.unref?.();
  const signal = o.signal ? AbortSignal.any([o.signal, budget.signal]) : budget.signal;
  try {
    // The browser step ends by this epoch time. The user's own browser leaves the next renderer its minimum (P2).
    const later = renderers.slice(at + 1).some((n) => !(n instanceof PcUnavailable));
    const deadline = startedReal + READ_BUDGET_MS - RENDER_MARGIN_MS - extensionReserve(r.id === "extension", later);
    // The user's own browser here is told whether it may pass a warning; an attached PC decides for its own browsers,
    // told whether the site is a signed-in one.
    const signedIn = rule?.login === true || core.loginHosts.has(host);
    const warningPass = r.id === "extension" ? warningPassFor(signedIn, renderers.slice(at + 1)) : undefined;
    return await timed("render", () => r.render({ ...req, timeout_ms: Math.min(renderMs, left - RENDER_MARGIN_MS), deadline, ...(warningPass ? { warningPass } : {}), ...(signedIn ? { signedIn } : {}) }, signal));
  } catch (e) {
    const se = asSonbal(e);
    // A final failure (the browser's own block of the page: Safe Browsing) ends the read: no other renderer and no
    // server-HTML fallback, since the page given another way would pass the warning.
    if (se.extra.final) { failed(r, "error", se.cause, se.message, se); throw failWith(new SonbalError(se.cause, se.message, publicExtra(se.extra))); }
    if (o.signal?.aborted) { failed(r, "error", se.cause, se.message, se); throw failWith(new SonbalError(se.cause, se.message, publicExtra(se.extra))); }
    if (budget.signal.aborted) {
      // The stages the browser timed before it was stopped stay in the step; the failure keeps its plain detail.
      failed(r, "error", "unreachable", BUDGET_STOPPED, se.extra.stages ? new SonbalError("unreachable", BUDGET_STOPPED, { stages: se.extra.stages }) : undefined);
      return "next";
    }
    if (se.extra.skip) { failed(r, "skipped", se.cause, se.message, se); return "next"; }
    // The PC refused: its own network rests on the host. The hub keeps that rest; the next renderer may read.
    if (r instanceof PcRenderer && se.extra.block_rest) {
      const m = await mirrored(renderNet, host, se);
      failed(r, "blocked", "rate_limited", blockSkipDetail(m.rest.leftMs), restFailure(m.rest, undefined, m.resting, m.pcHolds));
      return "next";
    }
    // HTTP authentication (Basic, Digest, NTLM): a browser asks for the user name and password in a dialog of its own,
    // which a background read never shows, so it fails at once. The user signs in once in their own browser, which
    // then remembers the credentials for the session; another renderer would fail the same way.
    if (/ERR_INVALID_AUTH_CREDENTIALS/.test(se.message)) {
      failed(r, "login", "upstream_error", HTTP_AUTH, se);
      if (r.authoritative) { tries.ended = true; return "stop"; }
      return "next";
    }
    const blocked = se.extra.blocked?.length ? ` (refused: ${se.extra.blocked.join(", ")})` : "";
    failed(r, se.extra.setting === "web.browser.path" ? "no_browser" : "error", se.cause, `${se.message}${blocked}`, se);
    return "next";
  } finally {
    clearTimeout(timer);
  }
}

/** A page that is no answer whatever it says: an address of the hub's own network, a block of this network, a bot check. */
async function turnedAway(run: ReadRun, tools: ReadTools, fetched: DirectRead, attempts: Attempts, r: Renderer, res: RenderResult, shown: RawResponse | undefined): Promise<"next" | "stop" | undefined> {
  const { attached, steps, target, host } = run;
  const { directNet, netOf, blockedBy } = tools;
  const { directRefused } = fetched;
  const { tries, cooldowns, failed } = attempts;
  const renderNet = netOf(r);
  // An attached PC's session read in this daemon's own browser (its PC could not take it): a page that went to a local
  // or private address there reached the hub's network, refused as a redirect of the direct read is (hopCheck).
  // Frames on such an address are dropped.
  if (attached && r.id !== "pc") {
    // No host at all: the page left its own address (a script that steps back), not for one on this network.
    if (hostOf(res.final_url) === "") {
      failed(r, "error", "upstream_error", "the page left its address and nothing was shown");
      return "next";
    }
    if (pcSide(res.final_url)) {
      const to = hostOf(res.final_url);
      failed(r, "error", "bad_request", `the page went to ${to} in the browser (an address on the hub's network)`);
      throw bad(`${PC_SIDE_REFUSAL} (the page went to ${to} in ${r.label})`, steps);
    }
    if (res.frames?.some((f) => pcSide(f.url))) {
      const frames = res.frames.filter((f) => !pcSide(f.url));
      if (frames.length > 0) res.frames = frames; else delete res.frames;
    }
  }
  // A block answer in the browser's page (ruling R2) fails the read and makes the renderer's network rest on the host.
  const shownQuote = shown ? networkBlockQuote({ ...shown, status: res.status > 0 ? res.status : 200 }, target) : undefined;
  if (shownQuote !== undefined) {
    failed(r, "error", "rate_limited", `the site answered ${res.status} in the browser: ${shownQuote}`);
    throw await blockedBy(renderNet, hostOf(res.final_url) || host, `it answered ${res.status} in ${r.label}: ${shownQuote}`, undefined, res.status);
  }
  if (res.challenge === "unresolved") {
    // A static block page is not a check that waiting or a person clears: no cooldown, its own advice. When the direct
    // read from the same network was refused too, the network rests on the host (ruling R3): the next call would only
    // knock again.
    if (res.refused) {
      failed(r, "refused", "upstream_error", SITE_REFUSED);
      // Keyed on the host the page ended on (after its redirects), which is the one that refused.
      if (directRefused && renderNet === directNet) throw await blockedBy(renderNet, hostOf(res.final_url) || host, STATIC_DENY_WHY);
    } else {
      await cooldowns.start(r.id, host);
      failed(r, "bot_check", "upstream_error", BOT_CHECK_UNRESOLVED);
    }
    if (r.authoritative) { tries.ended = true; return "stop"; }
    return "next";
  }
  return undefined;
}

/**
 * The page asked for, when the site opened another page around it (Kakao Map's place inside the whole map): the frame
 * whose address is the one asked for. The page around it is the site's menus and an empty map. Undefined when there is none.
 */
export function askedFrame(res: Pick<RenderResult, "final_url" | "frames">, target: string): { url: string; html: string } | undefined {
  const same = (u: string): string => u.replace(/^http:/i, "https:").replace(/#.*$/s, "").replace(/\/$/, "");
  if (res.frames === undefined || same(res.final_url) === same(target)) return undefined;
  const f = res.frames.find((x) => same(x.url) === same(target));
  return f !== undefined && f.html.replace(/<(script|style)\b[^]*?<\/\1>|<[^>]*>/gi, " ").replace(/\s+/g, " ").length >= FRAME_TEXT_MIN ? f : undefined;
}
const FRAME_TEXT_MIN = 200;

/** Converts what the browser shows and judges it: the answer, or a sign-in, error or empty page that makes way for the next renderer. */
async function judgePage(run: ReadRun, tools: ReadTools, fetched: DirectRead, attempts: Attempts, r: Renderer, at: number, res: RenderResult, raw: RawResponse | undefined): Promise<Turn> {
  const { core, steps, rule, target, host, renderers } = run;
  const { convertRaw, finish } = tools;
  const { visited, direct, markFirst, browserFirst } = fetched;
  const { tries, cooldowns, needsSignIn, failures, failed, extensionAdvice, req, budgetLeft, directWhy } = attempts;

  // An error page (status 400 or more). The user's own browser's one is still judged: sites serve their sign-in page
  // or members-only notice with 401 or 403, and the dedicated window (without the user's sign-ins) would not do better
  // with any other error either, so the loop ends there. Another renderer's error page makes way for the next one.
  const httpError = res.kind === "html" && res.status >= 400;
  const httpFailed = (at?: number): void => failed(r, "error", "upstream_error", `the site answered ${res.status} in the browser`,
    new SonbalError("upstream_error", `the site answered ${res.status} in ${r.label}`, { http_status: res.status }), at);
  if (httpError && !r.authoritative) { httpFailed(); return "next"; }
  if (!raw) { failed(r, "error", "upstream_error", "the renderer gave neither a page nor a file"); return "next"; }
  const blocked = res.blocked?.length ? `; the address filter refused ${res.blocked.join(", ")}` : "";
  const status = res.status > 0 ? `${res.status} ` : "";   // 0: the browser saw no status (a download from a script)
  // An error page's render step is its failure, put here once the page has been judged.
  const renderAt = steps.length;
  if (!httpError) for (const x of res.stages ?? []) phases().addStage(`${r.id}.${x.stage}`, x.ms);
  if (!httpError) {
    steps.push({
      step: "render", via: r.id, ok: true,
      detail: `${status}${raw.contentType}, ${raw.bytes.length} bytes${res.on ? `; ${res.on}` : ""}${res.challenge === "waited" ? "; a bot check cleared while waiting" : ""}${blocked}${res.deferred ? `; ${res.deferred}` : ""}${res.stages?.length ? `${STAGES_SEP}${stagesText(res.stages)}` : ""}`,
      ...(res.stages?.length ? { stages: res.stages } : {}),
    });
  }
  const fetchedAt = core.clock.now();
  let c: Awaited<ReturnType<typeof convertRaw>>;
  const own = res.kind === "html" ? askedFrame(res, target) : undefined;
  try {
    c = await convertRaw(own !== undefined ? { ...raw, finalUrl: own.url, bytes: new TextEncoder().encode(own.html) } : raw, r.id, fetchedAt, false, true, res.kind === "html" ? res.frames?.filter((f) => f !== own) : undefined);
  } catch (e) {
    // Its convert step is in `steps`; the next renderer, or the server HTML, may still do.
    if (!(e instanceof SonbalError)) throw e;
    if (httpError) { httpFailed(renderAt); return "stop"; }
    failures.push({ via: r.id, kind: "error", detail: `what the browser gave could not be converted (${e.message})`, error: e });
    return "next";
  }
  if ("early" in c) {
    if (httpError) { httpFailed(renderAt); return "stop"; }   // an error page is never handed over as the file
    return c.early;
  }
  const b = c.got.body;
  if (b.notFound) {
    failed(r, "not_found", "upstream_error", NOT_FOUND_NOTE, undefined, renderAt);
    if (r.authoritative) { tries.ended = true; return "stop"; }
    return "next";
  }
  if (b.login || b.membersOnly || b.botCheck) {
    if (b.login) failed(r, "login", "upstream_error", "still a sign-in page in the browser", undefined, renderAt);
    else if (b.membersOnly) failed(r, "login", "upstream_error", "still a members-only notice in the browser", undefined, renderAt);
    else {
      await cooldowns.start(r.id, host);
      failed(r, "bot_check", "upstream_error", "still a bot-check page in the browser", undefined, renderAt);
    }
    if (r.authoritative) { tries.ended = true; return "stop"; }
    return "next";
  }
  if (httpError) { httpFailed(renderAt); return "stop"; }
  const partsToCome = b.toFill === PARTS_TO_COME, loading = STILL_LOADING.test(b.markdown);
  const rendered: Got = {
    ...c.got, visited: [...visited, target, res.final_url], rendered: true, filtered: req.denyPrivate,
    renderedBy: r instanceof PcRenderer ? `pc:${r.node.id}` : "self",
    meaningfulImages: Math.max(direct?.body.meaningfulImages ?? 0, res.meaningfulImages ?? 0),
    ...(res.certificate || res.warningPassed || res.blocked?.length
      ? { lead: [...passedNotes(res), ...(res.blocked?.length ? [`the address filter refused some of the page's requests (${res.blocked.join(", ")}); parts of the page may be missing`] : [])] }
      : {}),
    ...(res.challenge === "waited" || res.dialogs?.length || res.notes?.length || res.popups || partsToCome || loading
      ? { notes: [...(loading ? [LOADING_NOTE] : []), ...(partsToCome ? [PARTS_MISSING] : []), ...(res.challenge === "waited" ? ["a bot check cleared by itself while the browser waited"] : []), ...(res.dialogs?.length ? [dialogNote(res.dialogs)] : []), ...(res.popups ? [popupsNote(res.popups)] : []), ...(res.notes ?? [])] }
      : {}),
  };
  // A page with no text and no content image is not a read: the next renderer is tried, and the last empty page is
  // judged (NO_TEXT, with the causes of every attempt) when none does better (spec 2.3, after all routes).
  if (rendered.format === "html" && c.got.body.visibleChars === 0 && Math.max(c.got.body.meaningfulImages ?? 0, res.meaningfulImages ?? 0) === 0) {
    // The page keeps its (ok) render step; the failure is for the causes and the fallback Note.
    failures.push({ via: r.id, kind: "error", detail: res.dialogs?.length ? `${EMPTY_RENDER}; ${dialogNote(res.dialogs)}` : EMPTY_RENDER, error: new SonbalError("upstream_error", EMPTY_RENDER), ...(r.authoritative ? { own: true } : {}) });
    // Judged on this page alone, not the direct read's images; what an earlier browser's page said is kept.
    const saidBefore = res.dialogs?.length ? [] : (tries.emptyGot?.notes ?? []).filter((n) => n.startsWith(DIALOG_SAID));
    tries.emptyGot = { ...rendered, meaningfulImages: res.meaningfulImages ?? 0, ...(saidBefore.length > 0 ? { notes: [...(rendered.notes ?? []), ...saidBefore] } : {}) };
    tries.emptyFrameset ||= c.got.body.frameset === true;
    if (res.dialogs?.some((d) => DIALOG_REFUSES.test(d.message))) return "stop";   // turned away: no other browser knocks again
    return "next";
  }
  // Parts that load only when they are seen are missing from a window others cover; the next renderer's may draw. This
  // page is the answer when no other does better.
  if (partsToCome && tries.partial === undefined && rule?.login !== true && !core.loginHosts.has(host) && budgetLeft() > PARTS_RETRY_MS && renderers.slice(at + 1).some((n) => !(n instanceof PcUnavailable))) { tries.partial = rendered; return "next"; }
  await cooldowns.clear(r.id, host);
  for (const f of failures) if (f.kind === "login" && f.own !== true && f.via !== r.id) await needsSignIn.start(f.via, host);
  // The direct read met the site's bot protection (or a redirect loop) and a browser got through: the next reads go to
  // the browser first. Any other direct failure leaves no mark, so the next read starts direct again (ruling W10).
  if (markFirst || direct?.body.botCheck) await browserFirst.start("direct", host);
  return withAdvice(finish(rendered, [], { why: directWhy() }), extensionAdvice());
}

/** The renderers one after another. The answer, or the attempts when none gave one. */
export async function readInBrowser(run: ReadRun, tools: ReadTools, fetched: DirectRead): Promise<{ result: ReadResult } | { attempts: Attempts }> {
  const attempts = startAttempts(run, tools, fetched);
  for (const [at, r] of run.renderers.entries()) {
    // One browser found no such name and the direct read never got there: another browser of this network only waits for
    // the same answer (15 s on a slow name server). A plugin reads from elsewhere, past a filter of this network.
    if (!r.id.startsWith("plugin:") && NEVER_REACHED.has(fetched.directError?.extra.net?.kind)
      && attempts.failures.some((f) => NAME_NOT_RESOLVED.test(f.detail) || NAME_NOT_RESOLVED.test(f.error.message))) continue;
    const res = await askRenderer(run, tools, fetched, attempts, r, at);
    if (res === "next") continue;
    if (res === "stop") break;
    const shown = renderedRaw(res);
    const turn = await turnedAway(run, tools, fetched, attempts, r, res, shown) ?? await judgePage(run, tools, fetched, attempts, r, at, res, shown);
    if (turn === "next") continue;
    if (turn === "stop") break;
    return { result: turn };
  }
  return { attempts };
}
