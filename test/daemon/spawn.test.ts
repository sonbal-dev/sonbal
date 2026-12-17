import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { spawnDaemon } from "../../src/daemon/spawn.js";
import { tmpHome } from "../helpers/tmp-home.js";

const envFor = (home: string): NodeJS.ProcessEnv => ({ ...process.env, [`${BRAND.envPrefix}_HOME`]: home });

describe("spawnDaemon", () => {
  it.runIf(process.platform === "win32")("cim: a failed Win32_Process.Create comes back with its cause and is logged", async () => {
    const p = tmpHome();
    const r = await spawnDaemon(join(p.home, "daemon.mjs"), envFor(p.home), "cim",
      async () => ({ code: 1, stdout: "", stderr: "Win32_Process.Create returned 9" }));
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("returned 9");
    const log = join(p.logs, "spawn.log");
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8")).toContain("returned 9");
  });

  it.runIf(process.platform === "win32")("cim: a real WMI start reports the new pid", async () => {
    const p = tmpHome();   // the script does not exist: node starts and exits at once, which is enough here
    const r = await spawnDaemon(join(p.home, "missing.mjs"), envFor(p.home), "cim");
    expect(r).toMatchObject({ ok: true });
    expect(r.pid).toBeGreaterThan(0);
  }, 30_000);

  it("detached: starts the process", async () => {
    const p = tmpHome();
    const r = await spawnDaemon(join(p.home, "missing.mjs"), envFor(p.home), "detached");
    expect(r).toMatchObject({ ok: true, mode: "detached" });
  });

  it.runIf(process.platform === "win32")("auto: uses cim on Windows, so the daemon outlives an app that kills its process tree", async () => {
    const p = tmpHome();
    let calls = 0;
    const r = await spawnDaemon(join(p.home, "daemon.mjs"), envFor(p.home), "auto", async () => { calls++; return { code: 0, stdout: "4321\n", stderr: "" }; });
    expect(r).toMatchObject({ ok: true, mode: "cim", pid: 4321 });
    expect(calls).toBe(1);
  });

  it.runIf(process.platform === "win32")("auto: falls back to a detached start when cim fails, and logs the cim failure", async () => {
    const p = tmpHome();
    const r = await spawnDaemon(join(p.home, "missing.mjs"), envFor(p.home), "auto",
      async () => ({ code: 1, stdout: "", stderr: "WMI is not available" }));
    expect(r).toMatchObject({ ok: true, mode: "detached" });
    expect(readFileSync(join(p.logs, "spawn.log"), "utf8")).toContain("WMI is not available");
  });

  it.runIf(process.platform !== "win32")("auto: is a detached start outside Windows", async () => {
    const p = tmpHome();
    const r = await spawnDaemon(join(p.home, "missing.mjs"), envFor(p.home), "auto", async () => { throw new Error("no PowerShell here"); });
    expect(r).toMatchObject({ ok: true, mode: "detached" });
  });
});
