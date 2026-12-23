// The public table of connectors (docs/connectors.md) names every built-in tool: it fell behind by twenty of them.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("docs/connectors.md has every connector and names every tool", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  const doc = readFileSync(new URL("../../docs/connectors.md", import.meta.url), "utf8");
  const words = new Set(doc.match(/[a-z0-9_]+/g));
  const missing = core.registry.list().flatMap((c) => [
    ...(new RegExp(`^\\| ${c.def.id} \\|`, "m").test(doc) ? [] : [c.def.id]),
    ...Object.keys(c.module.tools ?? {}).map((t) => `${c.def.id}_${t}`).filter((n) => !words.has(n)),
  ]);
  expect(missing).toEqual([]);
});
