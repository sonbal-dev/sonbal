import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { homeDir, paths } from "../../src/core/paths.js";
import { tmpHome } from "../helpers/tmp-home.js";

describe("paths", () => {
  it("uses SONBAL_HOME when set", () => {
    expect(homeDir({ SONBAL_HOME: "/x/y" })).toBe("/x/y");
  });
  it("defaults to ~/.sonbal", () => {
    expect(homeDir({})).toBe(join(homedir(), BRAND.homeDir));
  });
  it("lays out the documented folders", () => {
    const p = paths("/h");
    expect(p.config).toBe(join("/h", "config.yaml"));
    expect(p.daemonJson).toBe(join("/h", "state", "daemon.json"));
    expect(p.auditBlobs).toBe(join("/h", "audit", "blobs"));
    expect(p.limits).toBe(join("/h", "state", "limits"));
    expect(p.notices).toBe(join("/h", "state", "notices.jsonl"));
  });
  it("ensureDirs creates every folder", () => {
    const p = tmpHome();
    for (const d of [p.connectors, p.vault, p.audit, p.auditBlobs, p.state, p.limits, p.workspace, p.logs, p.runtime]) expect(existsSync(d)).toBe(true);
  });
});
