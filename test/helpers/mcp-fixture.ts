import { join } from "node:path";

/** The repo's fixture MCP server (test/fixtures/mcp-server.mjs), as a kind: mcp definition; `extra` is more YAML. */
export const FIXTURE_SERVER = join(import.meta.dirname, "..", "fixtures", "mcp-server.mjs").replace(/\\/g, "/");
export const fixtureDef = (id: string, extra = ""): string =>
  `sonbal: 1\nid: ${id}\nkind: mcp\ntitle: Fixture ${id}\ntransport: stdio\ncommand: node\nargs: ["${FIXTURE_SERVER}"]\n${extra}`;
