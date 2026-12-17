import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type Config } from "../../src/core/config.js";
import { checkPolicy } from "../../src/core/policy.js";
import type { Effect } from "../../src/core/types.js";

const cfg = (policy: Partial<Config["policy"]>): Config => ({ ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, ...policy } });
const w = (effect: Effect) => ({ connector: "echo", method: "GET", path: "/x", effect });

describe("checkPolicy", () => {
  it("allows reads, writes and trades (which then go to approval) by default; trades.approval deny blocks trades", () => {
    expect(checkPolicy(DEFAULT_CONFIG, w("read"))).toEqual({ allowed: true });
    expect(checkPolicy(DEFAULT_CONFIG, w("write"))).toEqual({ allowed: true });
    expect(checkPolicy(DEFAULT_CONFIG, w("trade"), { approval: "confirm" })).toEqual({ allowed: true });
    expect(checkPolicy(DEFAULT_CONFIG, w("trade"), { approval: "auto" })).toEqual({ allowed: true });
    expect(checkPolicy(DEFAULT_CONFIG, w("trade"), { approval: "deny" })).toMatchObject({ allowed: false, setting: "trades.approval" });
    expect(checkPolicy(DEFAULT_CONFIG, w("write"), { approval: "deny" })).toEqual({ allowed: true });
  });
  it("policy.writes deny blocks writes only; first matching rule wins", () => {
    const deny = cfg({ writes: "deny" });
    expect(checkPolicy(deny, w("read"))).toEqual({ allowed: true });
    expect(checkPolicy(deny, w("write"))).toMatchObject({ allowed: false, setting: "policy.writes" });
    expect(checkPolicy(deny, w("trade"), { approval: "confirm" })).toEqual({ allowed: true });
    expect(checkPolicy(deny, w("trade"), { approval: "deny" })).toMatchObject({ allowed: false, setting: "trades.approval" });
    const rules = cfg({ rules: [{ connector: "echo", path: "/x/*", action: "deny" }, { connector: "echo", action: "allow" }] });
    expect(checkPolicy(rules, { ...w("read"), path: "/x/a" })).toMatchObject({ allowed: false, setting: "policy.rules" });
    expect(checkPolicy(rules, { ...w("read"), path: "/y" })).toEqual({ allowed: true });
  });
  it("rules match method lists and effect; an allow rule does not lift trades.approval deny", () => {
    const rules = cfg({ rules: [{ method: "post|delete", effect: "write", action: "deny" }, { action: "allow" }] });
    expect(checkPolicy(rules, { ...w("write"), method: "DELETE" })).toMatchObject({ allowed: false, setting: "policy.rules" });
    expect(checkPolicy(rules, { ...w("write"), method: "PUT" })).toEqual({ allowed: true });
    expect(checkPolicy(rules, w("trade"), { approval: "deny" })).toMatchObject({ allowed: false, setting: "trades.approval" });
    const denyTrades = cfg({ rules: [{ effect: "trade", action: "deny" }] });
    expect(checkPolicy(denyTrades, w("trade"), { approval: "auto" })).toMatchObject({ allowed: false, setting: "policy.rules" });
  });
  it("matches rule paths after normalisation", () => {
    const rules = cfg({ rules: [{ path: "/admin", action: "deny" }] });
    expect(checkPolicy(rules, { ...w("read"), path: "/admin?x" })).toMatchObject({ allowed: false, setting: "policy.rules" });
    expect(checkPolicy(rules, { ...w("read"), path: "/a/%2e%2e/admin" })).toMatchObject({ allowed: false });
  });
});
