import { describe, expect, it } from "vitest";
import type { ConnectorDef } from "../../src/connectors/schema.js";
import { noteHangul, refuseHangul } from "../../src/mcp-ext/hangul.js";

const def = { id: "trips", hangul: { refuse: ["find.query"], note: ["hotels.query"] } } as unknown as ConnectorDef;

describe("place names in Korean letters", () => {
  it("refuses one the server takes for another place, and lets every other through", () => {
    expect(() => refuseHangul(def, "find", { query: "오사카" })).toThrow(/English names only.*"오사카".*nothing was sent/);
    for (const [tool, args] of [["find", { query: "Osaka" }], ["find", { query: "大阪" }], ["find", { city: "오사카" }], ["hotels", { query: "부산" }]] as const) expect(() => refuseHangul(def, tool, args)).not.toThrow();
  });

  it("says beside an answer what to try when it is of another city", () => {
    expect(noteHangul({ ok: true, data: [], note: "a" }, def, "hotels", { query: "부산" }).note).toMatch(/^a; .*"부산".*"Busan"/);
    expect(noteHangul({ ok: false, error: "none" }, def, "hotels", { query: "도쿄" }).next_steps).toEqual([expect.stringContaining("English name")]);
    expect(noteHangul({ ok: true, data: [] }, def, "hotels", { query: "Busan" }).note).toBeUndefined();
  });
});
