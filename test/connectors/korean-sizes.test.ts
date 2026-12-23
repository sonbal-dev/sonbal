import { describe, expect, it } from "vitest";
import { bySpokenSize } from "../../src/connectors/korean-sizes.js";

describe("a size people say is the exclusive area", () => {
  it("groups the types by it, the one with the most households first, and names the trap", () => {
    const r = bySpokenSize([
      { id: 7, name: "84A", exclusive: 59.96, households: 746 },
      { id: 8, name: "107I", exclusive: 84.94, households: 26 },
      { id: 11, name: "107A", exclusive: 84.98, households: 731 },
    ], "pyeong")!;
    expect(r.sizes).toEqual([
      { spoken_size: "전용 59㎡", pyeong: [7], names: ["84A"], households: 746 },
      { spoken_size: "전용 84㎡", pyeong: [11, 8], names: ["107A", "107I"], households: 757 },
    ]);
    expect(r.note).toContain('"84A" is 전용 59.96㎡, not 84');
  });
  it("no trap, no warning; no areas, nothing", () => {
    expect(bySpokenSize([{ id: 1, name: "110A", exclusive: 84.8, households: 1 }], "area")!.note).not.toContain("here");
    expect(bySpokenSize([{ id: 1, name: "A", exclusive: NaN, households: 1 }], "area")).toBeUndefined();
  });
});
