import { describe, expect, it } from "vitest";
import { render, tabled } from "../../src/core/envelope.js";
import { Redactor } from "../../src/core/redact.js";

const rows = (n: number, tag: string) => Array.from({ length: n }, (_, i) => ({ complex_number: i, complex_name: `${tag}${i}`, legal_address: "a" }));
const env = (data: unknown) => ({ ok: true, endpoint: "GET https://x.example/a", data }) as never;
const shown = (data: unknown, view = {}) => JSON.parse(render(env(data), view, new Redactor()));

describe("an answer with several lists", () => {
  it("shows each as a table, and says where", () => {
    const r = shown({ apartments: rows(6, "A"), villas: { data: rows(4, "V"), count: 4 }, few: rows(1, "F") });
    expect(r.data.apartments.columns).toEqual(["complex_number", "complex_name", "legal_address"]);
    expect(r.data.villas).toEqual({ data: { columns: ["complex_number", "complex_name", "legal_address"], rows: rows(4, "V").map((x) => Object.values(x)) }, count: 4 });
    expect(r.data.few).toEqual(rows(1, "F"));
    expect(r.page.other_tables).toContain("data['villas']['data']");
  });

  it("leaves them as they are when JSON is asked for, and does the same inside a batch", () => {
    expect(shown({ a: rows(6, "A"), b: rows(4, "V") }, { fmt: "json" }).data.b).toEqual(rows(4, "V"));
    const t = tabled(env({ a: rows(6, "A"), b: rows(4, "V") })) as unknown as { data: Record<string, { rows: unknown[] }>; format: string };
    expect([t.data.a!.rows.length, t.data.b!.rows.length]).toEqual([6, 4]);
    expect(t.format).toBe("table (data['a'], data['b'] are each {columns, rows})");
  });
});
