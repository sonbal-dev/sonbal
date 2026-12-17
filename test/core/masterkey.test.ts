import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { StateRepair } from "../../src/core/durable.js";
import { masterKeyFilePath, selectMasterKey } from "../../src/core/masterkey.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { fakeClock } from "../helpers/clock.js";
import { runPowerShell } from "../../src/core/powershell.js";
import { tmpHome } from "../helpers/tmp-home.js";

// Each DPAPI step starts PowerShell: a few seconds apiece while the rest of the suite loads the machine.
const DPAPI_TEST_MS = 60_000;

describe("master key", () => {
  it.runIf(process.platform === "win32")("DPAPI wraps and unwraps", async () => {
    const p = tmpHome();
    const mk = selectMasterKey(p, {}, "win32");
    expect(mk.kind).toBe("dpapi");
    expect(await mk.load()).toBeUndefined();
    const a = await mk.create();
    expect(a.length).toBe(32);
    expect((await mk.load())!.equals(a)).toBe(true);
    expect(readFileSync(join(p.vault, "master.dpapi"), "utf8")).not.toContain(a.toString("base64"));
  }, DPAPI_TEST_MS);
  it.runIf(process.platform === "win32")("a corrupt DPAPI blob is restored from its .bak; without one, load throws", async () => {
    const p = tmpHome();
    const mk = selectMasterKey(p, {}, "win32");
    const k = await mk.create();
    writeFileSync(join(p.vault, "master.dpapi"), "bm90IGEgYmxvYg==");
    expect((await mk.load())!.equals(k)).toBe(true);
    writeFileSync(join(p.vault, "master.dpapi"), "bm90IGEgYmxvYg==");
    unlinkSync(join(p.vault, "master.dpapi.bak"));
    await expect(mk.load()).rejects.toThrow(/DPAPI/);
  }, DPAPI_TEST_MS);
  it("env key wins", async () => {
    const k = randomBytes(32);
    const mk = selectMasterKey(tmpHome(), { SONBAL_MASTER_KEY: k.toString("base64") }, "win32");
    expect(mk.kind).toBe("env");
    expect((await mk.load())!.equals(k)).toBe(true);
  });
  it("rejects an env key of the wrong length", async () => {
    const mk = selectMasterKey(tmpHome(), { SONBAL_MASTER_KEY: randomBytes(8).toString("base64") }, "linux");
    await expect(mk.load()).rejects.toThrow(/32/);
  });
  it("file provider creates and reloads master.key", async () => {
    const p = tmpHome();
    const mk = selectMasterKey(p, {}, "linux");
    expect(mk.kind).toBe("file");
    expect(await mk.load()).toBeUndefined();
    const a = await mk.create();
    expect(existsSync(join(p.vault, "master.key"))).toBe(true);
    expect((await mk.load())!.equals(a)).toBe(true);
  });
  it("off Windows, a Docker secret file is used before the volume key file", async () => {
    const p = tmpHome();
    const k = randomBytes(32);
    const secret = join(p.home, "secret_master_key");
    writeFileSync(secret, `${k.toString("base64")}
`);
    const mk = selectMasterKey(p, { SONBAL_MASTER_KEY_FILE: secret }, "linux");
    expect(mk.kind).toBe("secret-file");
    expect((await mk.load())!.equals(k)).toBe(true);
    expect((await mk.create()).equals(k)).toBe(true);
    expect(existsSync(join(p.vault, "master.key"))).toBe(false);   // never creates a volume key
    expect(selectMasterKey(p, { SONBAL_MASTER_KEY_FILE: secret }, "win32").kind).toBe("secret-file");   // explicit: every platform
  });
  it("a named secret file that is missing is an error, not a silent fallback", async () => {
    const mk = selectMasterKey(tmpHome(), { SONBAL_MASTER_KEY_FILE: join(tmpHome().home, "nope") }, "linux");
    await expect(mk.load()).rejects.toThrow(/nope/);
    await expect(mk.create()).rejects.toThrow(/nope/);
  });
  it("without the file variable the key file is the volume file (the default secret path does not exist here)", () => {
    expect(selectMasterKey(tmpHome(), {}, "linux").kind).toBe("file");
  });
  it("masterKeyFilePath names the secret file a key may be read from: the variable resolved, else the default off Windows", () => {
    expect(masterKeyFilePath({ SONBAL_MASTER_KEY_FILE: "keys/master" }, "linux")).toBe(resolve("keys/master"));
    expect(masterKeyFilePath({ SONBAL_MASTER_KEY_FILE: "keys/master" }, "win32")).toBe(resolve("keys/master"));
    expect(masterKeyFilePath({}, "linux")).toBe("/run/secrets/sonbal_master_key");
    expect(masterKeyFilePath({}, "win32")).toBeUndefined();
    // Named while an env key wins too: the file may still hold a key, so it stays protected.
    expect(masterKeyFilePath({ SONBAL_MASTER_KEY: "x", SONBAL_MASTER_KEY_FILE: "keys/master" }, "linux")).toBe(resolve("keys/master"));
  });
});

describe("master key creation safety", () => {
  const bad = (stdout: string, code: number | null = 0) => async () => ({ code, stdout, stderr: "" });
  it("dpapi create throws on empty, garbage or failed wrap output and stores nothing", async () => {
    for (const run of [bad(""), bad("not base64!!"), bad("AAAA", 1), bad("AAAA", null)]) {
      const p = tmpHome();
      await expect(selectMasterKey(p, {}, "win32", run).create()).rejects.toThrow();
      expect(existsSync(join(p.vault, "master.dpapi"))).toBe(false);
      expect(readdirSync(p.vault)).toEqual([]);
    }
  });
  it("dpapi create throws when the stored key does not unwrap to the same key", async () => {
    const p = tmpHome();
    // wrap "succeeds" with plausible base64; unwrap returns a different 32-byte key
    const other = randomBytes(32).toString("base64");
    const run = async (script: string) => ({ code: 0, stdout: script.includes("::Unprotect(") ? other : "QUJDRA==", stderr: "" });
    await expect(selectMasterKey(p, {}, "win32", run).create()).rejects.toThrow(/read back/);
  });
  it("never replaces an existing master file; a lost race returns the stored key", async () => {
    const p = tmpHome(); const mk = selectMasterKey(p, {}, "linux");
    const first = await mk.create(); const before = readFileSync(join(p.vault, "master.key"), "utf8");
    const second = await mk.create();
    expect(second.equals(first)).toBe(true);
    expect(readFileSync(join(p.vault, "master.key"), "utf8")).toBe(before);
    expect(readdirSync(p.vault).sort()).toEqual(["master.key", "master.key.bak"]);
  });
  it("an existing master file is still never replaced by create", async () => {
    const p = tmpHome(); const file = join(p.vault, "master.key");
    writeFileSync(file, Buffer.alloc(44));                       // damaged, and no .bak to restore from
    const mk = selectMasterKey(p, {}, "linux");
    await expect(mk.load()).rejects.toThrow(/32 bytes/);
    await expect(mk.create()).rejects.toThrow();
    expect(readFileSync(file)).toEqual(Buffer.alloc(44));
    expect(readdirSync(p.vault)).toEqual(["master.key"]);
  });
});

/** A stand-in for DPAPI: "wrapping" reverses the bytes; unwrapping anything that is not a reversed 32-byte key fails. */
const fakeDpapi = async (script: string, o?: { stdin?: string }) => {
  const bytes = Buffer.from(o?.stdin ?? "", "base64");
  if (script.includes("::Unprotect(") && bytes.length !== 32) return { code: 1, stdout: "", stderr: "bad blob" };
  return { code: 0, stdout: Buffer.from(bytes).reverse().toString("base64"), stderr: "" };
};

describe("master key backup (W8)", () => {
  const corrupts = (dir: string) => readdirSync(dir).filter((f) => f.includes(".corrupt-"));

  it("create writes master.key.bak with the same key", async () => {
    const p = tmpHome(); const mk = selectMasterKey(p, {}, "linux");
    const k = await mk.create();
    const main = readFileSync(join(p.vault, "master.key"), "utf8");
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe(main);
    expect(Buffer.from(main, "base64").equals(k)).toBe(true);
  });
  it("a zero-filled master.key is restored from master.key.bak and reported", async () => {
    const p = tmpHome(); const reps: StateRepair[] = [];
    const mk = selectMasterKey(p, {}, "linux", undefined, (r) => reps.push(r));
    const k = await mk.create(); const good = readFileSync(join(p.vault, "master.key.bak"), "utf8");
    writeFileSync(join(p.vault, "master.key"), Buffer.alloc(44));
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(readFileSync(join(p.vault, "master.key"), "utf8")).toBe(good);
    const [c] = corrupts(p.vault);
    expect(readFileSync(join(p.vault, c!))).toEqual(Buffer.alloc(44));
    expect(reps).toHaveLength(1);
    expect(reps[0]).toMatchObject({ kind: "restored", file: join(p.vault, "master.key"), corrupt: join(p.vault, c!) });
    expect(reps[0]!.text).toMatch(/restored from its previous version/);
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(reps).toHaveLength(1);                                // a good file is not reported again
  });
  it("a missing master.key with a master.key.bak is restored, not replaced by a new key", async () => {
    const p = tmpHome(); const reps: StateRepair[] = [];
    const mk = selectMasterKey(p, {}, "linux", undefined, (r) => reps.push(r));
    const k = await mk.create();
    unlinkSync(join(p.vault, "master.key"));
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(Buffer.from(readFileSync(join(p.vault, "master.key"), "utf8"), "base64").equals(k)).toBe(true);
    expect(reps.map((r) => r.kind)).toEqual(["restored"]);
    expect(corrupts(p.vault)).toEqual([]);
  });
  it("first run: no master.key and no .bak loads nothing, so a new key is created", async () => {
    const p = tmpHome(); const mk = selectMasterKey(p, {}, "linux");
    expect(await mk.load()).toBeUndefined();
    expect(readdirSync(p.vault)).toEqual([]);
  });
  it("both damaged → load throws, naming the backup", async () => {
    const p = tmpHome(); const reps: StateRepair[] = [];
    const mk = selectMasterKey(p, {}, "linux", undefined, (r) => reps.push(r));
    await mk.create();
    writeFileSync(join(p.vault, "master.key"), Buffer.alloc(44));
    writeFileSync(join(p.vault, "master.key.bak"), "not a key");
    await expect(mk.load()).rejects.toThrow(/^master\.key must be 32 bytes \(base64\); its backup did not open either$/);
    await expect(mk.create()).rejects.toThrow(/its backup did not open either/);
    expect(readFileSync(join(p.vault, "master.key"))).toEqual(Buffer.alloc(44));
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe("not a key");
    expect(corrupts(p.vault)).toEqual([]);
    expect(reps).toEqual([]);
  });
  it("an existing key without a .bak (an older install) gets one on load", async () => {
    const p = tmpHome(); const k = randomBytes(32);
    writeFileSync(join(p.vault, "master.key"), k.toString("base64"));
    const mk = selectMasterKey(p, {}, "linux");
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe(k.toString("base64"));
  });
  it("a .bak that differs from a master.key is not touched by load alone", async () => {
    const p = tmpHome(); const k = randomBytes(32); const other = randomBytes(32).toString("base64");
    writeFileSync(join(p.vault, "master.key"), k.toString("base64"));
    writeFileSync(join(p.vault, "master.key.bak"), other);
    const mk = selectMasterKey(p, {}, "linux");
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe(other);
  });
  it("confirm (the vault opened) rewrites a differing .bak from the main key", async () => {
    const p = tmpHome(); const k = randomBytes(32); const other = randomBytes(32).toString("base64");
    writeFileSync(join(p.vault, "master.key"), k.toString("base64"));
    writeFileSync(join(p.vault, "master.key.bak"), other);
    const mk = selectMasterKey(p, {}, "linux");
    await mk.load();
    mk.confirm!();
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe(k.toString("base64"));
  });
  it("a flipped main key that decodes but does not open the vault leaves the .bak untouched; a good open refreshes it", async () => {
    const p = tmpHome();
    const v = await Vault.open(p, selectMasterKey(p, {}, "linux"), new Redactor(), fakeClock());
    expect(v.state).not.toBe("locked");
    const mainGood = readFileSync(join(p.vault, "master.key"), "utf8");
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const bakGood = readFileSync(join(p.vault, "master.key.bak"), "utf8");
    expect(bakGood).toBe(mainGood);
    const flipped = randomBytes(32).toString("base64");
    writeFileSync(join(p.vault, "master.key"), flipped);   // decodes to 32 bytes, wrong key
    const locked = await Vault.open(p, selectMasterKey(p, {}, "linux"), new Redactor(), fakeClock());
    expect(locked.state).toBe("locked");
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe(bakGood);
    // the user's real key comes back differing only by text form (newline): the vault opens and .bak is refreshed
    writeFileSync(join(p.vault, "master.key"), `${bakGood}
`);
    const open = await Vault.open(p, selectMasterKey(p, {}, "linux"), new Redactor(), fakeClock());
    expect(open.state).not.toBe("locked");
    expect(readFileSync(join(p.vault, "master.key.bak"), "utf8")).toBe(`${bakGood}
`);
  });
  it("a .bak with the same bytes as master.key is left alone", async () => {
    const p = tmpHome(); const k = randomBytes(32).toString("base64");
    writeFileSync(join(p.vault, "master.key"), k); writeFileSync(join(p.vault, "master.key.bak"), k);
    utimesSync(join(p.vault, "master.key.bak"), 1_000_000, 1_000_000);   // an old time: a rewrite would change it
    await selectMasterKey(p, {}, "linux").load();
    expect(statSync(join(p.vault, "master.key.bak")).mtimeMs).toBe(1_000_000_000);
    expect(readdirSync(p.vault).sort()).toEqual(["master.key", "master.key.bak"]);
  });
  it("DPAPI: a blob that fails to unwrap is restored from master.dpapi.bak", async () => {
    const p = tmpHome(); const reps: StateRepair[] = [];
    const mk = selectMasterKey(p, {}, "win32", fakeDpapi, (r) => reps.push(r));
    const k = await mk.create();
    const good = readFileSync(join(p.vault, "master.dpapi.bak"), "utf8");
    expect(readFileSync(join(p.vault, "master.dpapi"), "utf8")).toBe(good);
    writeFileSync(join(p.vault, "master.dpapi"), "bm90IGEgYmxvYg==");
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(readFileSync(join(p.vault, "master.dpapi"), "utf8")).toBe(good);
    expect(corrupts(p.vault)).toHaveLength(1);
    expect(reps.map((r) => r.kind)).toEqual(["restored"]);
  });
  it("DPAPI: a passing unwrap failure on an intact blob is not treated as damage", async () => {
    const p = tmpHome(); const reps: StateRepair[] = [];
    let fail = 0;
    const flaky = async (script: string, o?: { stdin?: string }) => (script.includes("::Unprotect(") && fail-- > 0 ? { code: null, stdout: "", stderr: "" } : fakeDpapi(script, o));
    const mk = selectMasterKey(p, {}, "win32", flaky, (r) => reps.push(r));
    const k = await mk.create();
    fail = 1;
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(reps).toEqual([]);
    expect(readdirSync(p.vault).sort()).toEqual(["master.dpapi", "master.dpapi.bak"]);
  });
  it("DPAPI: a passing unwrap failure with an older key in .bak keeps the good main file", async () => {
    const p = tmpHome(); const reps: StateRepair[] = [];
    let fail = 0;
    const flaky = async (script: string, o?: { stdin?: string }) => (script.includes("::Unprotect(") && fail-- > 0 ? { code: null, stdout: "", stderr: "" } : fakeDpapi(script, o));
    const mk = selectMasterKey(p, {}, "win32", flaky, (r) => reps.push(r));
    const k = await mk.create();
    const main = readFileSync(join(p.vault, "master.dpapi"), "utf8");
    const older = Buffer.from(randomBytes(32)).reverse().toString("base64");   // an older key's "wrapped" blob
    writeFileSync(join(p.vault, "master.dpapi.bak"), older);
    fail = 1;
    expect((await mk.load())!.equals(k)).toBe(true);
    expect(readFileSync(join(p.vault, "master.dpapi"), "utf8")).toBe(main);
    expect(readFileSync(join(p.vault, "master.dpapi.bak"), "utf8")).toBe(older);
    expect(readdirSync(p.vault).sort()).toEqual(["master.dpapi", "master.dpapi.bak"]);
    expect(reps).toEqual([]);
  });
  it("DPAPI: when neither the blob nor its backup unwraps, load throws and nothing changes", async () => {
    const p = tmpHome();
    const mk = selectMasterKey(p, {}, "win32", fakeDpapi);
    await mk.create();
    writeFileSync(join(p.vault, "master.dpapi"), "bm90IGEgYmxvYg==");
    writeFileSync(join(p.vault, "master.dpapi.bak"), "bm90IGEgYmxvYg==");
    await expect(mk.load()).rejects.toThrow(/^DPAPI call failed \(exit 1\); its backup did not open either$/);
    expect(readdirSync(p.vault).sort()).toEqual(["master.dpapi", "master.dpapi.bak"]);
  });
});

describe("runPowerShell", () => {
  it.runIf(process.platform === "win32")("passes stdin and env, runs the script via EncodedCommand", async () => {
    const r = await runPowerShell("$x=[Console]::In.ReadToEnd().Trim(); Write-Output ($x + $env:FOO_TEST)", {
      stdin: "hello",
      env: { FOO_TEST: "!" },
    });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("hello!");
  });
  it.runIf(process.platform === "win32")("kills on timeout and resolves with code null", async () => {
    const r = await runPowerShell("Start-Sleep -Seconds 30", { timeoutMs: 500 });
    expect(r.code).toBeNull();
  });
});
