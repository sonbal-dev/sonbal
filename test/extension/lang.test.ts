import { describe, expect, it } from "vitest";
import { langOf } from "../../extension/src/lang.js";

describe("extension page language", () => {
  it("is Korean for a Korean browser and English otherwise", () => {
    expect(["ko", "ko-KR", "KO-kr"].map(langOf)).toEqual(["ko", "ko", "ko"]);
    expect(["en-US", "ja", "kok", "", undefined].map(langOf)).toEqual(["en", "en", "en", "en", "en"]);
  });
});
