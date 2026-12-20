// JSON.parse that keeps integers too large for a double exact. Exchanges send order and trade ids such as
// 8389766279621306451 as bare numbers; JSON.parse would round them (…306000), so they would no longer match the same id
// sent as a string elsewhere. An integer literal outside the safe range becomes a string with the same digits; every
// other value parses as JSON.parse would.

/** Parses JSON like JSON.parse, but an integer beyond Number.MAX_SAFE_INTEGER comes back as its digits (a string). */
export function parseJsonExact(text: string): unknown {
  return JSON.parse(quoteBigIntegers(text));
}

/** The text with every integer literal outside the safe range wrapped in quotes; strings are left untouched. */
export function quoteBigIntegers(text: string): string {
  // Fast path: no run of 16 or more digits anywhere, so nothing can be out of range.
  if (!/\d{16}/.test(text)) return text;
  let out = "";
  let last = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 34) { // a string: skip to its closing quote
      i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === 92) { i += 2; continue; }
        if (d === 34) break;
        i++;
      }
      i++;
      continue;
    }
    if (c === 45 || (c >= 48 && c <= 57)) { // a number
      const start = i;
      if (c === 45) i++;
      while (i < n && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      const intEnd = i;
      let fraction = false;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === 46 || d === 101 || d === 69 || d === 43 || d === 45 || (d >= 48 && d <= 57)) { fraction = true; i++; } else break;
      }
      if (!fraction) {
        const digits = intEnd - start - (c === 45 ? 1 : 0);
        if (digits >= 16 && !Number.isSafeInteger(Number(text.slice(start, intEnd)))) {
          out += text.slice(last, start) + '"' + text.slice(start, intEnd) + '"';
          last = intEnd;
        }
      }
      continue;
    }
    i++;
  }
  return last === 0 ? text : out + text.slice(last);
}
