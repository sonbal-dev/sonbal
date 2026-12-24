import { describe, expect, it } from "vitest";
import { INSTRUCTIONS, connectorIds, instructionsFor } from "../../src/mcp/instructions.js";
import { categoryInfo } from "../../src/connectors/categories.js";
import { join } from "node:path";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { testCore } from "../helpers/test-core.js";

const REAL = { builtinDir: join(__dirname, "..", "..", "connectors"), builtinModules: BUILTIN_MODULES };

const many = (n: number, keyed = false): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_v, i) => [`zzconnector${i}.yaml`, `sonbal: 1\nid: zzconnector${i}\nkind: http\ntitle: Z ${i}\ncategory: extra\nhosts:\n  default: https://z${i}.example.test\n${keyed ? "credentials:\n  api_key: { label: API key, required: true }\nauth:\n  - { in: query, name: k, value: \"{{secret.api_key}}\" }\n" : ""}`]));
const BUILTIN_CATEGORIES = ["ai", "crypto", "equity", "equity_kr", "korea-portal", "korea-public", "korea-realestate", "korea-stats", "macro", "phone", "travel", "travel-info"];
const inUse = (core: Awaited<ReturnType<typeof testCore>>) => (cat: string): boolean => core.registry.list().some((c) => c.def.kind !== "bundle" && c.def.category === cat && core.registry.usable(c.def.id));
const lineOf = (text: string, cat: string): string => text.split("\n").find((l) => l.startsWith(`${cat} (`)) ?? "";
const cats = (n: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_v, i) => [`zzcat${i}.yaml`, `sonbal: 1\nid: zzcat${i}\nkind: http\ntitle: A rather long connector title number ${i}\ncategory: own-category-${i}\nhosts:\n  default: https://c${i}.example.test\n`]));

describe("server instructions: the connector directory", () => {
  it("names every category with its count and what it covers, not the connectors, and the rule to call find(\"\")", async () => {
    const core = await testCore(REAL);
    const text = instructionsFor(core);
    expect(text.startsWith(INSTRUCTIONS.split("\n\nResults:")[0] ?? "")).toBe(true);
    expect(text).toContain('Call find("") once');
    expect(text).toContain("again when that list is out of context");
    expect(text).toContain("find's description names every connector");
    for (const cat of BUILTIN_CATEGORIES.filter(inUse(core))) expect(lineOf(text, cat), cat).toMatch(new RegExp(`^${cat} \\(\\d+\\): \\w`));
    expect(lineOf(text, "travel-info")).toContain("weather");
    // What has no key is not in use: it is neither counted nor named, only said to exist (fred, kis; the test home has no keys).
    expect(text).not.toMatch(/need keys/);
    expect(text).toMatch(/\n\d+ more need a key or a sign-in the user has not added: find\("<words>"\) names one when it fits best/);
    // A kind of service with nothing in use is still told, or the agent would never think of searching for it.
    const only = text.split("\n").find((l) => l.includes("Only with a key:")) ?? "";
    for (const [cat, said] of [["equity_kr", "DART filings"], ["korea-portal", "transit routes"], ["korea-public", "subway arrivals"], ["korea-stats", "official statistics"], ["ai", "other AI models"]] as const) {
      expect(inUse(core)(cat), cat).toBe(false);
      expect(only, cat).toContain(said);
    }
    expect(text).toContain("Never ask for a key in the chat");
    expect(connectorIds(core, 4000)).not.toMatch(/\b(?:fred|kis)\b|\*/);
    expect(connectorIds(core, 4000)).toMatch(/\bupbit\b/);
    const directory = text.slice(text.indexOf("Connectors by category"), text.indexOf("\n\nResults:"));
    for (const id of ["fred", "upbit", "kbland", "trivago"]) expect(directory, id).not.toMatch(new RegExp(`\\b${id}\\b`));
    expect(text.length).toBeLessThanOrEqual(4096);
    await core.close();
  });

  it("a PC answering on its own while its hub is out of reach counts no keys missing (they live on the hub) and says so", async () => {
    const core = await testCore(REAL);
    const text = instructionsFor(core, { keysOnHub: true });
    expect(text).not.toMatch(/need keys/);
    expect(text).toContain("keys live on the hub");
    expect(text.length).toBeLessThanOrEqual(4096);
    await core.close();
  });

  it("a user's own category is described by its connectors' titles, and loses that description first when out of room", async () => {
    expect(categoryInfo("extra", ["Z 1", "Z 0"])).toBe("Z 0; Z 1");
    expect(categoryInfo("extra", Array.from({ length: 40 }, (_v, i) => `Title ${i}`))).toMatch(/\.\.\.$/);
    const core = await testCore({ ...REAL, user: many(3, true) });
    const text = instructionsFor(core);
    expect(lineOf(text, "extra")).toBe("");
    for (const cat of BUILTIN_CATEGORIES.filter(inUse(core))) expect(lineOf(text, cat), cat).toMatch(/\): \w/);
    expect(text.length).toBeLessThanOrEqual(4096);
    await core.close();
  });

  it("many connectors do not grow the instructions: one line per category whatever the count", async () => {
    const core = await testCore({ ...REAL, user: many(400) });
    const text = instructionsFor(core);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(lineOf(text, "extra")).toMatch(/^extra \(400\)/);
    for (const cat of BUILTIN_CATEGORIES.filter(inUse(core))) expect(lineOf(text, cat), cat).toMatch(/\): \w/);
    expect(text).toContain("All topics: help()");
    await core.close();
  });

  it("too many categories for their descriptions: they go one by one, categories and counts stay; past that only find(\"\")", async () => {
    const some = await testCore({ ...REAL, user: cats(40) });
    const a = instructionsFor(some);
    expect(a.length).toBeLessThanOrEqual(4096);
    for (const cat of BUILTIN_CATEGORIES.filter(inUse(some))) expect(lineOf(a, cat), cat).toMatch(/^\S+ \(\d+/);
    for (let i = 0; i < 40; i++) expect(lineOf(a, `own-category-${i}`)).toBe(`own-category-${i} (1)`);   // a user's own go first
    await some.close();
    const lots = await testCore({ ...REAL, user: cats(400) });
    const b = instructionsFor(lots);
    expect(b.length).toBeLessThanOrEqual(4096);
    expect(b).toContain('All connectors: find("")');
    expect(b).toContain("All topics: help()");
    await lots.close();
  });

  it("connectors switched off in the config stay named, so the agent can say they exist", async () => {
    const core = await testCore({ ...REAL, config: "connectors:\n  disabled: [fred, worldbank]\n" });
    const text = instructionsFor(core);
    expect(text).toMatch(/\nOff \(connectors\.disabled[^\n]*: fred, worldbank/);
    expect(text.length).toBeLessThanOrEqual(4096);
  });
});
