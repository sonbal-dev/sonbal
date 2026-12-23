// A country's two-letter code from its Korean or English name: an AI asked about 태국 writes 태국 where TH is wanted.
import type { InputField } from "./schema.js";

const TWO_LETTERS = "^[A-Za-z]{2}$";
/** An argument that takes a country's two-letter code. */
export const isCountryCode = (f: InputField): boolean => f.pattern === TWO_LETTERS && /\balpha-2\b/.test(f.description ?? "");

const bare = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Everyday names the standard lists do not have. */
const EVERYDAY: Record<string, string> = {
  한국: "KR", 남한: "KR", korea: "KR", southkorea: "KR", republicofkorea: "KR", 북한: "KP", northkorea: "KP", usa: "US", america: "US", unitedstatesofamerica: "US", uk: "GB", britain: "GB", greatbritain: "GB", england: "GB",
  홍콩: "HK", hongkong: "HK", 마카오: "MO", macau: "MO", macao: "MO", 터키: "TR", turkey: "TR", uae: "AE", 아랍에미리트: "AE", 타이완: "TW", 타이: "TH", 체코: "CZ", czechrepublic: "CZ", vietnam: "VN", 호주: "AU", 오스트레일리아: "AU",
};
let names: Map<string, string> | undefined;

function all(): Map<string, string> {
  const out = new Map<string, string>();
  const lists = ["en", "ko"].map((l) => new Intl.DisplayNames([l], { type: "region", fallback: "none" }));
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    // Codes that stand for no country (EU, UN, ZZ), or for one that is gone or has another code.
    if (/^(?:EU|EZ|UN|ZZ|X[A-Z]|Q[A-Z])$/.test(code) || Intl.getCanonicalLocales(`und-${code}`)[0] !== `und-${code}`) continue;
    for (const l of lists) { const n = l.of(code); if (n !== undefined && !out.has(bare(n))) out.set(bare(n), code); }
  }
  for (const [n, code] of Object.entries(EVERYDAY)) out.set(bare(n), code);
  return out;
}

/** The code of the country so named; undefined when no country is. */
export function countryCode(name: string): string | undefined {
  const n = bare(name);
  return n === "" ? undefined : (names ??= all()).get(n);
}
