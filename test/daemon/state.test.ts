import { existsSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { startHttp } from "../../src/daemon/http.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { readState, removeState, writeState, type DaemonState } from "../../src/daemon/state.js";
import { tmpHome } from "../helpers/tmp-home.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });
const closeLater = (s: { close(cb: () => void): unknown }): void => { closers.push(() => new Promise<void>((r) => s.close(() => r()))); };

const STATE: DaemonState = { pid: 1234, version: "0.1.0", protocol: 1, pipe: "p", httpPort: 7662, token: "fake-token", started: 5 };

describe("daemon state file", () => {
  it("round-trips and rejects broken files", () => {
    const p = tmpHome();
    expect(readState(p)).toBeUndefined();
    writeState(p, STATE);
    expect(readState(p)).toEqual(STATE);
    writeFileSync(p.daemonJson, "{ not json");
    expect(readState(p)).toBeUndefined();
    writeFileSync(p.daemonJson, JSON.stringify({ ...STATE, pid: "x" }));
    expect(readState(p)).toBeUndefined();
  });

  it("removeState removes only the given daemon's file", () => {
    const p = tmpHome();
    writeState(p, STATE);
    removeState(p, { ...STATE, pid: 99 });
    expect(existsSync(p.daemonJson)).toBe(true);
    removeState(p, STATE);
    expect(existsSync(p.daemonJson)).toBe(false);
    removeState(p, STATE);   // already gone: no throw
  });
});

describe("pipeAddress", () => {
  it("is a fresh random named pipe on Windows and the socket file elsewhere", () => {
    const p = tmpHome();
    const a = pipeAddress(p, "win32");
    expect(a).toMatch(new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\${BRAND.pipePrefix}-[0-9a-f]{16}$`));
    expect(pipeAddress(p, "win32")).not.toBe(a);
    expect(pipeAddress(p, "linux")).toBe(p.socket);
  });
});

describe("startHttp", () => {
  it("listens on 127.0.0.1 and falls back to a free port when the port is taken", async () => {
    const taken: Server = createServer();
    await new Promise<void>((r) => taken.listen(0, "127.0.0.1", () => r()));
    closeLater(taken);
    const port = (taken.address() as { port: number }).port;
    const h = await startHttp({ host: "127.0.0.1", port, fallbackToFreePort: true }, (_req, res) => { res.end("hi"); });
    closeLater(h.server);
    expect(h.port).not.toBe(port);
    expect(h.port).toBeGreaterThan(0);
    expect((h.server.address() as { address: string }).address).toBe("127.0.0.1");
    expect(await (await fetch(`http://127.0.0.1:${h.port}/`)).text()).toBe("hi");
  });
});
