// Redaction registry: every credential value is registered here, and redact() strips it
// (and its URL/JSON-encoded forms) from any text before it leaves the process.

export const MASK = "***";
const MIN_LEN = 6;
const BS = String.fromCharCode(92);
const NUMBER_CHARS = /[0-9.eE+\-*]/;

/**
 * Quotes each unquoted token that holds a mask and sits as a JSON value: outside any string, after `:`, `[` or `,`
 * (spaces between) and before `,`, `]` or `}`. Text inside strings, and plain text without that shape, is left as is.
 */
function quoteBareMasks(text: string): string {
  let out = "";
  let inString = false;
  let prev = "";   // the last character outside strings that is not a space
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === BS) { out += text[i + 1] ?? ""; i++; }
      else if (c === "\"") { inString = false; prev = c; }
      continue;
    }
    if (c === "\"") { inString = true; out += c; continue; }
    if ((prev === ":" || prev === "[" || prev === ",") && NUMBER_CHARS.test(c)) {
      let j = i;
      while (j < text.length && NUMBER_CHARS.test(text[j]!)) j++;
      const token = text.slice(i, j);
      let k = j;
      while (k < text.length && /\s/.test(text[k]!)) k++;
      const next = text[k];
      if (token.includes(MASK) && (next === "," || next === "]" || next === "}")) out += `"${token}"`;
      else out += token;
      prev = token[token.length - 1]!;
      i = j - 1;
      continue;
    }
    out += c;
    if (!/\s/.test(c)) prev = c;
  }
  return out;
}

interface Form {
  text: string;
  pattern: RegExp;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\\/-]/g, (c) => BS + c);
}

// Percent escapes (%XX) and unicode escapes (BS + uXXXX) match case-insensitively on their hex digits.
function toPattern(text: string): RegExp {
  const hexEscape = new RegExp(`(%[0-9A-Fa-f]{2}|${escapeRegExp(BS)}u[0-9A-Fa-f]{4})`);
  const source = text
    .split(hexEscape)
    .map((part, i) =>
      i % 2 === 0
        ? escapeRegExp(part)
        : [...part].map((c) => (/[a-f]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : escapeRegExp(c))).join(""),
    )
    .join("");
  return new RegExp(source, "g");
}

function asciiEscape(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += code > 0x7f ? `${BS}u${code.toString(16).padStart(4, "0")}` : s[i];
  }
  return out;
}

function derivedForms(value: string): string[] {
  const builders: Array<() => string> = [
    () => encodeURIComponent(value),
    () => encodeURIComponent(value).replace(/%20/g, "+"),
    () => encodeURI(value),
    () => new URLSearchParams([["k", value]]).toString().slice(2),
    () => JSON.stringify(value).slice(1, -1),
    () => JSON.stringify(value).slice(1, -1).split("/").join(`${BS}/`),
    () => asciiEscape(JSON.stringify(value).slice(1, -1)),
    () => asciiEscape(JSON.stringify(value).slice(1, -1).split("/").join(`${BS}/`)),
  ];
  const out: string[] = [];
  for (const build of builders) {
    try {
      out.push(build());
    } catch {
      // A form that cannot be built (e.g. a lone surrogate) must not stop the others, nor the raw value.
    }
  }
  return out;
}

/** The distinct texts a value is masked in: the value itself and its encoded forms. */
function formTexts(value: string): Set<string> {
  return new Set([value, ...derivedForms(value)].filter((t) => t));
}

const RECENT_MIN_CHARS = 100_000;
const RECENT_MAX = 4;

export class Redactor {
  /** Each masked value and the holders that hold it. "" is the vault and the gate secrets (register); others are sessions (hold). */
  private readonly held = new Map<string, Set<string>>();
  /** Longest text first: encoded forms contain raw prefixes. */
  private forms: Form[] = [];
  /** How many held values produce each form text, so dropping one keeps forms the others still need. */
  private readonly refs = new Map<string, number>();
  /**
   * One pattern matching any form, built when first needed after a change. Most texts hold no secret: one scan of the
   * text tells so, instead of one scan per form. When it finds one, the forms are still replaced one by one, longest
   * first (a single alternation would let a shorter form that starts earlier leave part of a longer one unmasked).
   */
  private anyForm: RegExp | null | undefined;
  /** Large texts redacted lately (a long document read page by page is redacted whole for each page); cleared on any change. */
  private readonly recent = new Map<string, string>();

  register(value: string | undefined | null): void {
    if (value) this.hold(value, "");
  }

  /** Stops masking a value for the holder "" (the vault); a value a session still holds stays masked. */
  unregister(value: string | undefined | null): void {
    if (!value) return;
    this.drop(value, "");
  }

  /** Masks `value` for as long as `holder` holds it. False, holding nothing, for a value shorter than MIN_LEN. */
  hold(value: string, holder: string): boolean {
    if (!value || value.length < MIN_LEN) return false;
    const holders = this.held.get(value);
    if (holders) { holders.add(holder); return true; }
    this.held.set(value, new Set([holder]));
    for (const text of formTexts(value)) {
      const n = this.refs.get(text) ?? 0;
      this.refs.set(text, n + 1);
      if (n === 0) this.insert({ text, pattern: toPattern(text) });
    }
    return true;
  }

  /** Drops `holder` from every value it holds; the number of values that stopped being masked. */
  release(holder: string): number {
    let n = 0;
    for (const value of [...this.held.keys()]) if (this.drop(value, holder)) n++;
    return n;
  }

  /** Removes one holder of a value; true when that was the last one and the value is no longer masked. */
  private drop(value: string, holder: string): boolean {
    const holders = this.held.get(value);
    if (!holders || !holders.delete(holder) || holders.size > 0) return false;
    this.held.delete(value);
    const gone = new Set<string>();
    for (const text of formTexts(value)) {
      const n = (this.refs.get(text) ?? 1) - 1;
      if (n > 0) this.refs.set(text, n);
      else { this.refs.delete(text); gone.add(text); }
    }
    if (gone.size) { this.forms = this.forms.filter((f) => !gone.has(f.text)); this.anyForm = undefined; this.recent.clear(); }
    return true;
  }

  /** Keeps `forms` ordered longest first without re-sorting; equal lengths stay in registration order. */
  private insert(form: Form): void {
    let lo = 0;
    let hi = this.forms.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.forms[mid]!.text.length >= form.text.length) lo = mid + 1;
      else hi = mid;
    }
    this.forms.splice(lo, 0, form);
    this.anyForm = undefined;
    this.recent.clear();
  }

  /** redact() for a large text that is likely to come again (the whole of a paged document): the last few are kept. */
  redactWhole(text: string): string {
    if (text.length < RECENT_MIN_CHARS) return this.redact(text);
    const hit = this.recent.get(text);
    if (hit !== undefined) return hit;
    const out = this.redact(text);
    if (this.recent.size >= RECENT_MAX) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(text, out);
    return out;
  }

  private mayHold(text: string): boolean {
    if (this.anyForm === undefined) this.anyForm = this.forms.length ? new RegExp(this.forms.map((f) => f.pattern.source).join("|")) : null;
    return this.anyForm !== null && this.anyForm.test(text);
  }

  redact(text: string): string {
    if (!this.mayHold(text)) return text;
    let out = text;
    let masked = false;
    for (const form of this.forms) out = out.replace(form.pattern, () => { masked = true; return MASK; });
    // A value that was a bare JSON number (`"n":98765432`) leaves `"n":***`, which is not JSON: quote such tokens, so
    // a masked answer still parses. Only an unquoted token after `:`, `[` or `,` and before `,`, `]` or `}` is touched.
    return masked ? quoteBareMasks(out) : out;
  }

  /** How many times any registered value appears in `text`, in any of its encoded forms (longest form first, no double counting). */
  count(text: string): number {
    if (!this.mayHold(text)) return 0;
    let out = text;
    let n = 0;
    for (const form of this.forms) out = out.replace(form.pattern, () => { n++; return MASK; });
    return n;
  }

  has(value: string): boolean {
    return this.held.has(value);
  }
}
