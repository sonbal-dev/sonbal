import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOCKABLE, LockStore } from "../../src/core/locks.js";
import { waitFor } from "../helpers/wait.js";
import { testCore } from "../helpers/test-core.js";

describe("lock store", () => {
  it("locks a setting to its strict value in _internal.locks and unlocks it again", async () => {
    const core = await testCore();
    await core.locks.set("network.private_addresses", true);
    expect(core.locks.get()).toEqual({ "network.private_addresses": "deny" });
    expect(JSON.parse(core.vault.kvGet("_internal.locks", "locks")!.value)).toEqual({ "network.private_addresses": "deny" });
    expect(core.config.get().network.private_addresses).toBe("deny");
    await core.locks.set("network.private_addresses", false);
    expect(core.locks.get()).toEqual({});
    expect(core.config.get().network.private_addresses).toBe("allow");
  });

  it("lists the lockable keys with their strict values", () => {
    expect(LOCKABLE).toEqual({
      "policy.writes": "deny", "policy.extensions": "confirm", "policy.secret_scope": "confirm", "policy.plugin_sandbox": "on",
      "policy.secret_set_tool": "off", "filters.edit": "owner", "files.save": "listed", "network.private_addresses": "deny", "audit.reads": "full", "audit.writes": "full",
    });
  });

  it("rejects a key that is not lockable", async () => {
    const core = await testCore();
    await expect(core.locks.set("tools.exposure", true)).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("reads as empty with one notice while the vault is locked, and refuses to change", async () => {
    const core = await testCore({ lockedVault: true, secrets: { "x.default.k": "fakeValue123456" } });
    expect(core.locks.get()).toEqual({});
    expect(core.locks.get()).toEqual({});
    await waitFor(() => core.notices.list(10).length > 0);
    const n = core.notices.list(10).filter((x) => x.message.startsWith("Locked settings cannot be read"));
    expect(n).toHaveLength(1);
    expect(n[0]!.message).toBe("Locked settings cannot be read while the vault is locked; config.yaml applies alone until it is unlocked.");
    await expect(core.locks.set("policy.writes", true)).rejects.toMatchObject({ cause: "vault_locked" });
  });

  it("ignores stored entries that are not lockable", async () => {
    const core = await testCore();
    await core.vault.kvSet("_internal.locks", "locks", JSON.stringify({ "tools.exposure": "x", "policy.writes": "deny" }));
    expect(core.locks.get()).toEqual({ "policy.writes": "deny" });
    expect(LockStore).toBeTypeOf("function");
  });

  it("a lock set while config.yaml is invalid still applies to the last good config", async () => {
    const core = await testCore({ config: "network:\n  private_addresses: allow\n" });
    writeFileSync(core.paths.config, "network: [broken\n");
    core.config.reload();
    expect(core.config.errors().length).toBeGreaterThan(0);
    await core.locks.set("network.private_addresses", true);
    expect(core.config.get().network.private_addresses).toBe("deny");
    await core.locks.set("network.private_addresses", false);
    expect(core.config.get().network.private_addresses).toBe("allow");
  });
});
