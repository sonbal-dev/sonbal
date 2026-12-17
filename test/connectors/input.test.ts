import { describe, expect, it } from "vitest";
import { toJsonSchema, validateInput } from "../../src/connectors/input.js";

describe("input validation", () => {
  it("coerces, defaults and rejects input", () => {
    const s = { n: { type: "integer", required: true }, f: { type: "boolean", default: false }, m: { type: "string", enum: ["spot", "um"] } } as const;
    expect(validateInput(s, { n: "5", m: "um" })).toEqual({ ok: true, value: { n: 5, f: false, m: "um" } });
    expect(validateInput(s, { m: "x", z: 1 })).toMatchObject({ ok: false }); expect(toJsonSchema(s).required).toEqual(["n"]);
  });
  it("accepts any of several listed types", () => {
    const s = { body: { type: ["object", "string"] } } as const;
    expect(validateInput(s, { body: { a: 1 } })).toMatchObject({ ok: true }); expect(validateInput(s, { body: "x" })).toMatchObject({ ok: true });
    expect(validateInput(s, { body: 3 })).toMatchObject({ ok: false }); expect(toJsonSchema(s).properties.body).toMatchObject({ type: ["object", "string"] });
  });
  it("handles missing schema, non-object args and bad values", () => {
    expect(validateInput(undefined, undefined)).toEqual({ ok: true, value: {} });
    expect(validateInput(undefined, { a: 1 })).toMatchObject({ ok: false });
    expect(validateInput({}, "x")).toMatchObject({ ok: false });
    const s = { n: { type: "number" }, b: { type: "boolean" }, l: { type: "array" } } as const;
    expect(validateInput(s, { n: "1.5", b: "true", l: [1] })).toEqual({ ok: true, value: { n: 1.5, b: true, l: [1] } });
    expect(validateInput(s, { n: "abc" })).toMatchObject({ ok: false }); expect(validateInput(s, { l: "x" })).toMatchObject({ ok: false });
    expect(validateInput({ a: { type: "string", required: true } }, {})).toMatchObject({ ok: false });
    expect(toJsonSchema(undefined)).toEqual({ type: "object", properties: {} });
  });
  it("does not treat inherited properties as declared arguments", () => {
    expect(validateInput({ a: { type: "string" } }, { constructor: "x" })).toMatchObject({ ok: false });
    expect(validateInput({ toString: { type: "string", required: true } } as const, {})).toMatchObject({ ok: false });
  });
  it("emits items for every array schema and checks declared item types", () => {
    const s = { l: { type: "array" }, tags: { type: "array", items: { type: "string" } }, body: { type: ["object", "array"] },
      pick: { type: "array", items: { type: "string", enum: ["a", "b"] } }, n: { type: "number" } } as const;
    const p = toJsonSchema(s).properties as Record<string, Record<string, unknown>>;
    expect(p.l!.items).toEqual({}); expect(p.tags!.items).toEqual({ type: "string" }); expect(p.body!.items).toEqual({});
    expect(p.pick!.items).toEqual({ type: "string", enum: ["a", "b"] }); expect(p.n).not.toHaveProperty("items");
    expect(validateInput(s, { tags: ["x", "y"], pick: ["a"] })).toMatchObject({ ok: true });
    const bad = validateInput(s, { tags: ["x", 2] }); expect(bad).toMatchObject({ ok: false });
    expect((bad as { errors: string[] }).errors[0]).toMatch(/items must be string \(item 1/);
    expect(validateInput(s, { pick: ["c"] })).toMatchObject({ ok: false });
  });
});
