// The public table of connectors (docs/connectors.md) names every built-in tool: it fell behind by twenty of them.
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { SERVICE_WORDS } from "../../src/admin/service-words.js";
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

it("the guides name no connector tool that is not there", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  const ids = new Set(core.registry.list().filter((c) => c.def.kind !== "mcp").map((c) => c.def.id));   // an MCP server names its own tools
  const tools = new Set(core.registry.list().flatMap((c) => Object.keys(c.module.tools ?? {}).map((t) => `${c.def.id}_${t}`)));
  expect(tools.size).toBeGreaterThan(100);
  const root = new URL("../../", import.meta.url);
  const files = ["", "docs/", "docs/ko/"].flatMap((d) => readdirSync(new URL(d || ".", root)).filter((f) => f.endsWith(".md") && !/^(?:CHANGELOG|HANDOFF|CLAUDE)/.test(f)).map((f) => d + f));
  const gone = files.flatMap((f) => [...readFileSync(new URL(f, root), "utf8").matchAll(/\b([a-z]+)_[a-z_]+\b(?=[(`])/g)].filter((m) => ids.has(m[1]!) && !tools.has(m[0])).map((m) => `${f}: ${m[0]}`));
  expect([...new Set(gone)].join("\n")).toBe("");
});

it("the READMEs count the services there are, all of them and those that work without a key", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  const all = core.registry.list().filter((c) => c.def.kind !== "bundle").map((c) => c.def.id), free = all.filter((id) => core.registry.usable(id));
  for (const [file, unit] of [["README.md", "곳"], ["README.en.md", ""]] as const) {
    const cells = [...readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").matchAll(/<td align="center" width="130"><b>(\d+)([^<]*)<\/b>/g)].map((m) => [Number(m[1]), m[2]]);
    expect(cells.slice(0, 2), `${file}: without a key are ${free.join(", ")}`).toEqual([[all.length, unit], [free.length, unit]]);
  }
});

it("the key page says of every service, and of no other, what it is for", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  expect(Object.keys(SERVICE_WORDS).sort()).toEqual(core.registry.list().map((c) => c.def.id).sort());
  for (const [id, w] of Object.entries(SERVICE_WORDS)) { expect(w.ko.length, id).toBeLessThanOrEqual(40); expect(w.en.length, id).toBeLessThanOrEqual(75); }
});
