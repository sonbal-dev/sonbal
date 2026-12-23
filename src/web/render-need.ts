// Whether a page needs a real browser to read (design 6.3), from signals already computed. No HTML parsing here, so the
// daemon thread can decide without loading the DOM libraries (the converter worker computes the signals).
import type { WebRule } from "./rules.js";

const MIN_VISIBLE_CHARS = 600;
/**
 * A page with less text than this outside its header, menus and footer has no content of its own yet: its scripts
 * fill it in (Kurly's search read directly: 798 characters, 280 of them outside its footer and menus; real pages measured had 700 and more).
 */
const MIN_BODY_CHARS = 400;
const JS_PLACEHOLDER = /enable javascript|enable js\b|javascript is required|you need to enable javascript|please wait while|loading\.\.\.|자바스크립트를 활성화|자바스크립트가 필요|자바스크립트를 사용|로딩\s?중|불러오는 중/i;

/** Whether the start of a page's text asks for JavaScript or says its content is still loading. */
export function isJsPlaceholder(text: string): boolean {
  return JS_PLACEHOLDER.test(text.slice(0, 1500));
}
/**
 * A signed-in site answering a reader without its cookies often shows a short page with enough text and no password
 * field, only a notice: such a page of a login host goes to the browser that holds the sign-in.
 */
/** After "회원 전용 / 회원만 / 멤버만": an offer for members (a shop's "회원 전용 혜택"), not a notice. */
export const MEMBERS_OFFER_WORDS: readonly string[] = ["혜택", "할인", "쿠폰", "이벤트", "특가", "가격", "적립", "프로모션"];
/** After "로그인 후 / 로그인이 필요": what signing in lets one do on a page that is shown (a chat box's prompt), not a notice. */
export const SIGN_IN_ACTION_WORDS: readonly string[] = ["채팅", "댓글", "작성", "글쓰기", "참여", "좋아요", "구독", "구매", "주문", "장바구니", "찜", "신청", "응모", "입력", "제출", "설문"];
/** After "members only / subscribers only": an offer, not a notice. */
export const MEMBERS_OFFER_WORDS_EN: readonly string[] = ["deal", "discount", "offer", "price", "coupon"];
/** "로그인이 필요하지 않습니다", "로그인이 필요 없습니다": the opposite of a notice. */
const NOT_NEEDED = /^\s*(?:하지\s*않|하진\s*않|치\s*않|없)/;
/** How far after a phrase (in the same sentence) one of those words makes it no notice. */
export const MEMBERS_ONLY_LOOKAHEAD_CHARS = 20;
/** The members-only phrases, each with the words that make it something else when they follow it. "sign in to view" is always a notice. */
const MEMBERS_ONLY_PHRASES: readonly { phrase: RegExp; notBefore: readonly string[] }[] = [
  { phrase: /회원만|회원\s?전용|멤버만/g, notBefore: MEMBERS_OFFER_WORDS },
  { phrase: /로그인 후|로그인이 필요/g, notBefore: SIGN_IN_ACTION_WORDS },
  { phrase: /members only|members-only|subscribers only/gi, notBefore: MEMBERS_OFFER_WORDS_EN },
  { phrase: /sign in to view|log in to view/gi, notBefore: [] },
];
/**
 * Where a sentence ends: punctuation, a line break (the converter puts one between blocks), or a Korean sentence ending
 * ("있습니다", "주세요"), which a page often leaves without a full stop before the next block.
 */
const SENTENCE_END = /[.!?。\n]|니다|세요|십시오|해요|어요|아요/;

/** Whether `text` has a members-only phrase that starts before `head` and is not an offer or an action prompt. */
export function hasMembersOnlyPhrase(text: string, head = text.length): boolean {
  for (const { phrase, notBefore } of MEMBERS_ONLY_PHRASES) {
    for (const m of text.matchAll(phrase)) {
      if (m.index >= head) break;
      let after = text.slice(m.index + m[0].length, m.index + m[0].length + MEMBERS_ONLY_LOOKAHEAD_CHARS);
      // Cut after the ending itself: "좋아요" holds the ending "아요" and is still read whole.
      const end = SENTENCE_END.exec(after);
      if (end) after = after.slice(0, end.index + end[0].length);
      after = after.toLowerCase();
      if (!NOT_NEEDED.test(after) && !notBefore.some((w) => after.includes(w))) return true;
    }
  }
  return false;
}
/** Only a page shorter than this is taken for a members-only notice (a long article that mentions members is content). */
export const MEMBERS_ONLY_MAX_CHARS = 3_000;

/** A page with this much text of its own (outside the header, menus and footer) is not a members-only notice. */
export const MEMBERS_ONLY_BODY_MAX_CHARS = 300;
/** A longer body is a notice when the phrase is within its first this many characters (and the page is under MEMBERS_ONLY_MAX_CHARS). */
export const MEMBERS_ONLY_NOTICE_HEAD = 500;

export interface RenderSignals {
  rule?: Pick<WebRule, "render">;
  visibleChars: number;
  /** Visible text outside the header, menus and footer (unknown: not judged). */
  bodyChars?: number;
  /** The first MEMBERS_ONLY_MAX_CHARS characters of that text: the notice is looked for here, not in the menus. */
  bodyText?: string;
  /** The page's visible text (its first MEMBERS_ONLY_MAX_CHARS characters are enough). */
  text: string;
  /** What the page's scripts are still to fill in: "a table with no rows". */
  toFill?: string;
  botCheck: boolean;
  login: boolean;
  loginHost: boolean;
}

/** A login host's short page with a members-only phrase (direct, or still so in the browser: then a sign-in is missing). */
export function membersOnlyNotice(o: Pick<RenderSignals, "loginHost" | "visibleChars" | "text"> & Partial<Pick<RenderSignals, "bodyChars" | "bodyText">>): boolean {
  // With the body's text the notice is judged there only: a public page's "로그인/회원가입" menu is not one. A short body
  // is a notice whatever it says around it; a longer one (a div layout with its notice on top) only when the page is short
  // and the phrase opens the body.
  // A phrase followed by an offer or an action word ("회원 전용 혜택", "로그인 후 채팅에 참여") is not a notice.
  if (o.bodyText !== undefined) {
    if (!o.loginHost || !hasMembersOnlyPhrase(o.bodyText)) return false;
    return (o.bodyChars ?? o.bodyText.length) < MEMBERS_ONLY_BODY_MAX_CHARS || (o.visibleChars < MEMBERS_ONLY_MAX_CHARS && hasMembersOnlyPhrase(o.bodyText, MEMBERS_ONLY_NOTICE_HEAD));
  }
  return o.loginHost && o.visibleChars < MEMBERS_ONLY_MAX_CHARS && hasMembersOnlyPhrase(o.text.slice(0, MEMBERS_ONLY_MAX_CHARS));
}

export function renderNeed(o: RenderSignals): { needed: boolean; reason?: string } {
  if (o.rule?.render === "never") return { needed: false };
  if (o.rule?.render === "always") return { needed: true, reason: "site rule: render always" };
  // A login host's public pages read directly; its sign-in page goes to the browser that holds the sign-in (design 6.3).
  if (o.loginHost && o.login) return { needed: true, reason: "login host" };
  if (o.login) return { needed: true, reason: "login page" };
  if (o.botCheck) return { needed: true, reason: "bot-check page" };
  if (membersOnlyNotice(o)) return { needed: true, reason: "members-only notice" };
  if (o.visibleChars < MIN_VISIBLE_CHARS) return { needed: true, reason: `little text (${o.visibleChars} chars)` };
  if (o.bodyChars !== undefined && o.bodyChars < MIN_BODY_CHARS) return { needed: true, reason: `only menus and a footer (${o.bodyChars} chars besides them)` };
  if (isJsPlaceholder(o.text)) return { needed: true, reason: "JavaScript placeholder" };
  if (o.toFill !== undefined) return { needed: true, reason: `${o.toFill}: the page's scripts fill it in` };
  return { needed: false };
}
