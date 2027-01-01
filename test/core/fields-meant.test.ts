import { describe, expect, it } from "vitest";
import { narrow, render } from "../../src/core/envelope.js";
import { properNames } from "../../src/mcp/names.js";
import { Redactor } from "../../src/core/redact.js";

const data = [{ date: "2026-12-30", close: 5, volume: 9 }, { date: "2026-12-31", close: 6, volume: 8 }];
const keys = (fields: string[], of: unknown = data): string[] => { const r = (narrow({ ok: true, data: of }, fields, undefined) as any).data; return Object.keys(Array.isArray(r) ? r[0] : r.rows[0]); };

describe("fields written in other ways", () => {
  it("are put under the names the rows have", () => {
    expect(keys(["Date", "CLOSE"])).toEqual(["date", "close"]); expect(keys(["date,close"])).toEqual(["date", "close"]); expect(keys(["data.close", "data[].date"])).toEqual(["close", "date"]);
    expect(keys(["*"])).toEqual(["date", "close", "volume"]); expect(keys(["-volume"])).toEqual(["date", "close"]);
    expect(keys(["close"])).toEqual(["close"]); expect(keys(["a,b"], [{ "a,b": 1, c: 2 }])).toEqual(["a,b"]);
  });
  it("a name that stands nowhere is answered with the names there are", () => {
    const page = JSON.parse(render({ ok: true, data }, { fields: ["date", "price"] }, new Redactor())).page;
    expect(page).toMatchObject({ missing_fields: ["price"], columns_are: "date, close, volume" });
    expect((narrow({ ok: true, data }, ["date"], undefined) as any).narrowed.columns_are).toBeUndefined();
  });
});

describe("arguments written beside the tool's name", () => {
  const core = { registry: { get: () => undefined, list: () => [] } } as never, own = { tool: {}, args: {} };
  it("go into args, in batch and in use", () => {
    expect(properNames(core, "batch", { calls: [{ tool: "x", symbol: "A", fields: ["b"] }, { tool: "x" }, { tool: "x", args: { a: 1 } }] }, {})).toEqual({ calls: [{ tool: "x", args: { symbol: "A", fields: ["b"] } }, { tool: "x" }, { tool: "x", args: { a: 1 } }] });
    expect(properNames(core, "use", { name: "x", symbol: "A" }, own)).toEqual({ tool: "x", args: { symbol: "A" } });
  });
  it("a table by its number and several words to search for", () => {
    expect(properNames(core, "read_url", { url: "u", table: 1, search: ["a", "b"] }, {})).toEqual({ url: "u", table: "1", search: "a|b" });
  });
});
