import { describe, expect, it } from "vitest";
import { namedTools, toEnvelope } from "../../src/mcp-ext/result.js";

const o = { connector: "fx", tool: "t", restarted: false };

describe("toEnvelope", () => {
  it("does not call a bare error a success", () => {
    const of = (structuredContent: Record<string, unknown>) => toEnvelope({ content: [], structuredContent }, o);
    expect(of({ error: "No accommodations found" })).toMatchObject({ ok: false, cause: "upstream_error", error: expect.stringContaining("No accommodations found") });
    expect(of({ status: "error", message: "unknown place", suggestions: [1] })).toMatchObject({ ok: false, error: expect.stringContaining("unknown place"), data: { suggestions: [1] } });
    expect(of({ status: "no_data", message: "none today" })).toMatchObject({ ok: true });
    expect(of({ error: null })).toMatchObject({ ok: true });
  });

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

  it("a tool of the server that the answer names is given by the name to call here", () => {
    const names = new Map([["search_flights", "letsfg_search_flights"], ["get_flight_results", "letsfg_get_flight_results"], ["book_flight", "letsfg_book_flight"], ["android_tap", "android_tap"]]);
    const say = (text: string) => namedTools(toEnvelope({ content: [{ type: "text", text }] }, o), names, "search_flights");
    expect(say("Call get_flight_results with search_id=1. Not search_flights again; android_tap too.")).toMatchObject({
      tools_named: { get_flight_results: "letsfg_get_flight_results", how: expect.stringContaining('use("letsfg_get_flight_results"') },
    });
    expect(Object.keys(say("Call get_flight_results.").tools_named as object)).toEqual(["get_flight_results", "how"]);
    expect(say("12 flights, 3 of them direct; rebook_flights is no tool")).not.toHaveProperty("tools_named");
  });
});
