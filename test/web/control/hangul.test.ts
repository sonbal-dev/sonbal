import { describe, expect, it } from "vitest";
import { hangulKeys } from "../../../src/web/control/hangul.js";
import { toPhysical } from "../../../src/web/control/keymap.js";

const K = { korean: "2beolsik" as const };
const codes = (text: string, o: Parameters<typeof toPhysical>[1] = K): string =>
  toPhysical(text, o).map((s) => (s.kind === "toggle" ? "Lang1" : (s.def.shift ? "+" : "") + s.def.code)).join(" ");

describe("two-set conversion", () => {
  it("converts syllables", () => {
    expect(codes("한글")).toBe("Lang1 KeyG KeyK KeyS KeyR KeyM KeyF Lang1");
    expect(codes("까")).toBe("Lang1 +KeyR KeyK Lang1");
    expect(codes("닭")).toBe("Lang1 KeyE KeyK KeyF KeyR Lang1");
    expect(codes("왜")).toBe("Lang1 KeyD KeyH KeyO Lang1");
    expect(codes("의")).toBe("Lang1 KeyD KeyM KeyL Lang1");
    expect(codes("얘")).toBe("Lang1 KeyD +KeyO Lang1");
    expect(codes("ㅋㅋ")).toBe("Lang1 KeyZ KeyZ Lang1");
  });
  it("toggles only where Latin letters and Hangul meet (Q11: Lang1 at the end only when the state is Korean)", () => {
    expect(codes("abc 한글 1,2 OK")).toBe("KeyA KeyB KeyC Space Lang1 KeyG KeyK KeyS KeyR KeyM KeyF Space Digit1 Comma Digit2 Space Lang1 +KeyO +KeyK");
    expect(codes("a한", { ...K, assume: "korean" })).toBe("Lang1 KeyA Lang1 KeyG KeyK KeyS Lang1");
  });
  it("fails whole when a character has no key", () => {
    expect(() => toPhysical("한글", {})).toThrow(/set korean: "2beolsik" or use mode: "text"/);
    expect(() => toPhysical("ab é", K)).toThrow(/é \(U\+00E9\) has no key on the US layout; use paste/);
    expect(() => toPhysical("😀", K)).toThrow(/U\+1F600.*paste/);
    try { toPhysical("😀", K); } catch (e) { expect((e as { cause: string }).cause).toBe("bad_request"); }
  });
});

describe("hangulKeys", () => {
  it("refuses non-Hangul with bad_request", () => {
    try { hangulKeys("a"); expect.unreachable(); } catch (e) { expect((e as { cause: string }).cause).toBe("bad_request"); }
  });
  it("splits compound medials and finals into two keys", () => {
    const c = (s: string) => hangulKeys(s).map((d) => (d.shift ? "+" : "") + d.code).join(" ");
    expect(c("ㅘ")).toBe("KeyH KeyK");
    expect(c("ㄺ")).toBe("KeyF KeyR");
    expect(c("몫")).toBe("KeyA KeyH KeyR KeyT");
    expect(c("ㅒ")).toBe("+KeyO");
  });
  it("covers every syllable and every compatibility jamo", () => {
    for (let c = 0xac00; c <= 0xd7a3; c++) expect(hangulKeys(String.fromCodePoint(c)).length).toBeGreaterThanOrEqual(2);
    for (let c = 0x3131; c <= 0x3163; c++) expect(hangulKeys(String.fromCodePoint(c)).length).toBeGreaterThanOrEqual(1);
  });
});
