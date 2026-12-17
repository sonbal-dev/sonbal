import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { startHttp } from "../../src/daemon/http.js";

const open: Server[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
});

describe("startHttp in server mode", () => {
  it("server mode does not fall back to a free port: a busy port fails the start", async () => {
    const taken: Server = createServer();
    await new Promise<void>((r) => taken.listen(0, "127.0.0.1", () => r()));
    open.push(taken);
    const port = (taken.address() as { port: number }).port;
    await expect(startHttp({ host: "127.0.0.1", port, fallbackToFreePort: false }, (_q, res) => res.end("x"))).rejects.toThrow(/EADDRINUSE/);
  });

  it("listens on the configured host and port", async () => {
    const h = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, (_q, res) => res.end("hi"));
    open.push(h.server);
    expect(await (await fetch(`http://127.0.0.1:${h.port}/`)).text()).toBe("hi");
  });
});
