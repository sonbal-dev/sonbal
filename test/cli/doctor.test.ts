import { describe, expect, it } from "vitest";
import { doctorChecks, type DaemonStatus } from "../../src/cli/doctor.js";
import { tmpHome } from "../helpers/tmp-home.js";

const status = (config_errors: DaemonStatus["config_errors"]): DaemonStatus => ({
  daemon: { pid: 1, version: "0.0.0", node: "22.0.0", uptime_s: 1, sessions: [] },
  vault: { state: "unlocked" },
  connectors: { usable: 1, total: 1 },
  config_errors,
  connector_errors: [],
});

const configCheck = async (errors: DaemonStatus["config_errors"]) => {
  const checks = await doctorChecks({ paths: tmpHome(), daemon: { status: status(errors) }, platform: "linux", fetchImpl: (async () => new Response("ok")) as typeof fetch });
  return checks.find((c) => c.name === "config")!;
};

describe("doctor config check", () => {
  it("passes with the warning text when every problem is a warning", async () => {
    const c = await configCheck([{ line: 3, message: "unknown key retention", severity: "warning" }]);
    expect(c.ok).toBe(true);
    expect(c.detail).toBe("line 3: warning: unknown key retention");
  });

  it("fails on a real error, with the fix text", async () => {
    const c = await configCheck([{ line: 3, message: "unknown key retention", severity: "warning" }, { message: "bad value" }]);
    expect(c.ok).toBe(false);
    expect(c.fix).toMatch(/last valid settings/);
  });

  it("is ok with no problems", async () => {
    expect(await configCheck([])).toMatchObject({ ok: true, detail: "no problems" });
  });
});
