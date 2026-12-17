// External MCP servers end to end: the real daemon (dist/) in a temporary home runs the fixture MCP server added with
// connector_add, and one imported with `mcp import --file ... --apply`.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { tmpDir } from "../helpers/tmp-dir.js";
import { FIXTURE_SERVER, fixtureDef } from "../helpers/mcp-fixture.js";
import { cleanup, client, freshHome, runCli } from "./helpers.js";

afterAll(async () => { await cleanup(); });

describe("external MCP servers (e2e)", () => {
  it("connector_add, then find, describe, use and a listed tool; mcp import --file --apply", async () => {
    const home = freshHome();
    const c = client("MCPX", home);
    await c.init();
    try {
      const add = await c.tool("connector_add", { id: "fx", definition: fixtureDef("fx", "list: [echo]\n") });
      expect(add.ok, JSON.stringify(add)).toBe(true);
      let listed = false;
      for (let i = 0; i < 100 && !listed; i++) {
        const r = await c.request("tools/list", {});
        listed = (r.result.tools as Array<{ name: string }>).some((t) => t.name === "fx_echo");
        if (!listed) await new Promise((res) => setTimeout(res, 200));
      }
      expect(listed).toBe(true);
      expect(await c.tool("fx_echo", { text: "hello e2e" })).toMatchObject({ ok: true, data: "hello e2e", source: "mcp:fx" });
      expect(await c.tool("use", { tool: "fx_add", args: { a: 2, b: 5 } })).toMatchObject({ ok: true, data: { sum: 7 } });
      const found = await c.tool("find", { query: "add numbers", kind: "tool" });
      expect(found.data.find((f: { id: string }) => f.id === "fx_add")).toMatchObject({ listed: false });
      const d = await c.tool("describe", { connector: "fx", tool: "fx_add" });
      expect(Object.keys(d.data.tool.input_schema.properties)).toEqual(["a", "b"]);

      const dir = tmpDir("e2e-mcp-import-");
      const file = join(dir, "servers.json");
      writeFileSync(file, JSON.stringify({ mcpServers: { "Second Fixture": { command: "node", args: [FIXTURE_SERVER], env: { SECOND_TOKEN: "e2e-import-token-value-91" } } } }));
      const preview = await runCli(home, ["mcp", "import", "--file", file]);
      expect(preview.code, preview.stderr).toBe(0);
      expect(preview.stdout).toContain("second_fixture");
      expect(preview.stdout).not.toContain("e2e-import-token-value-91");
      const apply = await runCli(home, ["mcp", "import", "--file", file, "--apply"]);
      expect(apply.code, apply.stderr + apply.stdout).toBe(0);
      expect(apply.stdout).toMatch(/second_fixture: imported, \d+ tools/);
      const list = await runCli(home, ["mcp", "list"]);
      expect(list.stdout).toMatch(/fx\s+running/);
      expect(list.stdout).toContain("second_fixture");
      const echoed = await c.tool("use", { tool: "second_fixture_env", args: { name: "SECOND_TOKEN" } });
      expect(echoed.ok, JSON.stringify(echoed)).toBe(true);
      expect(JSON.stringify(echoed)).not.toContain("e2e-import-token-value-91");
    } finally {
      await c.close();
    }
  }, 120_000);
});
