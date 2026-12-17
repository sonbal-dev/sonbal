import { describe, expect, it } from "vitest";
import { toEnvelope } from "../../src/mcp-ext/result.js";

const o = { connector: "fx", tool: "t", restarted: false };

describe("toEnvelope", () => {
  it("drops the text when it only repeats the structured content (compact or pretty JSON)", () => {
    const sc = { a: 1, list: [{ b: "x" }] };
    for (const text of [JSON.stringify(sc), JSON.stringify(sc, null, 2)]) {
      const e = toEnvelope({ content: [{ type: "text", text }], structuredContent: sc }, o);
      expect(e).toMatchObject({ ok: true, data: sc });
      expect(e).not.toHaveProperty("text");
    }
  });

  it("keeps the text when it says something the structured content does not", () => {
    const e = toEnvelope({ content: [{ type: "text", text: "Found 1 row" }], structuredContent: { a: 1 } }, o);
    expect(e).toMatchObject({ data: { a: 1 }, text: "Found 1 row" });
  });
});
