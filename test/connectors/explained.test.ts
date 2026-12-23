import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { explained } from "../../src/connectors/explain.js";
import { REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

describe("every input is explained: the AI knows only what it is told", () => {
  it("no tool of a built-in connector has an input without a word", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
    const bare: string[] = [];
    for (const c of core.registry.list()) {
      for (const [name, t] of Object.entries(c.module.tools ?? {})) {
        for (const [k, f] of Object.entries(t.input ?? {})) if (!f.description) bare.push(`${c.def.id}_${name}.${k}`);
      }
    }
    expect(bare).toEqual([]);
    await core.close();
  });

  it("an id explained in one tool is explained in the others; common words are the same everywhere; own words stay", () => {
    const t = explained({
      a: { input: { complex: { type: "integer", description: "number from x_search" }, page: { type: "integer", description: "0-based page" } } },
      b: { input: { complex: { type: "integer" }, page: { type: "integer" }, odd: { type: "string" } } },
    });
    expect(t.b?.input?.complex?.description).toBe("number from x_search");
    expect(t.b?.input?.page?.description).toMatch(/^Page number, starting at 1/);
    expect(t.a?.input?.page?.description).toBe("0-based page");
    expect(t.b?.input?.odd?.description).toBeUndefined();
  });
});
