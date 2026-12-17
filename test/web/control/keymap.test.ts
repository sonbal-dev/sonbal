import { describe, expect, it } from "vitest";
import { keyOfChar, parseCombo, splitChars, toPhysical, LANG1 } from "../../../src/web/control/keymap.js";

describe("keyOfChar", () => {
  it("maps letters, digits, the shifted row and space on the US layout", () => {
    expect(keyOfChar("a")).toEqual({ key: "a", code: "KeyA", keyCode: 65, shift: false, text: "a" });
    expect(keyOfChar("A")).toMatchObject({ key: "A", code: "KeyA", keyCode: 65, shift: true, text: "A" });
    expect(keyOfChar("!")).toMatchObject({ code: "Digit1", shift: true, text: "!" });
    expect(keyOfChar("1")).toMatchObject({ code: "Digit1", keyCode: 49, shift: false });
    expect(keyOfChar(",")).toMatchObject({ code: "Comma", shift: false });
    expect(keyOfChar("<")).toMatchObject({ code: "Comma", shift: true });
    expect(keyOfChar(" ")).toMatchObject({ code: "Space", keyCode: 32, text: " " });
  });

  it("control characters (m7)", () => {
    for (const c of ["\n", "\r", "\r\n"]) expect(keyOfChar(c)).toMatchObject({ key: "Enter", code: "Enter", keyCode: 13, text: "\r" });
    expect(keyOfChar("\t")).toMatchObject({ key: "Tab", code: "Tab", keyCode: 9, text: "\t" });
    expect(keyOfChar("\b")).toMatchObject({ key: "Backspace", code: "Backspace", keyCode: 8 });
    expect(keyOfChar("\x1b")).toMatchObject({ key: "Escape", code: "Escape", keyCode: 27 });
    expect(keyOfChar("\x07")).toBeUndefined();
    expect(keyOfChar("\x7f")).toBeUndefined();
    expect(keyOfChar("é")).toBeUndefined();
  });
});

describe("splitChars", () => {
  it("splits by code point and keeps CRLF as one unit", () => {
    expect(splitChars("a\r\nb")).toEqual(["a", "\r\n", "b"]);
    expect(splitChars("a😀")).toEqual(["a", "😀"]);
  });
});

describe("parseCombo", () => {
  it("reads modifiers case-insensitively", () => {
    expect(parseCombo("ctrl+shift+v")).toMatchObject({ mods: ["Control", "Shift"], key: { code: "KeyV" } });
    expect(parseCombo("Cmd+A").mods).toEqual(["Meta"]);
    expect(parseCombo("Option+Control+x").mods).toEqual(["Alt", "Control"]);
  });
  it("reads named keys", () => {
    expect(parseCombo("Enter")).toMatchObject({ mods: [], key: { code: "Enter", keyCode: 13 } });
    expect(parseCombo("F5").key).toMatchObject({ key: "F5", code: "F5", keyCode: 116 });
    expect(parseCombo("ArrowLeft").key).toMatchObject({ code: "ArrowLeft", keyCode: 37 });
    expect(parseCombo("Lang1").key).toEqual(LANG1);
    expect(parseCombo("Lang2").key).toMatchObject({ code: "Lang2" });
    expect(parseCombo("Ctrl++").key).toMatchObject({ code: "Equal", shift: true });
  });
  it("Enter, Return and Tab carry text like the character keys", () => {
    expect(parseCombo("Enter").key).toEqual({ key: "Enter", code: "Enter", keyCode: 13, shift: false, text: "\r" });
    expect(parseCombo("Return").key).toEqual({ key: "Enter", code: "Enter", keyCode: 13, shift: false, text: "\r" });
    expect(parseCombo("Tab").key).toEqual({ key: "Tab", code: "Tab", keyCode: 9, shift: false, text: "\t" });
    expect(parseCombo("Esc").key).toEqual({ key: "Escape", code: "Escape", keyCode: 27, shift: false });
  });
  it("a lone plus is the plus key; a trailing plus after a modifier is refused naming it", () => {
    expect(parseCombo("+").key).toMatchObject({ code: "Equal", shift: true });
    expect(() => parseCombo("Ctrl+")).toThrow(/"Ctrl"/);
    try { parseCombo("Ctrl+"); } catch (e) { expect((e as { cause: string }).cause).toBe("bad_request"); }
  });
  it("names the part it cannot read", () => {
    expect(() => parseCombo("Ctrl+Nope")).toThrow(/Nope/);
    try { parseCombo("Ctrl+Nope"); } catch (e) { expect((e as { cause: string }).cause).toBe("bad_request"); }
    expect(() => parseCombo("Bogus+A")).toThrow(/Bogus/);
    expect(() => parseCombo("")).toThrow();
  });
  it("defines LANG1 from field fact F1", () => {
    expect(LANG1).toEqual({ key: "HangulMode", code: "Lang1", keyCode: 21, shift: false });
  });
});

describe("toPhysical control characters", () => {
  it("types them as keys without a toggle", () => {
    const r = toPhysical("a\nb\tc", {});
    expect(r.map((x) => (x.kind === "toggle" ? "Lang1" : x.def.code))).toEqual(["KeyA", "Enter", "KeyB", "Tab", "KeyC"]);
  });
  it("names an unprintable character without printing it", () => {
    expect(() => toPhysical("a\x7f", {})).toThrow(/^that character \(U\+007F\)/);
    expect(() => toPhysical("\x07", {})).toThrow(/^that character \(U\+0007\)/);
  });
});
