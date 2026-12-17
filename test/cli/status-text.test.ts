import { describe, expect, it } from "vitest";
import { statusText } from "../../src/cli/commands.js";
import type { DaemonStatus } from "../../src/cli/doctor.js";

const base = (locks?: Record<string, string>): DaemonStatus => ({
  daemon: { pid: 1, version: "0.0.0", node: "v22", uptime_s: 5, sessions: [] },
  vault: { state: "unlocked" }, connectors: { usable: 1, total: 1 }, config_errors: [], connector_errors: [],
  ...(locks ? { locks } : {}),
});

describe("status text", () => {
  it("lists the active locks on one line, and says nothing when there are none", () => {
    expect(statusText(base({ "policy.writes": "deny", "files.save": "listed" }))).toContain("locked settings: policy.writes, files.save");
    expect(statusText(base({}))).not.toContain("locked settings");
    expect(statusText(base())).not.toContain("locked settings");
  });
});
