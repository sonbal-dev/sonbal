// Step 3 of a read: no renderer gave a full page. The server HTML with a note, or the failure with every cause.
import { hostNotFound } from "../../core/http.js";
import { SonbalError } from "../../core/types.js";
import { BOTH_FAILED } from "../direct-failure.js";
import { NAME_NOT_RESOLVED, NEVER_REACHED, NOT_FOUND_ADVICE, NOT_FOUND_KEEP, NOT_FOUND_NOTE, NO_RENDERER, hostOf, type ReadResult } from "./base.js";
import type { DirectRead } from "./direct.js";
import type { ReadRun, ReadTools } from "./open.js";
import { SECONDARY_KINDS, fallbackCacheable, publicExtra, renderAdvice, type Attempts, withAdvice } from "./render.js";

/** No renderer gave a full page: the best page there is, with a note, or the failure with every attempt's cause. */
export function withoutBrowser(run: ReadRun, tools: ReadTools, fetched: DirectRead, attempts: Attempts): ReadResult {
  const { steps, target } = run;
  const { restFailure, directRest, finish } = tools;
  const { direct, directError, directFailedAt } = fetched;
  const { tries, failures, extensionAdvice, directWhy, attemptsWhy } = attempts;
  const reason = direct?.body.renderReason;
  if (tries.partial !== undefined) return withAdvice(finish(tries.partial, [], { why: directWhy() }), extensionAdvice());
  // 3. Every renderer failed: the server HTML with a Note (not after the user's own browser had the last word), or the
  // failure with each attempt.
  // The direct fetch's network rested on the host and no renderer on another network read it: the rest is the answer,
  // unless a renderer there failed for a cause of its own (a sign-in page, not found), which stays the main failure (the
  // rest is in the steps).
  if (directRest !== undefined && !failures.some((f) => !SECONDARY_KINDS.has(f.kind))) throw restFailure(directRest);
  // A renderer's own cause leads; skips (the extension not installed, ...) follow. Each attempt keeps its step.
  const ordered = [...failures.filter((f) => f.kind !== "skipped"), ...failures.filter((f) => f.kind === "skipped")];
  const causes = ordered.length > 0 ? ordered.map((f) => `${f.via}: ${f.detail}`).join("; ") : NO_RENDERER;
  const advice = renderAdvice(failures, target);
  const more = extensionAdvice();
  const signIn = failures.some((f) => f.kind === "login");
  // Every renderer that gave a page gave an empty one. The server HTML with text or content images still answers (below);
  // a sign-in or not-found page another attempt met is reported as that (below). Otherwise this is an empty read: judged
  // on the last empty page, with the causes of every attempt.
  const directUsable = direct !== undefined && !direct.body.notFound
    && (direct.format !== "html" || (direct.body.visibleChars ?? 0) > 0 || (direct.body.meaningfulImages ?? 0) > 0);
  const notFound = direct?.body.notFound === true || failures.some((f) => f.kind === "not_found");
  if (tries.emptyGot && !tries.ended && !signIn && !directUsable && !notFound) {
    return finish(tries.emptyGot, [], { next_steps: advice, failAdvice: more, why: { ...directWhy(), ...(tries.emptyFrameset ? { frameset: true } : {}), ...attemptsWhy() } });
  }
  if (direct && !signIn && !tries.ended && !notFound) {   // a renderer that met the site's not-found page is believed
    // A cooldown's wait is left out: after passing the check, a fresh read works at once (its advice says so).
    const retries = failures.filter((f) => f.kind !== "cooldown" && f.kind !== "blocked").map((f) => f.error.extra.retry_in_s).filter((s): s is number => s !== undefined);
    return withAdvice(finish(direct, [`rendering failed (${causes}); this is the server HTML only`], {
      next_steps: advice, failAdvice: more, cacheable: fallbackCacheable(failures), why: attemptsWhy(),
      ...(reason !== undefined ? { notes: [`the page needs a browser (${reason})`] } : {}),
      ...(retries.length ? { retry_in_s: Math.min(...retries) } : {}),
    }), more);
  }
  const next = [...new Set([...advice, ...more])];
  if (directError) {
    // A name that did not resolve here is "not found" only when the browser could not resolve it either (W5): a DNS
    // filter may hold back this process alone. A connection that timed out counts as well: a name server that is slow to say no. Then a browser's advice to call again does not apply.
    const nowhere = NEVER_REACHED.has(directError.extra.net?.kind)
      && failures.some((f) => NAME_NOT_RESOLVED.test(f.detail) || NAME_NOT_RESOLVED.test(f.error.message));
    const steer = nowhere ? ["No site has this address: check its spelling with the user or where you took it from; do not guess another one."] : next;
    throw new SonbalError(directError.cause, nowhere ? hostNotFound(hostOf(directFailedAt)) : BOTH_FAILED(directError.message, causes), {
      ...directError.extra, steps, ...(steer.length ? { next_steps: steer } : {}),
    });
  }
  // A renderer's own cause is the main failure; a skip, a cooldown or a PC that could not take the read only when
  // there is nothing else.
  const main = failures.find((f) => f.kind === "login") ?? failures.find((f) => !SECONDARY_KINDS.has(f.kind))
    ?? failures.find((f) => f.kind !== "skipped") ?? failures[0];
  if (!main) throw new SonbalError("unreachable", NO_RENDERER, { steps });
  if (signIn) throw new SonbalError("upstream_error", "the page asks to sign in, also in the browser", {
    // The judgment can be wrong on a page that only speaks of signing in: what it says is one call away.
    steps, next_steps: [...next, ...(direct?.body.membersOnly ? ['if this page should be public, call read_url again with render: "never": it gives the text as it is'] : [])],
  });
  if (notFound) throw new SonbalError("upstream_error", NOT_FOUND_NOTE, { steps, next_steps: [...new Set([NOT_FOUND_ADVICE, ...next, NOT_FOUND_KEEP])] });
  // One renderer's own cause (besides skips) is said as it is, as when it was the only renderer.
  const own = failures.filter((f) => f.kind !== "skipped").length;
  const message = own === 1 && main.kind !== "skipped" ? main.error.message : `rendering failed (${causes})`;
  throw new SonbalError(main.error.cause, message, { ...publicExtra(main.error.extra), steps, ...(next.length ? { next_steps: next } : {}) });
}
