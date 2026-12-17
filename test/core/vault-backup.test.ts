import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MasterKeyProvider } from "../../src/core/masterkey.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { makeBackup, openBackup, restoreBackup, vaultEntries } from "../../src/core/vault-backup.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const key = (): MasterKeyProvider => { const k = randomBytes(32); return { kind: "env", load: async () => k, create: async () => k }; };
const vault = () => Vault.open(tmpHome(), key(), new Redactor(), fakeClock());
const PASS = "correct horse battery";

describe("key backup", () => {
  it("round-trips every key into a vault with another master key, leaving internal namespaces out", async () => {
    const a = await vault();
    await a.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    await a.set("kis", "paper", "account", "alias-1", { source: "cli", secret: false });
    await a.kvSet("_internal", "x", "y");
    const file = makeBackup(vaultEntries(a), PASS, "2026-12-12T00:00:00.000Z");
    expect(file).not.toContain("fakeFredKey123456");
    expect(JSON.parse(file)).toMatchObject({ count: 2, created_at: "2026-12-12T00:00:00.000Z" });

    const b = await vault();
    const opened = openBackup(file, PASS);
    expect(await restoreBackup(b, opened.entries, false)).toEqual({ added: 2, replaced: 0, kept: 0 });
    expect(b.resolveField("fred", "default", "api_key")?.value).toBe("fakeFredKey123456");
    expect(b.list("kis")[0]).toMatchObject({ profile: "paper", field: "account", secret: false });
  });

  it("keeps keys the vault already has unless replace is asked for", async () => {
    const a = await vault();
    await a.set("fred", "default", "api_key", "fromBackup0000000", { source: "cli", secret: true });
    const entries = openBackup(makeBackup(vaultEntries(a), PASS, "t"), PASS).entries;
    const b = await vault();
    await b.set("fred", "default", "api_key", "alreadyHere000000", { source: "cli", secret: true });
    expect(await restoreBackup(b, entries, false)).toEqual({ added: 0, replaced: 0, kept: 1 });
    expect(b.resolveField("fred", "default", "api_key")?.value).toBe("alreadyHere000000");
    expect(await restoreBackup(b, entries, true)).toEqual({ added: 0, replaced: 1, kept: 0 });
    expect(b.resolveField("fred", "default", "api_key")?.value).toBe("fromBackup0000000");
  });

  it("refuses a short passphrase, a wrong one, a changed file and a file that is not a backup", async () => {
    const a = await vault();
    await a.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    expect(() => makeBackup(vaultEntries(a), "short", "t")).toThrow(/at least 12/);
    const file = makeBackup(vaultEntries(a), PASS, "t");
    expect(() => openBackup(file, "wrong passphrase!")).toThrow(/passphrase is wrong/);
    const f = JSON.parse(file) as { data: string };
    const changed = JSON.stringify({ ...JSON.parse(file), data: Buffer.from("x" + Buffer.from(f.data, "base64").toString("latin1"), "latin1").toString("base64") });
    expect(() => openBackup(changed, PASS)).toThrow(/passphrase is wrong, or the file was changed/);
    expect(() => openBackup("{}", PASS)).toThrow(/not a .* key backup/);
    expect(() => openBackup("not json", PASS)).toThrow(/not JSON/);
  });
});
