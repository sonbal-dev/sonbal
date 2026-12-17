// Whether an id or class names a page's header, menus or sidebar (div-based layouts do not use the tags). One rule for
// the converter (text outside the page's chrome) and the sign-in judgment (a login box in the chrome).

/** The names, as lists of words (words are split on "-" and "_"). */
const NAMES: string[][] = [["header"], ["gnb"], ["lnb"], ["snb"], ["sidebar"], ["side", "bar"]];
/** A token that starts with one of these is a state or option of the page (has-sidebar, no-sidebar, fixed-header-layout), not a part. */
const STATE_WORDS = new Set(["has", "with", "without", "no", "is", "show", "hide", "use", "enable", "disable", "fixed", "sticky"]);

const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((w, i) => w === b[i]);

function tokenIsChrome(token: string): boolean {
  const words = token.toLowerCase().split(/[-_]+/).filter(Boolean);
  if (words.length === 0 || STATE_WORDS.has(words[0]!)) return false;
  return NAMES.some((n) => same(words, n)                                   // header, side-bar
    || (words.length > n.length && same(words.slice(0, n.length), n))       // header-wrap, sidebar_left
    || (words.length > n.length && same(words.slice(-n.length), n)));       // site-header, left_sidebar
}

/** `idAndClass`: the element's id and class attributes (any mix of whitespace-separated tokens). */
export function isChromeName(idAndClass: string): boolean {
  return idAndClass.split(/\s+/).some((t) => t !== "" && tokenIsChrome(t));
}
