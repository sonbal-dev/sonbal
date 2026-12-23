// The US-layout key table: which key types a character. A key needs `text` to put a character in a field (field fact F1).

export interface KeyDef { key: string; code: string; keyCode: number; shift: boolean; text?: string }

/** The Hangul/English toggle key. Page sees key "HangulMode", code "Lang1", keyCode 21 (F1). */
export const LANG1: KeyDef = { key: "HangulMode", code: "Lang1", keyCode: 21, shift: false };
export const LANG2: KeyDef = { key: "HanjaMode", code: "Lang2", keyCode: 25, shift: false };

// [unshifted, shifted, code, keyCode] for the punctuation and digit rows.
const ROWS: [string, string, string, number][] = [
  ["`", "~", "Backquote", 192], ["1", "!", "Digit1", 49], ["2", "@", "Digit2", 50], ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52], ["5", "%", "Digit5", 53], ["6", "^", "Digit6", 54], ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56], ["9", "(", "Digit9", 57], ["0", ")", "Digit0", 48], ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187], ["[", "{", "BracketLeft", 219], ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186], ["'", "\"", "Quote", 222], [",", "<", "Comma", 188], [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];

export const CHARS = new Map<string, KeyDef>();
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

export const ENTER: KeyDef = { key: "Enter", code: "Enter", keyCode: 13, shift: false, text: "\r" };
export const CONTROL = new Map<string, KeyDef>([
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
