// US-layout key table, control characters and key combos for physical typing. Pure: nothing here touches a page.
// Field fact F1: a key needs `text` to put a character in a field (and "\r" for Enter); each key carries its own modifiers.
import { SonbalError } from "../../core/types.js";
import { hangulKeys, isHangul } from "./hangul.js";

export interface KeyDef { key: string; code: string; keyCode: number; shift: boolean; text?: string }

/** The Hangul/English toggle key. Page sees key "HangulMode", code "Lang1", keyCode 21 (F1). */
export const LANG1: KeyDef = { key: "HangulMode", code: "Lang1", keyCode: 21, shift: false };
const LANG2: KeyDef = { key: "HanjaMode", code: "Lang2", keyCode: 25, shift: false };

// [unshifted, shifted, code, keyCode] for the punctuation and digit rows.
const ROWS: [string, string, string, number][] = [
  ["`", "~", "Backquote", 192], ["1", "!", "Digit1", 49], ["2", "@", "Digit2", 50], ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52], ["5", "%", "Digit5", 53], ["6", "^", "Digit6", 54], ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56], ["9", "(", "Digit9", 57], ["0", ")", "Digit0", 48], ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187], ["[", "{", "BracketLeft", 219], ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186], ["'", "\"", "Quote", 222], [",", "<", "Comma", 188], [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];

const CHARS = new Map<string, KeyDef>();
for (let i = 0; i < 26; i++) {
  const lower = String.fromCharCode(97 + i), upper = lower.toUpperCase(), code = `Key${upper}`, keyCode = 65 + i;
  CHARS.set(lower, { key: lower, code, keyCode, shift: false, text: lower });
  CHARS.set(upper, { key: upper, code, keyCode, shift: true, text: upper });
}
for (const [a, b, code, keyCode] of ROWS) {
  CHARS.set(a, { key: a, code, keyCode, shift: false, text: a });
  CHARS.set(b, { key: b, code, keyCode, shift: true, text: b });
}
CHARS.set(" ", { key: " ", code: "Space", keyCode: 32, shift: false, text: " " });

const ENTER: KeyDef = { key: "Enter", code: "Enter", keyCode: 13, shift: false, text: "\r" };
const CONTROL = new Map<string, KeyDef>([
  ["\n", ENTER], ["\r", ENTER], ["\r\n", ENTER],
  ["\t", { key: "Tab", code: "Tab", keyCode: 9, shift: false, text: "\t" }],
  ["\b", { key: "Backspace", code: "Backspace", keyCode: 8, shift: false }],
  ["\x1b", { key: "Escape", code: "Escape", keyCode: 27, shift: false }],
]);

/** The key that types one character on the US layout; undefined when there is none (other C0 characters, DEL, non-ASCII). */
export function keyOfChar(ch: string): KeyDef | undefined {
  const d = CONTROL.get(ch) ?? CHARS.get(ch);
  return d && { ...d };
}

/** Code points, with "\r\n" as one unit. */
export function splitChars(text: string): string[] {
  const out: string[] = [];
  for (const ch of text) {
    if (ch === "\n" && out[out.length - 1] === "\r") out[out.length - 1] = "\r\n";
    else out.push(ch);
  }
  return out;
}

export type Mod = "Control" | "Shift" | "Alt" | "Meta";
export interface Combo { mods: Mod[]; key: KeyDef }

const MODS: Record<string, Mod> = {
  ctrl: "Control", control: "Control", shift: "Shift", alt: "Alt", option: "Alt", opt: "Alt",
  meta: "Meta", cmd: "Meta", command: "Meta", win: "Meta", windows: "Meta", super: "Meta",
};

const NAMED = new Map<string, KeyDef>();
const named = (key: string, keyCode: number, code = key): void => { NAMED.set(key.toLowerCase(), { key, code, keyCode, shift: false }); };
named("Backspace", 8); named("Escape", 27); named("Delete", 46); named("Insert", 45);
named("Home", 36); named("End", 35); named("PageUp", 33); named("PageDown", 34);
named("ArrowLeft", 37); named("ArrowUp", 38); named("ArrowRight", 39); named("ArrowDown", 40);
for (let i = 1; i <= 12; i++) named(`F${i}`, 111 + i);
NAMED.set("space", { ...CHARS.get(" ")! });
NAMED.set("enter", { ...ENTER });
NAMED.set("tab", { ...CONTROL.get("	")! });
NAMED.set("esc", { ...NAMED.get("escape")! });
NAMED.set("return", { ...ENTER });
NAMED.set("lang1", { ...LANG1 });
NAMED.set("lang2", { ...LANG2 });

const bad = (part: string, whole: string): SonbalError => new SonbalError("bad_request", `cannot read "${part}" in the key combination "${whole}"`);

/** "Ctrl+Shift+V", "Meta+A", "Enter", "F5", "Lang1". The last part is the key; the rest are modifiers. */
export function parseCombo(s: string): Combo {
  // "+" and "Ctrl++" end in the plus key; "Ctrl+" has no key at all.
  const parts = s === "+" ? ["+"] : s.endsWith("++") ? [...s.slice(0, -2).split("+"), "+"] : s.split("+");
  const keyPart = parts.pop() ?? "";
  if (keyPart === "") throw new SonbalError("bad_request", parts.length ? `the key combination "${s}" has no key after "${parts[parts.length - 1]}"` : "the key combination is empty");
  const mods: Mod[] = [];
  for (const p of parts) {
    const m = MODS[p.toLowerCase()];
    if (!m) throw bad(p, s);
    if (!mods.includes(m)) mods.push(m);
  }
  let key = NAMED.get(keyPart.toLowerCase());
  if (!key && [...keyPart].length === 1) key = keyOfChar(/^[A-Za-z]$/.test(keyPart) ? keyPart.toLowerCase() : keyPart);
  if (!key) throw bad(keyPart, s);
  return { mods, key: { ...key } };
}

export type PhysicalStep = { kind: "key"; def: KeyDef } | { kind: "toggle" };

const u = (ch: string): string => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * Plain text as physical key presses. Hangul needs `korean: "2beolsik"`: it is typed as the two-set keys with Lang1 toggles
 * where a Latin letter meets Hangul (counting from `assume`, default English), and one more toggle at the end when the state is Korean.
 * Digits, spaces and punctuation never toggle. Throws before returning anything when a character has no key.
 */
export function toPhysical(text: string, o: { korean?: "2beolsik"; assume?: "english" | "korean" }): PhysicalStep[] {
  const out: PhysicalStep[] = [];
  let korean = o.assume === "korean";
  for (const ch of splitChars(text)) {
    if (isHangul(ch)) {
      if (o.korean !== "2beolsik") throw new SonbalError("bad_request", `${ch} (${u(ch)}) is Hangul: set korean: "2beolsik" or use mode: "text"`);
      if (!korean) { out.push({ kind: "toggle" }); korean = true; }
      for (const def of hangulKeys(ch)) out.push({ kind: "key", def });
      continue;
    }
    const def = keyOfChar(ch);
    if (!def) throw new SonbalError("bad_request", `${/[\u0000-\u001f\u007f]/.test(ch) ? "that character" : ch} (${u(ch)}) has no key on the US layout; use paste`);
    if (/^[A-Za-z]$/.test(ch) && korean) { out.push({ kind: "toggle" }); korean = false; }
    out.push({ kind: "key", def });
  }
  if (korean) out.push({ kind: "toggle" });
  return out;
}
