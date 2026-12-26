// A page that scripts fill in after it loads (a single-page app such as a portal's home) shows almost no text at the
// load event. Both browser renderers (the dedicated window and the extension) then keep reading the page for a short
// while until its text arrives and stops growing, instead of returning the empty shell. A page that already has text
// (menus and a footer) but whose data requests are still finishing at the load (a shop's home filling in its sections)
// is read again the same way, with a shorter stable time. Shared here so they agree.

/** Visible text shorter than this, once the page has loaded, means its content may still be on the way. */
export const THIN_TEXT_CHARS = 200;
/** The longest a thin page is waited for after its load. */
export const THIN_WAIT_MS = 8_000;
/** The longest a page that shows it is loading is waited for, while its requests go on (a list put together from sixty files)... */
export const LOADING_WAIT_MS = 15_000;
/**
 * ...or up to this while files it had not asked for before keep coming (the ECB's list: 82 files one after another, 31 s
 * the first time), each within LOADING_NEW_MS of the last: an address asked again and again (a poll) is no progress. Not
 * part of AFTER_LOAD_MS: a page that got this far has most of its load and bot-check time left.
 */
export const LOADING_MORE_MS = 35_000;
export const LOADING_NEW_MS = 3_000;
/** ...and no longer than this after the last of them: some pages keep the mark for ever. */
export const LOADING_QUIET_MS = 2_000;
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
/**
 * ...or this long when it has much text: of twelve busy sites (video lists, news fronts, shops) none got more after such a
 * pause, while a page of 3,500 characters did. A read of a video list waits twice, before and after the scroll.
 */
export const SETTLE_RICH_MS = 1_500;
export const RICH_TEXT_CHARS = 5_000;

/** A page taller than its window is scrolled through once after the load (page-scroll.ts): at most this many windows... */
export const SCROLL_STEPS = 10;
/** ...this far apart. */
export const SCROLL_STEP_MS = 150;
/** The most the scroll and the read after it take. */
export const SCROLL_MS = 2_000;
/** What the steps after the load (scroll, then the wait for text) add to a read's time limit at most. */
export const AFTER_LOAD_MS = LOADING_WAIT_MS + SCROLL_MS;

/** A page's text counts as unchanged while its length stays within this share of what it was (a counter, a rotating banner). */
const SAME_SHARE = 0.01;
const sameLength = (was: number, now: number): boolean => Math.abs(now - was) <= SAME_SHARE * was;

/** The longest a page's own request for data that has no answer yet is waited for: longer ones are kept open on purpose. */
export const ASKING_MS = 5_000;

/** Whether two hosts are of one site ("api.shop.co.kr" and "www.shop.co.kr"), as far as their names tell. */
export function oneSite(a: string, b: string): boolean {
  const site = (h: string): string => { const p = h.toLowerCase().split("."); return p.slice(p.length > 2 && p.at(-1)!.length === 2 && /^(?:com?|or|go|ac|ne|re|pe|net|org|gov|edu)$/.test(p.at(-2)!) ? -3 : -2).join("."); };
  return a !== "" && site(a) === site(b);
}

/** The requests for data (fetch, XMLHttpRequest) a page made to its own site that have no answer yet. */
export class Asking {
  private readonly open = new Set<unknown>();
  constructor(private readonly host: () => string) {}
  begin(id: unknown, url: string): void { try { if (oneSite(new URL(url).hostname, this.host())) this.open.add(id); } catch { /* no address of a site */ } }
  end(id: unknown): void { this.open.delete(id); }
  get any(): boolean { return this.open.size > 0; }
}

/** A page without any text that showed a dialog ("no such table") is not waited for longer than this. */
export const SAID_STABLE_MS = 2_000;

/** A short page that says its content is still loading (a search page's "데이터를 로딩 중입니다"). */
const LOADING = /로딩\s?중|불러오는 중|불러오고 있|loading\.\.\.|loading results|please wait/i;
/** Only a page shorter than this is taken for one still loading (a long page that mentions loading is content). */
export const LOADING_MAX_CHARS = 3_000;

/** Whether visible text (spaces collapsed) is too short, or says it is still loading, to be the page's content yet. */
export function isThinText(text: string): boolean {
  return text.length < THIN_TEXT_CHARS || (text.length < LOADING_MAX_CHARS && LOADING.test(text));
}

/** A page with a password field in sight and no more text than this asks to sign in: nothing else is still to come. */
const SIGN_IN_CHARS = 1_500;
interface Seen { text: string; /** A password field is seen (page-snapshot.ts). */ signIn?: boolean; /** Characters its large frames of the same site show (page-snapshot.ts). */ framed?: number }
/** A page whose text stands in a frame (a document viewer) has little of its own for ever: it was waited for to the end each time. */
const isThin = (s: Seen): boolean => isThinText(s.text) && !(s.framed !== undefined && s.text.length + s.framed >= THIN_TEXT_CHARS && !LOADING.test(s.text));
const asksSignIn = (s: Seen): boolean => s.signIn === true && lengthOf(s) <= SIGN_IN_CHARS;
const lengthOf = (s: Seen): number => s.text.length + (s.framed ?? 0);

/**
 * Reads a page again every THIN_POLL_MS while its content may still be arriving, and returns the last snapshot read
 * (or `first` when none was).
 * - A thin page: until its text is no longer thin, its length has not changed for THIN_STABLE_MS and no resource of the
 *   page finished for THIN_QUIET_MS (`quietMs` of the snapshot; a skeleton that its data requests are still filling in
 *   has text too).
 * - A page with text (a change of its length by a hundredth or less is no change): returned at once when no resource finished for SETTLE_QUIET_MS (or `quietMs` is unknown);
 *   otherwise until its length has not changed for SETTLE_STABLE_MS with THIN_QUIET_MS of quiet, or for SETTLE_NOISY_MS (SETTLE_RICH_MS from RICH_TEXT_CHARS on).
 * - A page that shows it is loading (`loading`): also until the mark is gone or its requests have been over for LOADING_QUIET_MS;
 *   past the usual wait while `fetched` (how many different files it got) keeps growing.
 * - A page of less than RICH_TEXT_CHARS that waits for the answer to a request for data (`asking`): until it came, ASKING_MS at
 *   most. Such a request leaves no trace in `quietMs`: a list that took 1.2 s to come was missed, and the page read as empty.
 * - A sign-in page is not waited for beyond the first of these: its script keeps a request open, and its few words are all.
 * Either way at most `waitMs`. `read` returns undefined while a navigation replaces the document; `stop` ends the wait
 * early (a download started); `said`: the page showed a dialog, so a page that stays empty and quiet has said what it had to. `waited` says whether the page was read again.
 */
export async function waitForText<S extends Seen & { quietMs?: number; loading?: boolean; fetched?: number }>(
  first: S,
  read: () => Promise<S | undefined>,
  sleep: (ms: number) => Promise<void>,
  o: { waitMs?: number; pollMs?: number; stableMs?: number; stop?: () => boolean; said?: () => boolean; asking?: () => boolean; now?: () => number } = {},
): Promise<{ snap: S; waited: boolean }> {
  const thin = isThin(first);
  const loads = (s: S): boolean => s.loading === true && (s.quietMs ?? 0) < LOADING_QUIET_MS;
  const asks = (s: S): boolean => lengthOf(s) < RICH_TEXT_CHARS && !asksSignIn(s) && o.asking?.() === true;
  if (!thin && !loads(first) && !asks(first) && (first.quietMs ?? SETTLE_QUIET_MS) >= SETTLE_QUIET_MS) return { snap: first, waited: false };
  const now = o.now ?? Date.now;
  const poll = o.pollMs ?? THIN_POLL_MS;
  let snap = first;
  let files = first.fetched ?? 0, newAt = -Infinity;
  const start = now(), end = (): number => start + (o.waitMs ?? (!loads(snap) ? THIN_WAIT_MS : now() - newAt <= LOADING_NEW_MS ? LOADING_MORE_MS : LOADING_WAIT_MS));
  const stable = o.stableMs ?? (thin ? THIN_STABLE_MS : SETTLE_STABLE_MS);
  let prev = lengthOf(first);
  let changedAt = now();
  while (now() < end() && !o.stop?.()) {
    await sleep(Math.min(poll, Math.max(0, end() - now())));
    if (o.stop?.()) break;
    const s = await read();
    if (!s) continue;
    snap = s;
    if ((s.fetched ?? 0) > files) { files = s.fetched!; newAt = now(); }
    const len = lengthOf(s);
    if (thin ? len !== prev : !sameLength(prev, len)) { prev = len; changedAt = now(); continue; }
    const still = now() - changedAt;
    const quiet = (s.quietMs ?? THIN_QUIET_MS) >= THIN_QUIET_MS;
    if (len === 0 && o.said?.() && still >= SAID_STABLE_MS && quiet) break;
    if (loads(s) || (now() - start < ASKING_MS && asks(s))) continue;
    if ((!isThin(s) || asksSignIn(s)) && ((still >= stable && quiet) || (!thin && still >= (len >= RICH_TEXT_CHARS ? SETTLE_RICH_MS : SETTLE_NOISY_MS)))) break;   // arrived and settled
  }
  return { snap, waited: true };
}

/** A page with this much text before its load event has its content; what still loads is mostly pictures, ads and counters... */
export const EARLY_TEXT_CHARS = 3_000;
/** ...once the text has not changed for this long. */
export const EARLY_STABLE_MS = 1_500;

/**
 * Whether a page's text is there before its load event: reads it every THIN_POLL_MS from DOMContentLoaded on and resolves
 * to true once it has EARLY_TEXT_CHARS and has not changed for EARLY_STABLE_MS, or to false when `stop` says so (the load
 * came, the time is up). One request that hangs would otherwise hold a page that can be read for LOAD_GRACE_MS.
 */
export async function textSettled(
  read: () => Promise<{ text: string } | undefined>,
  sleep: (ms: number) => Promise<void>,
  stop: () => boolean,
  now: () => number = Date.now,
): Promise<boolean> {
  let len = 0, since = now();
  while (!stop()) {
    const s = await read();
    if (stop()) break;
    const n = s?.text.length ?? 0;
    if (!sameLength(len, n)) { len = n; since = now(); }
    else if (n >= EARLY_TEXT_CHARS && now() - since >= EARLY_STABLE_MS) return true;
    await sleep(THIN_POLL_MS);
  }
  return false;
}

/** A page this much longer than when it was scrolled through (its parts put in by scripts since) has sections that never came into view. */
const GREW_CHARS = 1_000, GREW_TIMES = 1.5;
/** Whether a page is to be scrolled through once more: it filled in only after the first time. */
export const grewSince = (scrolled: { text: string }, now: { text: string }): boolean =>
  now.text.length >= GREW_TIMES * scrolled.text.length && now.text.length - scrolled.text.length >= GREW_CHARS;
