// Two-set (2beolsik) Hangul to keys. Pure table work: a syllable splits into initial, medial and final, each one or two keys.
import { SonbalError } from "../../core/types.js";
import { keyOfChar, type KeyDef } from "./keymap.js";

// Key letters per jamo on the two-set layout; an upper-case letter is Shift + that key.
const INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const INITIAL_KEYS = ["r", "R", "s", "e", "E", "f", "a", "q", "Q", "t", "T", "d", "w", "W", "c", "z", "x", "v", "g"];
const MEDIALS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
const MEDIAL_KEYS = ["k", "o", "i", "O", "j", "p", "u", "P", "h", "hk", "ho", "hl", "y", "n", "nj", "np", "nl", "b", "m", "ml", "l"];
const FINALS = ["", "ㄱ", "ㄲ", "ㄳ", "ㄴ", "ㄵ", "ㄶ", "ㄷ", "ㄹ", "ㄺ", "ㄻ", "ㄼ", "ㄽ", "ㄾ", "ㄿ", "ㅀ", "ㅁ", "ㅂ", "ㅄ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"];
const FINAL_KEYS = ["", "r", "R", "rt", "s", "sw", "sg", "e", "f", "fr", "fa", "fq", "ft", "fx", "fv", "fg", "a", "q", "qt", "t", "T", "d", "w", "c", "z", "x", "v", "g"];

// Compatibility jamo (U+3131-U+3163) alone: the 30 consonants, then the 21 vowels.
const COMPAT_CONSONANTS = "ㄱㄲㄳㄴㄵㄶㄷㄸㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅃㅄㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const JAMO = new Map<string, string>();
INITIALS.split("").forEach((j, i) => JAMO.set(j, INITIAL_KEYS[i]!));
FINALS.forEach((j, i) => { if (j && !JAMO.has(j)) JAMO.set(j, FINAL_KEYS[i]!); });
MEDIALS.split("").forEach((j, i) => JAMO.set(j, MEDIAL_KEYS[i]!));
if (COMPAT_CONSONANTS.split("").some((j) => !JAMO.has(j))) throw new Error("hangul table: a consonant has no keys");

/** A precomposed syllable (U+AC00-U+D7A3) or a compatibility jamo (U+3131-U+3163). */
export function isHangul(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (c >= 0xac00 && c <= 0xd7a3) || (c >= 0x3131 && c <= 0x3163);
}

function keysOf(letters: string): KeyDef[] {
  return letters.split("").map((l) => {
    const d = keyOfChar(l);
    if (!d) throw new Error(`hangul table: no key for ${l}`);
    return d;
  });
}

/** The two-set keys that type one syllable or compatibility jamo. */
export function hangulKeys(syllable: string): KeyDef[] {
  const c = syllable.codePointAt(0) ?? 0;
  if (c >= 0xac00 && c <= 0xd7a3) {
    const s = c - 0xac00;
    return keysOf(INITIAL_KEYS[Math.floor(s / 588)]! + MEDIAL_KEYS[Math.floor((s % 588) / 28)]! + FINAL_KEYS[s % 28]!);
  }
  const letters = JAMO.get(syllable);
  if (!letters) throw new SonbalError("bad_request", `hangulKeys: "${syllable}" is not Hangul`);
  return keysOf(letters);
}
