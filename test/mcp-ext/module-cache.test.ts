import { expect, it } from "vitest";
import type { ConnectorDef } from "../../src/connectors/schema.js";
import type { Core } from "../../src/core/index.js";
import { mcpModule } from "../../src/mcp-ext/module.js";

// The registry and the toolset read `tools` once per tool, so building it on each read cost tools x tools (2026-12-22).
it("an MCP server's tools are built once per catalog entry", () => {
  const entry = (name: string) => ({ id: "srv", fingerprint: "f", fetched_at: 0, tools: [{ name, description: name, inputSchema: {} }] });
  let now: ReturnType<typeof entry> | undefined;
  const m = mcpModule({ id: "srv", kind: "mcp" } as ConnectorDef, () => ({ mcpCatalog: { get: () => now } }) as unknown as Core);
  expect(m.tools).toEqual({});
  now = entry("a");
  const first = m.tools;
  expect(Object.keys(first!)).toEqual(["a"]);
  expect(m.tools).toBe(first);
  now = entry("b");   // a new fetch
  expect(Object.keys(m.tools!)).toEqual(["b"]);
  now = undefined;    // removed
  expect(m.tools).toEqual({});
});
