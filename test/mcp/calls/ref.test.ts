import { describe, expect, it } from "vitest";
import { resolveRefs } from "../../../src/mcp/calls/ref.js";
import type { Envelope } from "../../../src/core/types.js";

const results: Envelope[] = [
  { ok: true, data: { price: 101, rows: [{ id: "a" }, { id: "b" }] } },
  { ok: true, data: "text" },
];
const bad = (ref: unknown, at = 2): void => { expect(() => resolveRefs({ x: ref }, results, at)).toThrow(/\$ref/); };

describe("resolveRefs", () => {
  it("replaces an object that is exactly {$ref} with the value, at any depth", () => {
    expect(resolveRefs({ a: { $ref: "0.data.price" }, b: [{ $ref: "0.data.rows[1].id" }], c: { $ref: "1.data" }, d: 5 }, results, 2))
      .toEqual({ a: 101, b: ["b"], c: "text", d: 5 });
    expect(resolveRefs({ $ref: "0.ok" }, results, 2)).toBe(true);
  });
  it("leaves other objects alone, even with a $ref key plus others or a non-string $ref", () => {
    const a = { x: { $ref: "0.ok", extra: 1 }, y: { $ref: 3 } };
    expect(resolveRefs(a, results, 2)).toEqual(a);
  });
  it("throws bad_request naming the reference for a forward, out of range, not-run, malformed or missing path", () => {
    const refs = ["2.data", "5.data", "0.data.nope", "0.data.rows[2]", "0.data.price[0]", "data", "0.", "0..data", "0.data.__proto__", "0.data.rows[-1]", "1.data[0]", "9.x"];
    for (const r of refs) {
      expect(() => resolveRefs({ x: { $ref: r } }, results, 2), r).toThrow(expect.objectContaining({ cause: "bad_request", message: expect.stringContaining(`"${r}"`) }));
    }
    expect(() => resolveRefs({ $ref: "1.data" }, [results[0]!, undefined as unknown as Envelope], 2)).toThrow(expect.objectContaining({ cause: "bad_request", message: expect.stringMatching(/has not run/) }));
  });
  it("a $ref inside an object that has other keys is still resolved in its children, and the object itself is kept", () => {
    expect(resolveRefs({ $ref: "0.ok", extra: { $ref: "0.data.price" } }, results, 2)).toEqual({ $ref: "0.ok", extra: 101 });
  });
  it("keeps an own __proto__ key as a plain key, with no inherited property", () => {
    const out = resolveRefs(JSON.parse('{"body":{"__proto__":{"admin":true},"k":1}}'), results, 2) as { body: Record<string, unknown> };
    expect(Object.hasOwn(out.body, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(out.body)).toBe(Object.prototype);
    expect((out.body as { admin?: unknown }).admin).toBeUndefined();
    expect(out.body.k).toBe(1);
  });
  it("a resolved value is a copy, not a reference into the step's envelope", () => {
    const out = resolveRefs({ r: { $ref: "0.data.rows" } }, results, 2) as { r: Array<{ id: string }> };
    out.r[0]!.id = "changed";
    expect((results[0]!.data as { rows: Array<{ id: string }> }).rows[0]!.id).toBe("a");
  });
});
