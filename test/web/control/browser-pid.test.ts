import { afterEach, describe, expect, it } from "vitest";
import type { PowerShellRunner } from "../../../src/core/powershell.js";
import { findBrowserPid } from "../../../src/web/control/browser-pid.js";
import { ExtensionBackend } from "../../../src/web/control/ext-backend.js";
import type { Connection } from "../../../src/web/extension/hub.js";
import { VERSION } from "../../../src/version.js";
import { fakeClock } from "../../helpers/clock.js";
import { closeFakeExtensions, pairExtension, serveHub } from "../../helpers/fake-extension.js";
import { testCore } from "../../helpers/test-core.js";

afterEach(() => closeFakeExtensions());

interface Proc { pid: number; ppid: number; name: string; cmd: string }
/** A runner that answers from a table: the TCP lookup by port, the process lookups by id. */
function runner(o: { ports: Record<number, number>; procs: Proc[] }, seen: string[] = []): PowerShellRunner {
  return async (script) => {
    seen.push(script);
    const port = /-LocalPort (\d+)/.exec(script);
    if (port) {
      const pid = o.ports[Number(port[1])];
      return { code: 0, stdout: pid === undefined ? "" : `${pid}\r\n`, stderr: "" };
    }
    const id = /ProcessId=(\d+)/.exec(script);
    const p = id ? o.procs.find((x) => x.pid === Number(id[1])) : undefined;
    return { code: 0, stdout: p === undefined ? "" : JSON.stringify({ ProcessId: p.pid, ParentProcessId: p.ppid, Name: p.name, CommandLine: p.cmd }), stderr: "" };
  };
}
const TABLE: Proc[] = [
  { pid: 300, ppid: 200, name: "chrome.exe", cmd: "chrome.exe --type=utility --utility-sub-type=network.mojom.NetworkService" },
  { pid: 200, ppid: 100, name: "chrome.exe", cmd: "\"C:\Program Files\Google\Chrome\Application\chrome.exe\" --profile-directory=Default" },
  { pid: 100, ppid: 4, name: "explorer.exe", cmd: "explorer.exe" },
];

describe("findBrowserPid", () => {
  it("walks from the network service to the browser process", async () => {
    const seen: string[] = [];
    const pid = await findBrowserPid(51234, { run: runner({ ports: { 51234: 300 }, procs: TABLE }, seen), platform: "win32" });
    expect(pid).toBe(200);
    expect(seen[0]).toContain("Get-NetTCPConnection -LocalPort 51234 -State Established");
  });

  it("is the process itself when its command line has no --type", async () => {
    expect(await findBrowserPid(51234, { run: runner({ ports: { 51234: 200 }, procs: TABLE }), platform: "win32" })).toBe(200);
  });

  it("returns undefined off Windows, without running anything", async () => {
    const seen: string[] = [];
    expect(await findBrowserPid(51234, { run: runner({ ports: { 51234: 300 }, procs: TABLE }, seen), platform: "linux" })).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it("returns undefined when the port has no owner, or the chain holds no browser", async () => {
    expect(await findBrowserPid(1, { run: runner({ ports: {}, procs: TABLE }), platform: "win32" })).toBeUndefined();
    expect(await findBrowserPid(2, { run: runner({ ports: { 2: 100 }, procs: TABLE }), platform: "win32" })).toBeUndefined();
    expect(await findBrowserPid(2, { run: async () => ({ code: null, stdout: "", stderr: "" }), platform: "win32" })).toBeUndefined();
  });

  it("refuses a port that is not a port", async () => {
    const seen: string[] = [];
    expect(await findBrowserPid(NaN, { run: runner({ ports: {}, procs: [] }, seen), platform: "win32" })).toBeUndefined();
    expect(await findBrowserPid(70000, { run: runner({ ports: {}, procs: [] }, seen), platform: "win32" })).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe("ExtensionBackend.browserPid", () => {
  it("is found once per connection and cached; the extension's socket port is the lookup key", async () => {
    const core = await testCore({ clock: fakeClock() });
    const end = await serveHub(core.extension);
    await pairExtension(end, { build: VERSION });
    const conn = core.extension.connected()[0]!;
    expect(typeof conn.remotePort).toBe("number");
    const asked: number[] = [];
    const find = async (port: number): Promise<number | undefined> => { asked.push(port); return 4242; };
    const backend = new ExtensionBackend(core.extension, conn, { pid: { find } });
    await new Promise((r) => setTimeout(r, 20));
    expect(backend.browserPid()).toBe(4242);
    expect(backend.browserPid()).toBe(4242);
    expect(asked).toEqual([conn.remotePort]);
    backend.close();
  });

  it("is undefined while the lookup is out, and when the connection has no port", async () => {
    const core = await testCore({ clock: fakeClock() });
    const end = await serveHub(core.extension);
    await pairExtension(end, { build: VERSION });
    const conn = core.extension.connected()[0]!;
    let release!: (v: number) => void;
    const slow = new ExtensionBackend(core.extension, conn, { pid: { find: () => new Promise<number>((r) => { release = r; }) } });
    expect(slow.browserPid()).toBeUndefined();
    release(7);
    await new Promise((r) => setTimeout(r, 10));
    expect(slow.browserPid()).toBe(7);
    slow.close();
    const noPort: Connection = { ...conn };
    delete noPort.remotePort;
    let asked = 0;
    const b = new ExtensionBackend(core.extension, noPort, { pid: { find: async () => { asked++; return 1; } } });
    expect(b.browserPid()).toBeUndefined();
    expect(asked).toBe(0);
    b.close();
  });
});

describe("ExtensionBackend.browserPidWithin: the first seconds after a connection", () => {
  it("waits for the lookup that is out, up to the limit", async () => {
    const core = await testCore({ clock: fakeClock() });
    const end = await serveHub(core.extension);
    await pairExtension(end, { build: VERSION });
    const conn = core.extension.connected()[0]!;
    let release!: (v: number) => void;
    const backend = new ExtensionBackend(core.extension, conn, { pid: { find: () => new Promise<number>((r) => { release = r; }) } });
    expect(backend.browserPid()).toBeUndefined();
    const waiting = backend.browserPidWithin(2_000);
    setTimeout(() => release(99), 10);
    expect(await waiting).toBe(99);
    expect(await backend.browserPidWithin(1)).toBe(99);
    backend.close();
    const stuck = new ExtensionBackend(core.extension, conn, { pid: { find: () => new Promise<number>(() => undefined) } });
    expect(await stuck.browserPidWithin(30)).toBeUndefined();
    stuck.close();
  });

  it("off Windows (no lookup there) it answers at once, without waiting out the limit", async () => {
    const core = await testCore({ clock: fakeClock() });
    const end = await serveHub(core.extension);
    await pairExtension(end, { build: VERSION });
    const conn = core.extension.connected()[0]!;
    const backend = new ExtensionBackend(core.extension, conn, { pid: { platform: "linux" } });
    const started = Date.now();
    expect(await backend.browserPidWithin(5_000)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    backend.close();
  });

  it("a lookup that found nothing is tried again later, not kept for the whole connection", async () => {
    const core = await testCore({ clock: fakeClock() });
    const end = await serveHub(core.extension);
    await pairExtension(end, { build: VERSION });
    const conn = core.extension.connected()[0]!;
    let asked = 0;
    const find = async (): Promise<number | undefined> => (++asked < 2 ? undefined : 5);
    const backend = new ExtensionBackend(core.extension, conn, { pid: { find, retryMs: 0 } });
    expect(await backend.browserPidWithin(500)).toBe(5);
    expect(asked).toBe(2);
    backend.close();
  });
});
