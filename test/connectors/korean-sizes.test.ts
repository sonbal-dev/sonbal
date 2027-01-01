import { describe, expect, it } from "vitest";
import { eachTradeOnce, askedSize, bySpokenSize, sizeNote } from "../../src/connectors/korean-sizes.js";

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

it("34 where no flat has 전용 34㎡ is 34평, by the supply area; 60 is 59.96㎡, and 61 beside it stays a question", () => {
  const types = [{ id: 1, name: "101A", exclusive: 76.79, households: 5 }, { id: 2, name: "112C", exclusive: 84.94, households: 9 }, { id: 3, name: "81", exclusive: 59.96, households: 3 }];
  expect(askedSize(types, 34, "area")).toMatchObject({ kind: "size", types: [{ id: 2 }] });
  expect(sizeNote(34, "area", [types[1]!], [types[1]!])).toContain("34평 (공급면적), which is 전용 84.94㎡");
  expect(askedSize(types, 84, "area")).toMatchObject({ kind: "size", types: [{ id: 2 }] });
  expect(sizeNote(84, "area", [types[1]!], [types[1]!])).toContain("전용 84㎡");
  expect(askedSize(types, 60, "area")).toMatchObject({ kind: "size", types: [{ id: 3 }] });
  expect(askedSize(types, 61, "area")).toMatchObject({ kind: "none" });
  // 85 is the size of the law: flats of 84.2㎡ are meant, not refused; 125 beside 129 stays a question.
  const flats = [{ id: 1, name: "110", exclusive: 84.21, households: 5 }, { id: 2, name: "160", exclusive: 129.1, households: 2 }];
  expect(askedSize(flats, 85, "area")).toMatchObject({ kind: "size", types: [{ id: 1 }] });
  expect(sizeNote(85, "area", [flats[0]!], [flats[0]!])).toContain("전용 84.21㎡");
  expect(askedSize(flats, 125, "area")).toMatchObject({ kind: "none" });
});

// Both sites gave 24 lets of an officetel (types of 17.57 and 17.56㎡) where the ministry has 13 (2026-12-29).
describe("eachTradeOnce", () => {
  const key = (r: string): string => r;
  it("one list under two areas a hair apart is there once, also when one of them was read less far", () => {
    expect(eachTradeOnce([{ area: 17.57, rows: ["a", "b", "b"] }, { area: 18.18, rows: ["c"] }, { area: 17.56, rows: ["a", "b", "b"] }], key)).toEqual({ lists: [{ area: 17.57, rows: ["a", "b", "b"] }, { area: 18.18, rows: ["c"] }], twice: [17.56] });
    expect(eachTradeOnce([{ area: 17.57, rows: ["a"] }, { area: 17.56, rows: ["a", "b"] }], key)).toEqual({ lists: [{ area: 17.56, rows: ["a", "b"] }], twice: [17.57] });
  });
  it("two contracts alike in one area stay two, and near areas with their own trades both stay", () => {
    const lists = [{ area: 84.98, rows: ["a", "a", "b"] }, { area: 84.94, rows: ["c", "b"] }, { area: 84.9, rows: [] }];
    expect(eachTradeOnce(lists, key)).toEqual({ lists, twice: [] });
    expect(eachTradeOnce([{ area: 59.9, rows: ["a"] }, { area: 84.9, rows: ["a"] }], key).twice).toEqual([]);
  });
});

it("59 is the size where a type has that number too; a small number and one with no such size stay the type", () => {
  const types = [{ id: 3, name: "80A", exclusive: 59.96, households: 378 }, { id: 2, name: "80B", exclusive: 59.96, households: 216 }, { id: 59, name: "272B", exclusive: 200.93, households: 1 }, { id: 17, name: "112K", exclusive: 84.95, households: 213 }, { id: 65, name: "112F", exclusive: 84.96, households: 7 }, { id: 9, name: "28", exclusive: 17.5, households: 20 }];
  expect(askedSize(types, 59, "pyeong")).toMatchObject({ kind: "size", types: [{ id: 3 }, { id: 2 }] });
  expect(askedSize(types, 65, "pyeong")).toEqual({ kind: "type" }); expect(askedSize(types, 17, "pyeong")).toEqual({ kind: "type" }); expect(askedSize(types, 3, "pyeong")).toEqual({ kind: "type" });
});
