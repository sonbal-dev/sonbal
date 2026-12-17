// Autostart at logon (plan ruling 8). Only fakes run here: the PowerShell runner and systemctl are injected, and the
// macOS and Linux files go to a temporary home. The real Task Scheduler, LaunchAgents and systemd are never touched.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AUTOSTART_ENV, autostartRunner, fakeAutostart, fakeAutostartFile, linuxAutostart, macAutostart, windowsArg, windowsAutostart, WINDOWS_TASK,
} from "../../src/attach/autostart.js";
import type { runPowerShell } from "../../src/core/powershell.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const CMD = ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\some one\\sonbal\\daemon.mjs", "--attached", "--home", "C:\\Users\\someone\\.sonbal"];
const fromB64 = (v: string | undefined): string => Buffer.from(v ?? "", "base64").toString("utf8");

describe("fake runner (test-only)", () => {
  it("records the command under the home's state folder and removes it on unregister", async () => {
    const p = tmpHome();
    const r = fakeAutostart(p);
    await r.register(["node", "daemon.mjs", "--attached"]);
    expect(JSON.parse(readFileSync(fakeAutostartFile(p), "utf8"))).toEqual({ cmd: ["node", "daemon.mjs", "--attached"] });
    await r.unregister();
    expect(existsSync(fakeAutostartFile(p))).toBe(false);
    await r.unregister();   // nothing to remove is fine
  });

  it(`is chosen by ${AUTOSTART_ENV}=fake on every platform`, async () => {
    const p = tmpHome();
    for (const platform of ["win32", "darwin", "linux"] as const) {
      await autostartRunner(p, { [AUTOSTART_ENV]: "fake" }, platform).register([platform]);
      expect(JSON.parse(readFileSync(fakeAutostartFile(p), "utf8"))).toEqual({ cmd: [platform] });
    }
  });
});

describe("Windows", () => {
  it("registers a logon task through Register-ScheduledTask with the command passed as base64", async () => {
    const calls: Array<{ script: string; env: Record<string, string> }> = [];
    const run = (async (script: string, o: { env?: Record<string, string> } = {}) => {
      calls.push({ script, env: o.env ?? {} });
      return { code: 0, stdout: "", stderr: "" };
    }) as typeof runPowerShell;
    const r = windowsAutostart(run);
    await r.register(CMD);
    const [c] = calls;
    expect(c!.script).toContain("Register-ScheduledTask");
    expect(c!.script).toContain("New-ScheduledTaskTrigger -AtLogOn -User $user");
    // Run through a hidden console host (controller ruling R21): no window to close by mistake, and no S4U logon (DPAPI).
    expect(fromB64(c!.env.SB_EXE)).toBe("conhost.exe");
    expect(fromB64(c!.env.SB_ARGS)).toBe('--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\some one\\sonbal\\daemon.mjs" --attached --home C:\\Users\\someone\\.sonbal');
    expect(c!.script).not.toMatch(/S4U/i);
    expect(fromB64(c!.env.SB_TASK)).toBe(WINDOWS_TASK);
    await r.unregister();
    expect(calls[1]!.script).toContain("Unregister-ScheduledTask");
  });

  it("reports a PowerShell failure with its message", async () => {
    const run = (async () => ({ code: 1, stdout: "", stderr: "Access is denied." })) as typeof runPowerShell;
    await expect(windowsAutostart(run).register(CMD)).rejects.toThrow(/Register-ScheduledTask failed: Access is denied/);
  });

  it("refuses a path with % (Task Scheduler would expand it) before running anything", async () => {
    let ran = false;
    const run = (async () => { ran = true; return { code: 0, stdout: "", stderr: "" }; }) as typeof runPowerShell;
    await expect(windowsAutostart(run).register(["C:\\node.exe", "C:\\100%done\\daemon.mjs"])).rejects.toThrow(/holds "%"/);
    expect(ran).toBe(false);
  });

  it("quotes arguments the way Windows reads them back", () => {
    expect(windowsArg("plain")).toBe("plain");
    expect(windowsArg("C:\\Program Files\\x")).toBe('"C:\\Program Files\\x"');
    expect(windowsArg("ends with\\")).toBe('"ends with\\\\"');
    expect(windowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(windowsArg("")).toBe('""');
  });
});

describe("macOS", () => {
  it("writes a LaunchAgent that runs the command at load, and removes it", async () => {
    const home = tmpDir("sonbal-mac-");
    const r = macAutostart(home);
    await r.register(["/usr/local/bin/node", "/opt/a&b/daemon.mjs", "--attached"]);
    const file = join(home, "Library", "LaunchAgents", "Sonbal.plist");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("<string>/usr/local/bin/node</string>");
    expect(text).toContain("<string>/opt/a&amp;b/daemon.mjs</string>");
    expect(text).toContain("<key>RunAtLoad</key>\n  <true/>");
    await r.unregister();
    expect(existsSync(file)).toBe(false);
  });
});

describe("Linux", () => {
  it("writes a systemd user unit and enables it", async () => {
    const home = tmpDir("sonbal-linux-");
    const ran: string[][] = [];
    const r = linuxAutostart(home, async (file, args) => { ran.push([file, ...args]); return { code: 0, stderr: "" }; });
    await r.register(["/usr/bin/node", "/opt/sonbal/daemon.mjs", "--attached", "--home", "/home/someone/.sonbal 100%$HOME"]);
    const file = join(home, ".config", "systemd", "user", "sonbal.service");
    const text = readFileSync(file, "utf8");
    expect(text).toContain('ExecStart="/usr/bin/node" "/opt/sonbal/daemon.mjs" "--attached" "--home" "/home/someone/.sonbal 100%%$$HOME"');
    expect(text).toContain("WantedBy=default.target");
    expect(ran).toEqual([["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "sonbal.service"]]);
    await r.unregister();
    expect(existsSync(file)).toBe(false);
  });

  it("refuses an argument with a control character before writing the unit", async () => {
    const home = tmpDir("sonbal-linux-");
    const r = linuxAutostart(home, async () => ({ code: 0, stderr: "" }));
    await expect(r.register(["/usr/bin/node", "/opt/x\nExecStartPre=/bin/false"])).rejects.toThrow(/control character/);
    expect(existsSync(join(home, ".config", "systemd", "user", "sonbal.service"))).toBe(false);
  });

  it("says the unit was written when systemctl fails", async () => {
    const home = tmpDir("sonbal-linux-");
    const r = linuxAutostart(home, async () => ({ code: 1, stderr: "Failed to connect to bus" }));
    await expect(r.register(["/usr/bin/node"])).rejects.toThrow(/was written, but enabling it failed .*Failed to connect to bus/);
  });
});
