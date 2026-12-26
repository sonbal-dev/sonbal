// Korean amounts in words. A reader who turns 125,754 억원 or 2,180,000 만원 into 조 and 억 by hand drops or adds a digit.

/** 1234567 as "1,234,567". By hand: toLocaleString makes a formatter each time, and 60,000 rows of a market kept a small server from answering anyone for 14 s. */
const say = (x: number): string => String(x).replace(/\B(?=(?:\d{3})+$)/g, ",");

/** A whole amount times `unit` (1 = 원, 10_000 = 만원, 1e8 = 억원) in its two largest parts: "12조 5,754억원", "218억원", "9,500원". */
export function wonInWords(v: unknown, unit = 1): string | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?[\d,]*\d[\d,]*\s*$/.test(v) ? Number(v.replaceAll(",", "")) : NaN;
  const won = n * unit;
  if (!Number.isInteger(n) || !Number.isSafeInteger(won)) return undefined;
  if (n < 0) return `-${wonInWords(-n, unit)}`;
  const two = (big: number, name: string, small: number, rest: string): string => (small === 0 ? `${say(big)}${name}원` : `${say(big)}${name} ${say(small)}${rest}원`);
  if (won >= 1e12) return two(Math.floor(won / 1e12), "조", Math.floor((won % 1e12) / 1e8), "억");
  if (won >= 1e8) return two(Math.floor(won / 1e8), "억", Math.floor((won % 1e8) / 1e4), "만");
  if (won >= 1e4) return two(Math.floor(won / 1e4), "만", won % 1e4, "");
  return unit === 1e4 ? "0만원" : `${say(won)}원`;
}

/** Beside every amount under these names, at any depth, the same amount in words: <name>_read. The value of a name is its unit in 원. A row with another currency stays as it is. */
export function withAmounts(v: unknown, units: Record<string, number>): unknown {
  if (Array.isArray(v)) return v.map((x) => withAmounts(x, units));
  if (v === null || typeof v !== "object") return v;
  const currency = (v as Record<string, unknown>).currency;
  if (typeof currency === "string" && currency !== "" && currency !== "KRW") return v;      // a row that says its amounts are not in won
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    out[k] = withAmounts(x, units);
    const read = Object.hasOwn(units, k) ? wonInWords(x, units[k]) : undefined;
    if (read !== undefined) out[`${k}_read`] = read;
  }
  return out;
}
