// A page that scripts fill in after it loads (a single-page app such as a portal's home) shows almost no text at the
// load event. Both browser renderers (the dedicated window and the extension) then keep reading the page for a short
// while until its text arrives and stops growing, instead of returning the empty shell. A page that already has text
// (menus and a footer) but whose data requests are still finishing at the load (a shop's home filling in its sections)
// is read again the same way, with a shorter stable time. Shared here so they agree.

/** Visible text shorter than this, once the page has loaded, means its content may still be on the way. */
export const THIN_TEXT_CHARS = 200;
/** The longest a thin page is waited for after its load. */
export const THIN_WAIT_MS = 8_000;
/** How often a thin page is read again. */
export const THIN_POLL_MS = 500;
/** A filled-in page also has no resource finishing for this long (its data requests are done). */
export const THIN_QUIET_MS = 500;
/** ...and its text length has not changed for this long (content arrives in waves: menus, then the lists). */
export const THIN_STABLE_MS = 2_000;

/** A page with text that had no resource finish for this long is taken as it is (its requests are done). */
export const SETTLE_QUIET_MS = 1_000;
/** A page with text that is still busy is taken once its text length has not changed for this long... */
export const SETTLE_STABLE_MS = 1_000;
/** ...or, when its network never goes quiet (ads, analytics), once its text has not changed for this long. */
export const SETTLE_NOISY_MS = 2_500;

/** A page taller than its window is scrolled through once after the load (page-scroll.ts): at most this many windows... */
export const SCROLL_STEPS = 10;
/** ...this far apart. */
export const SCROLL_STEP_MS = 150;
/** The most the scroll and the read after it take. */
export const SCROLL_MS = 2_000;
/** What the steps after the load (scroll, then the wait for text) add to a read's time limit at most. */
export const AFTER_LOAD_MS = THIN_WAIT_MS + SCROLL_MS;

/** A short page that says its content is still loading (a search page's "데이터를 로딩 중입니다"). */
const LOADING = /로딩\s?중|불러오는 중|불러오고 있|loading\.\.\.|loading results|please wait/i;
/** Only a page shorter than this is taken for one still loading (a long page that mentions loading is content). */
export const LOADING_MAX_CHARS = 3_000;

/** Whether visible text (spaces collapsed) is too short, or says it is still loading, to be the page's content yet. */
export function isThinText(text: string): boolean {
  return text.length < THIN_TEXT_CHARS || (text.length < LOADING_MAX_CHARS && LOADING.test(text));
}

/**
 * Reads a page again every THIN_POLL_MS while its content may still be arriving, and returns the last snapshot read
 * (or `first` when none was).
 * - A thin page: until its text is no longer thin, its length has not changed for THIN_STABLE_MS and no resource of the
 *   page finished for THIN_QUIET_MS (`quietMs` of the snapshot; a skeleton that its data requests are still filling in
 *   has text too).
 * - A page with text: returned at once when no resource finished for SETTLE_QUIET_MS (or `quietMs` is unknown);
 *   otherwise until its length has not changed for SETTLE_STABLE_MS with THIN_QUIET_MS of quiet, or for SETTLE_NOISY_MS.
 * Either way at most `waitMs`. `read` returns undefined while a navigation replaces the document; `stop` ends the wait
 * early (a download started). `waited` says whether the page was read again.
 */
export async function waitForText<S extends { text: string; quietMs?: number }>(
  first: S,
  read: () => Promise<S | undefined>,
  sleep: (ms: number) => Promise<void>,
  o: { waitMs?: number; pollMs?: number; stableMs?: number; stop?: () => boolean; now?: () => number } = {},
): Promise<{ snap: S; waited: boolean }> {
  const thin = isThinText(first.text);
  if (!thin && (first.quietMs ?? SETTLE_QUIET_MS) >= SETTLE_QUIET_MS) return { snap: first, waited: false };
  const now = o.now ?? Date.now;
  const poll = o.pollMs ?? THIN_POLL_MS;
  const end = now() + (o.waitMs ?? THIN_WAIT_MS);
  let snap = first;
  const stable = o.stableMs ?? (thin ? THIN_STABLE_MS : SETTLE_STABLE_MS);
  let prev = first.text.length;
  let changedAt = now();
  while (now() < end && !o.stop?.()) {
    await sleep(Math.min(poll, Math.max(0, end - now())));
    if (o.stop?.()) break;
    const s = await read();
    if (!s) continue;
    snap = s;
    const len = s.text.length;
    if (len !== prev) { prev = len; changedAt = now(); continue; }
    const still = now() - changedAt;
    const quiet = (s.quietMs ?? THIN_QUIET_MS) >= THIN_QUIET_MS;
    if (!isThinText(s.text) && ((still >= stable && quiet) || (!thin && still >= SETTLE_NOISY_MS))) break;   // arrived and settled
  }
  return { snap, waited: true };
}
