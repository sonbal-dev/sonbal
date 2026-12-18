import { describe, expect, it } from "vitest";
import { INSTRUCTIONS, instructionsFor } from "../../src/mcp/instructions.js";
import { join } from "node:path";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { testCore } from "../helpers/test-core.js";

const REAL = { builtinDir: join(__dirname, "..", "..", "connectors"), builtinModules: BUILTIN_MODULES };

const many = (n: number, keyed = false): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_v, i) => [`zzconnector${i}.yaml`, `sonbal: 1\nid: zzconnector${i}\nkind: http\ntitle: Z ${i}\ncategory: extra\nhosts:\n  default: https://z${i}.example.test\n${keyed ? "credentials:\n  api_key: { label: API key, required: true }\nauth:\n  - { in: query, name: k, value: \"{{secret.api_key}}\" }\n" : ""}`]));
const BUILTIN_CATEGORIES = ["crypto", "equity", "equity_kr", "korea", "macro"];
const lineOf = (text: string, cat: string): string => text.split("\n").find((l) => l.startsWith(`${cat}:`)) ?? "";

describe("server instructions: the connector directory", () => {
  it("names every connector by category, marks those whose keys are missing, and tells how to learn more", async () => {
    const core = await testCore(REAL);
    const text = instructionsFor(core);
    expect(text.startsWith(INSTRUCTIONS.split("\n\nResults:")[0] ?? "")).toBe(true);
    expect(text).toMatch(/Connectors here \(by category; \* = keys not registered yet/);
    expect(text).toMatch(/\nmacro: [^\n]*\bfred\*/);           // fred needs a key the test home does not have
    expect(text).toMatch(/\ncrypto: [^\n]*\bupbit\b(?!\*)/);   // public market data needs no key
    for (const { def } of core.registry.list()) if (def.kind !== "bundle") expect(text, def.id).toContain(def.id);
    expect(text.length).toBeLessThanOrEqual(4096);
    await core.close();
  });

  it("a PC answering on its own while its hub is out of reach marks no keys missing (they live on the hub) and says so", async () => {
    const core = await testCore(REAL);
    const text = instructionsFor(core, { keysOnHub: true });
    expect(text).not.toMatch(/\bfred\*/);                       // the PC's own vault is empty; the hub has the keys
    expect(text).toMatch(/\nmacro: [^\n]*\bfred\b/);
    expect(text).toContain("keys live on the hub");
    expect(text.length).toBeLessThanOrEqual(4096);
    await core.close();
  });

  it("too many to name: those needing keys are counted, not named, and usable ones stay named", async () => {
    const core = await testCore({ ...REAL, user: many(150, true) });
    const text = instructionsFor(core);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(lineOf(text, "extra")).toBe("extra: +150 needing keys");
    expect(lineOf(text, "crypto")).toContain("upbit");
    for (const cat of BUILTIN_CATEGORIES) expect(lineOf(text, cat), cat).not.toBe("");
    expect(text).toContain('All connectors: find("")');
    await core.close();
  });

  it("still too many: every category keeps its line, with as many names as fit and a count of the rest", async () => {
    const core = await testCore({ ...REAL, user: many(400) });
    const text = instructionsFor(core);
    expect(core.registry.list().length).toBeGreaterThan(400);
    expect(text.length).toBeLessThanOrEqual(4096);
    for (const cat of [...BUILTIN_CATEGORIES, "extra"]) expect(lineOf(text, cat), cat).not.toBe("");
    expect(lineOf(text, "extra")).toMatch(/\+\d+ more/);
    expect(lineOf(text, "macro")).toMatch(/^macro: \w/);
    expect(text).toContain('All connectors: find("")');
    // the rest of the instructions is never cut
    expect(text).toContain("More: help() lists topics");
    await core.close();
  });

  it("connectors switched off in the config stay named, so the agent can say they exist", async () => {
    const core = await testCore({ ...REAL, config: "connectors:\n  disabled: [fred, worldbank]\n" });
    const text = instructionsFor(core);
    expect(text).toMatch(/\nOff \(connectors\.disabled[^\n]*: fred, worldbank/);
    expect(text.length).toBeLessThanOrEqual(4096);
  });
});
