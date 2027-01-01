// The name of a downloaded file, as servers of Korean offices send it: raw bytes without a word on their encoding.
import { describe, expect, it } from "vitest";
import { dispositionFilename } from "../../src/core/http.js";

const raw = (bytes: number[]): string => String.fromCharCode(...bytes);

describe("dispositionFilename", () => {
  it("reads raw UTF-8 and raw EUC-KR", () => {
    expect(dispositionFilename(`attachment; filename="${raw([...new TextEncoder().encode("공모 개시.odt")])}"`)).toBe("공모 개시.odt");
    expect(dispositionFilename(`attachment; filename=${raw([0xb0, 0xf8, 0xb0, 0xed])}.hwp`)).toBe("공고.hwp");
  });
  it("leaves Western names and named encodings as they are", () => {
    expect(dispositionFilename(`attachment; filename="r${raw([0xe9])}sum${raw([0xe9])}.pdf"`)).toBe("résumé.pdf");
    expect(dispositionFilename("attachment; filename*=UTF-8''%EA%B3%B5%EA%B3%A0.pdf; filename=x.pdf")).toBe("공고.pdf");
    expect(dispositionFilename('attachment; filename="plain.pdf"')).toBe("plain.pdf");
  });
});
