// A remote MCP server that refuses with an empty body (a firewall's 403, a 429): the start error says the HTTP status.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const open: Array<{ core: Core; server: Server }> = [];
afterEach(async () => { for (const o of open.splice(0)) { await o.core.close(); o.server.close(); } });

describe("http MCP server start errors", () => {
  it("names the HTTP status of a refusal with an empty body", async () => {
    const server = createServer((_req, res) => { res.writeHead(403); res.end(); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const core = await testCore({ secrets: {} });
    open.push({ core, server });
    expect(core.registry.add("walled", `sonbal: 1\nid: walled\nkind: mcp\ntitle: Walled\ntransport: http\nurl: ${base}/mcp\noauth: false\n`)).toMatchObject({ ok: true });
    await expect(core.mcp.call("walled", "anything", {}, { timeoutMs: 10_000, session: TEST_SESSION }))
      .rejects.toMatchObject({ cause: "unreachable", message: expect.stringMatching(/walled did not start: HTTP 403: /) });
  }, 20_000);
});
