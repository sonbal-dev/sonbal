// The read pipeline (design 6.1-6.7 and 7): one web address to Markdown, step by step. The address is checked, the
// site rule applied, the cache asked, the page fetched directly (every redirect checked again), its format sniffed and
// converted, and an HTML page's signals read. A page that needs a browser (or a direct read that failed in a way a browser
// may get past: a bot refusal, a network error, an HTML error page; see direct-failure.ts) goes to the renderers in
// core.renderers (the user's own browser through the extension, then the dedicated window; on a hub, attached PCs and
// the hub's own browser in the order of hubRenderers), whose page or file is sniffed and converted the same way; when
// every renderer fails, the server HTML comes back with a Note. The user's own browser (and a PC's, which has its
// person's sign-ins) has the last word: a sign-in page, members-only notice or bot check it loaded ends the read
// (design 4, 5.4). A whole read has a 90 s budget. Every attempt is a step; when nothing could be read the
// SonbalError carries the steps (extra.steps).
// The steps are in ./read: open.ts, direct.ts, render.ts, last.ts; convert.ts turns an answer into Markdown.
import type { Core } from "../core/index.js";
import { SonbalError, type SessionInfo } from "../core/types.js";
import { NOT_FOUND_NOTE, type ReadArgs, type ReadOptions, type ReadResult, type Step } from "./read/base.js";
import { assembleResult, convertAnswer, type Body, type Got } from "./read/convert.js";
import { readDirect } from "./read/direct.js";
import { withoutBrowser } from "./read/last.js";
import { cachedRead, openRead, readTools } from "./read/open.js";
import { readInBrowser, renderedRaw } from "./read/render.js";
import type { RenderResult } from "./render-types.js";
import type { WebRule } from "./rules.js";

export { ACCEPT_EXTENSION_ADVICE, CONVERTER_FAILED_ADVICE, EMPTY_RENDER, IMAGES_NO_TEXT, INSTALL_EXTENSION_ADVICE, KEEP_FILE_ADVICE, NOT_FOUND_ADVICE, NOT_FOUND_KEEP, NOT_FOUND_NOTE, NO_CONNECT_RENDER_MS, NO_TEXT, PC_SIDE_REFUSAL, READ_BUDGET_MS, RENDER_TIMEOUT_MS, type ReadArgs, type ReadResult, SITE_REFUSED, SITE_REFUSED_ADVICE, type Step, emptyCauses, extensionReserve, hopCheck, ownSignInAdvice, parseAddress, passCheckAdvice, refuseAdminPage, shortTextNote, signInAdvice, sizeText, statusFailure, warningPassFor } from "./read/base.js";
export { HTTP_AUTH, HTTP_NOTE, certNote, dialogNote, popupsNote } from "./read/render.js";
export { YOUTUBE_NOTE, YOUTUBE_PLAIN, noticeOnly } from "./read/convert.js";
export { MIN_RENDER_MS } from "./render-types.js";

/** The notes a rendered page's own signals give (a sign-in page, a bot check, a not-found page): said, not failed. */
function signalNotes(b: Body): string[] {
  return [
    ...(b.login ? ["the page asks to sign in (a sign-in page)"] : []),
    ...(b.membersOnly ? ["the page shows a members-only notice (the account may not be signed in here)"] : []),
    ...(b.botCheck ? ["the page is a bot check"] : []),
    ...(b.notFound ? [NOT_FOUND_NOTE] : []),
  ];
}

/**
 * A page a browser already rendered (a control tab's snapshot) as read_url would answer it: the same conversion
 * (`convertAnswer`), image list, `images: none` and size cap as read_url's render path, and the same failure for a page
 * that shows nothing. What the page is (a sign-in page, a bot check, a not-found page, a members-only notice) is a note,
 * not a failure: the tab shows it to the user as it is. `o.via` names where the page came from (default "tab"); `o.steps`
 * is the list the steps are appended to.
 */
export async function readRendered(core: Core, r: RenderResult, args: ReadArgs, _session: SessionInfo, o: { via?: string; steps?: Step[] } = {}): Promise<ReadResult> {
  const steps: Step[] = o.steps ?? [];
  const via = o.via ?? "tab";
  const raw = renderedRaw(r);
  if (!raw) throw new SonbalError("upstream_error", "the browser gave neither a page nor a file", { steps });
  let rule: WebRule | undefined;
  try { rule = core.webRules.match(new URL(r.final_url))?.rule; } catch { /* an address that is none has no rule */ }
  steps.push({ step: "render", via, ok: true, detail: `${r.status > 0 ? `${r.status} ` : ""}${raw.contentType}, ${raw.bytes.length} bytes` });
  // The page is in the user's own browser: any site may be one they are signed in to.
  const c = await convertAnswer({ core, args, rule, steps, loginHost: () => true }, raw, via, core.clock.now(), false, true, r.kind === "html" ? r.frames : undefined);
  if ("early" in c) return c.early;
  const g: Got = { ...c.got, visited: [r.final_url], rendered: true, ...(r.meaningfulImages !== undefined ? { meaningfulImages: r.meaningfulImages } : {}) };
  return assembleResult(args, steps, g, [], { notes: [...signalNotes(g.body), ...(r.notes ?? [])] });
}

/**
 * Reads one address. Throws a SonbalError whose `extra.steps` lists the attempts when nothing could be read; the
 * result of a read that worked is cached for 5 minutes (without `original`).
 */
export async function readUrl(core: Core, args: ReadArgs, session: SessionInfo, o: ReadOptions = {}): Promise<ReadResult> {
  const run = openRead(core, args, session, o);
  const hit = await cachedRead(run);
  if (hit !== undefined) return hit;
  const tools = readTools(run);

  // 1. The direct read. It answers alone when its page needs no browser, or none may be used.
  const fetched = await readDirect(run, tools);
  if (fetched.early !== undefined) return fetched.early;
  const { finish } = tools;
  const { mayRender, direct } = fetched;
  const reason = direct?.body.renderReason;
  if (direct && reason !== undefined && args.via === "direct") {
    return finish(direct, [`this page needs a browser to show its content (${reason}); via "direct" reads the server HTML only`]);
  }
  if (direct && (reason === undefined || !mayRender)) return finish(direct);

  // 2. The renderers. 3. What is left when none of them gave the page.
  const browser = await readInBrowser(run, tools, fetched);
  return "result" in browser ? browser.result : withoutBrowser(run, tools, fetched, browser.attempts);
}
