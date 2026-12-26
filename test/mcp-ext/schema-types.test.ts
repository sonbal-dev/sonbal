import { describe, expect, it } from "vitest";
import { inSchemaTypes, takes } from "../../src/mcp-ext/schema-check.js";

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
