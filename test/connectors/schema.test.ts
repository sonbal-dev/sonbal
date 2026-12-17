import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { parseConnector, ID_PATTERN, RESERVED_INPUT_NAMES } from "../../src/connectors/schema.js";
import { FRED_EXAMPLE } from "../helpers/fixtures.js";

const base = "sonbal: 1\nid: x\nkind: http\ntitle: X\nhosts:\n  default: https://x.example\n";

describe("connector schema", () => {
  it("parses the fred example from the design doc", () => {
    const r = parseConnector(FRED_EXAMPLE, "fred"); expect(r.errors).toEqual([]); expect(r.def!.tools![0]!.name).toBe("series");
  });
  it("reports the line of a bad field", () => {
    expect(parseConnector("sonbal: 1\nid: x\nkind: http\ntitle: X\nhosts:\n  default: ftp://x\n", "x").errors[0]).toMatchObject({ line: 6 });
  });
  it("rejects unknown keys, undeclared secret fields and id/file mismatch", () => {
    const unknown = parseConnector(base + "hostz: {}\n", "x").errors[0]!;
    expect(unknown.message).toMatch(/hostz/); expect(unknown.line).toBe(7);
    expect(parseConnector(base + "auth:\n  - { in: query, name: k, value: \"{{secret.nope}}\" }\n", "x").errors[0]!.message).toMatch(/nope/);
    expect(parseConnector(base, "y").errors[0]!.message).toMatch(/file name/);
  });
  it("explains sign/token are not implemented yet, and accepts paginate", () => {
    expect(parseConnector(base + "sign: { algorithm: hmac-sha256 }\n", "x").errors[0]!.message).toMatch(/not implemented in this version/);
    expect(parseConnector(base + "token: { path: /t }\n", "x").errors[0]!.message).toMatch(/not implemented in this version/);
    expect(parseConnector(base + "paginate: { type: page, param: p, items: data }\n", "x").errors).toEqual([]);
  });
  it("a bundle cannot declare paginate", () => {
    const bundle = "sonbal: 1\nid: x\nkind: bundle\nmembers: [a]\npaginate: { type: page, param: p, items: data }\n";
    expect(parseConnector(bundle, "x").errors.map((e) => e.message).join(" ")).toMatch(/paginate does not apply to kind: bundle/);
  });
  it("checks host references, host paths, tool names and other-connector secrets", () => {
    expect(parseConnector(base + "routes:\n  - { prefix: /a, host: nope }\n", "x").errors[0]!.message).toMatch(/nope/);
    expect(parseConnector(base.replace("https://x.example", "https://x.example/v1"), "x").errors[0]!.message).toMatch(/path/);
    expect(parseConnector(base + "tools:\n  - { name: Bad-Name, description: d, request: { path: / } }\n", "x").errors.length).toBeGreaterThan(0);
    const ok = parseConnector(base + "auth:\n  - { in: header, name: a, value: \"{{secret.other.token}}\" }\n", "x");
    expect(ok.errors).toEqual([]);
  });
  it("exports the id pattern and reports empty or broken files", () => {
    expect(ID_PATTERN.test("my_ex1")).toBe(true); expect(ID_PATTERN.test("My-Ex")).toBe(false);
    expect(parseConnector("", "x").errors.length).toBe(1);
    expect(parseConnector("a: [", "x").errors[0]).toHaveProperty("line");
  });
  it("defaults the title to the id and explains a bad input type", () => {
    const r = parseConnector("sonbal: 1\nid: x\nkind: http\nhosts:\n  default: https://x.example" + "\n", "x");
    expect(r.errors).toEqual([]); expect(r.def!.title).toBe("x");
    const bad = parseConnector(base + "tools:\n  - { name: t, description: d, input: { a: { type: str } }, request: { path: / } }" + "\n", "x");
    expect(bad.errors[0]!.message).toMatch(/must be one of string, number/);
    const ref = base + 'auth:\n  - { in: query, name: k, value: "{{secret.constructor}}" }\n';
    expect(parseConnector(ref, "x").errors[0]!.message).toMatch(/constructor/);
  });
  it("rejects reserved tool input names with their line and accepts array items", () => {
    for (const name of RESERVED_INPUT_NAMES) {
      const r = parseConnector(base + `tools:\n  - name: t\n    description: d\n    input:\n      ${name}: { type: string }\n    request: { path: / }\n`, "x");
      expect(r.errors[0]!.message).toContain(`input name "${name}" is reserved`); expect(r.errors[0]!.line).toBe(11);
    }
    const ok = parseConnector(base + "tools:\n  - { name: t, description: d, input: { ids: { type: array, items: { type: string } } }, request: { path: / } }\n", "x");
    expect(ok.errors).toEqual([]); expect(ok.def!.tools![0]!.input!.ids!.items).toEqual({ type: "string" });
  });
  it("reserves save, all and max_pages for the view and fetch-everything options", () => {
    for (const n of ["save", "all", "max_pages"]) expect(RESERVED_INPUT_NAMES).toContain(n);
  });
  it("built-in code tools use no reserved input names", () => {
    for (const [id, m] of Object.entries(BUILTIN_MODULES)) {
      for (const [tool, t] of Object.entries(m.tools ?? {})) {
        expect(Object.keys(t.input ?? {}).filter((k) => RESERVED_INPUT_NAMES.includes(k)), `${id}.${tool}`).toEqual([]);
      }
    }
  });
  it("profile names are letters, digits, _ and - only (they become part of vault ids and file names)", () => {
    const r = parseConnector(base + "profiles:\n  \"x/../../../vault/vault\": { host: default }\n", "x");
    expect(r.def).toBeUndefined(); expect(r.errors[0]).toMatchObject({ line: 8 }); expect(r.errors[0]!.message).toMatch(/profile name/);
    expect(parseConnector(base + "profiles:\n  a.b: {}\n", "x").errors[0]!.message).toMatch(/profile name/);
    expect(parseConnector(base + "profiles:\n  paper_2-x: { host: default }\n", "x").errors).toEqual([]);
  });
});

describe("reserved connector ids", () => {
  it("refuses site (the namespace of site sign-ins) and all", () => {
    for (const id of ["site", "all"]) {
      const r = parseConnector(base.replace("id: x", `id: ${id}`), id);
      expect(r.errors.some((e) => e.message.includes(`id "${id}" is reserved`)), id).toBe(true);
    }
  });
});
