import { describe, expect, it } from "vitest";
import { inSchemaNames, inSchemaTypes, strangers, takes } from "../../src/mcp-ext/schema-check.js";

describe("takes", () => {
  it("names the inputs, the required ones first with their choices, and what was given that is none", () => {
    const schema = { type: "object", required: ["by", "value"], properties: { exact: { type: "boolean" }, by: { type: "string", enum: ["text", "id"] }, value: { type: "string" }, any: {} } };
    expect(takes(schema, { text: "OK" })).toBe('text is not among its inputs; it takes by (required, one of "text", "id"), value (required, string), exact (boolean), any');
    expect(takes(schema, {})).toMatch(/^it takes by/);
    expect(takes({ type: "object" }, { a: 1 })).toBe("");
  });
});

describe("inSchemaTypes", () => {
  it("turns only plain text of a yes or no or a number into that, where the schema wants nothing else", () => {
    const schema = { type: "object", properties: { all: { type: "boolean" }, n: { type: "integer" }, x: { type: "number" }, id: { type: "string" }, either: { type: ["string", "number"] } } };
    expect(inSchemaTypes(schema, { all: "true", n: "5", x: "-1.5", id: "7", either: "8", other: "9" })).toEqual({ all: true, n: 5, x: -1.5, id: "7", either: "8", other: "9" });
    expect(inSchemaTypes(schema, { all: "yes", n: "1.5", x: "1e3", id: "true" })).toEqual({ all: "yes", n: "1.5", x: "1e3", id: "true" });
  });
});

describe("names a server's tool does not have", () => {
  const text = { type: "string" }, hotels = { type: "object", properties: { query: text, check_in: text, check_out: text, adult_count: { type: "integer" }, flyFrom: text, departureDate: text, return_date: text, return_date_to: text } };
  it("go under the one input they can only mean", () => {
    expect(inSchemaNames(hotels, { check_in_date: "a", checkOut: "b", adults: 2, adult: 1, fly_from: "ICN", departure: "d" })).toEqual({ check_in: "a", check_out: "b", adults: 2, adult_count: 1, flyFrom: "ICN", departureDate: "d" });
    expect(inSchemaNames(hotels, { return: "x", from: "ICN", date: "y", check_in: "a", check_in_date: "b" })).toEqual({ return_date: "x", from: "ICN", date: "y", check_in: "a", check_in_date: "b" });
    expect(inSchemaNames(hotels, { max_chars: 5, check_in_day: "a" }, ["max_chars"])).toEqual({ max_chars: 5, check_in: "a" });
  });
  it("are found only where the schema names all it has", () => {
    expect(strangers(hotels, { query: "q", city: "Seoul" })).toEqual(["city"]);
    for (const open of [{ additionalProperties: true }, { additionalProperties: false }, { anyOf: [{}] }, { patternProperties: { "^x": {} } }]) expect(strangers({ ...hotels, ...open }, { city: "Seoul" })).toEqual([]);
    expect(strangers({ type: "object" }, { city: "Seoul" })).toEqual([]);
  });
});
