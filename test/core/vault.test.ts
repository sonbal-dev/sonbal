import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { StateRepair } from "../../src/core/durable.js";
import type { MasterKeyProvider } from "../../src/core/masterkey.js";
import { Redactor } from "../../src/core/redact.js";
import { isVaultEnvelope, Vault } from "../../src/core/vault.js";

// node:fs passes through to the real calls; while `rec.on`, the calls that make a write durable are recorded.
// `failCopy` copies aside (to a .corrupt- name) fail with EPERM; `failRenameTo` makes renames onto that path fail.
const rec = vi.hoisted(() => ({ on: false, calls: [] as string[], failCopy: 0, failRenameTo: undefined as string | undefined }));
const eperm = (): Error => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  const names = new Map<number, string>();
  return {
    ...real,
    openSync: (...a: Parameters<typeof real.openSync>) => { const fd = real.openSync(...a); names.set(fd, String(a[0])); if (rec.on) rec.calls.push(`open:${String(a[0])}`); return fd; },
    fsyncSync: (fd: number) => { if (rec.on) rec.calls.push(`fsync:${names.get(fd)}`); return real.fsyncSync(fd); },
    renameSync: (a: string, b: string) => {
      if (rec.on) rec.calls.push(`rename:${a}>${b}`);
      if (rec.failRenameTo !== undefined && b === rec.failRenameTo) throw eperm();
      return real.renameSync(a, b);
    },
    copyFileSync: (...a: Parameters<typeof real.copyFileSync>) => {
      if (rec.on) rec.calls.push(`copy:${String(a[0])}>${String(a[1])}`);
      if (rec.failCopy > 0 && String(a[1]).includes(".corrupt-")) { rec.failCopy--; throw eperm(); }
      return real.copyFileSync(...a);
    },
    writeFileSync: (...a: Parameters<typeof real.writeFileSync>) => { if (rec.on) rec.calls.push(`writeFile:${String(a[0])}`); return real.writeFileSync(...a); },
  };
});
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const fixedKey = (k = randomBytes(32)): MasterKeyProvider => ({ kind: "env", load: async () => k, create: async () => k });
const openFresh = () => Vault.open(tmpHome(), fixedKey(), new Redactor(), fakeClock());
async function openWithFredKey() {
  const v = await openFresh();
  await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
  return v;
}

describe("vault", () => {
  it("round-trips values across reopen and keeps a .bak", async () => {
    const p = tmpHome(); const mk = fixedKey(); const v = await Vault.open(p, mk, new Redactor(), fakeClock());
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    await v.set("kis", "stock", "account_no", "12345678-01", { source: "cli", secret: false });
    const again = await Vault.open(p, mk, new Redactor(), fakeClock());
    expect(again.resolveField("fred", undefined, "api_key")!.value).toBe("fakeFredKey123456");
    expect(existsSync(join(p.vault, "vault.json.bak"))).toBe(true);
    expect(readFileSync(join(p.vault, "vault.json"), "utf8")).not.toContain("fakeFredKey");
  });
  it("falls back to the default profile", async () => {
    const v = await openFresh(); await v.set("kis", "default", "app_key", "PSfakeKisAppKey1234", { source: "cli", secret: true });
    expect(v.resolveField("kis", "stock", "app_key")!.id).toBe("kis.default.app_key");
  });
  it("registers secrets with the redactor on open", async () => {
    const p = tmpHome(); const mk = fixedKey(); await (await Vault.open(p, mk, new Redactor(), fakeClock()))
      .set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const r = new Redactor(); await Vault.open(p, mk, r, fakeClock()); expect(r.redact("fakeFredKey123456")).toBe("***");
  });
  it("unreadable vault leaves daemon usable", async () => {
    const p = tmpHome(); await (await Vault.open(p, fixedKey(), new Redactor(), fakeClock()))
      .set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const v = await Vault.open(p, fixedKey(randomBytes(32)), new Redactor(), fakeClock());
    expect(v.state).toBe("locked"); expect(v.lockedReason).toMatch(/decrypt/i); expect(v.resolveField("fred", undefined, "api_key")).toBeUndefined();
    writeFileSync(join(p.vault, "vault.json"), "{not json");
    expect((await Vault.open(p, fixedKey(), new Redactor(), fakeClock())).state).toBe("locked");
  });
  it("a master key that fails to load locks the vault instead of throwing", async () => {
    const p = tmpHome(); const k = fixedKey();
    await (await Vault.open(p, k, new Redactor(), fakeClock())).set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const broken: MasterKeyProvider = { kind: "dpapi", load: async () => { throw new Error("boom"); }, create: async () => randomBytes(32) };
    const v = await Vault.open(p, broken, new Redactor(), fakeClock());
    expect(v.state).toBe("locked"); expect(v.protection).toBe("dpapi");
    const missing: MasterKeyProvider = { kind: "file", load: async () => undefined, create: async () => randomBytes(32) };
    const w = await Vault.open(p, missing, new Redactor(), fakeClock());
    expect(w.state).toBe("locked"); expect(w.lockedReason).toMatch(/master key/i);
  });
  it("writes to a locked vault fail and leave the file alone", async () => {
    const p = tmpHome(); await (await Vault.open(p, fixedKey(), new Redactor(), fakeClock()))
      .set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const v = await Vault.open(p, fixedKey(randomBytes(32)), new Redactor(), fakeClock());
    const snap = () => ["vault.json", "vault.json.bak"].map((f) => (existsSync(join(p.vault, f)) ? readFileSync(join(p.vault, f), "utf8") : "")); const before = snap();
    await expect(v.set("fred", "default", "api_key", "fakeOther1234567", { source: "cli", secret: true })).rejects.toMatchObject({ cause: "vault_locked" });
    await expect(v.delete("fred", "default")).rejects.toMatchObject({ cause: "vault_locked" });
    await expect(v.kvSet("kis", "t", "fakeToken1234567")).rejects.toMatchObject({ cause: "vault_locked" });
    await expect(v.kvDelete("kis", "t")).rejects.toMatchObject({ cause: "vault_locked" });
    await expect(v.recordUse("x", { connector: "a", origin: "b", raw: false })).rejects.toMatchObject({ cause: "vault_locked" });
    expect(snap()).toEqual(before);
  });
  it("emits changed after set and delete", async () => {
    const v = await openFresh(); let n = 0; v.on("changed", () => n++);
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true }); await v.delete("fred", "default");
    expect(n).toBe(2);
  });
  it("recordUse reports the first use of a connector/origin pair", async () => {
    const v = await openWithFredKey();
    expect(await v.recordUse("fred.default.api_key", { connector: "fred", origin: "https://api.stlouisfed.org", raw: false })).toBe("first");
    expect(await v.recordUse("fred.default.api_key", { connector: "fred", origin: "https://api.stlouisfed.org", raw: false })).toBe("seen");
    expect(await v.recordUse("fred.default.api_key", { connector: "mine", origin: "https://api.stlouisfed.org", raw: false })).toBe("first");
    expect(await v.recordUse("fred.default.api_key", { connector: "fred", origin: "raw", raw: true })).toBe("first");
  });
  it("recordUse survives reopen", async () => {
    const p = tmpHome(); const mk = fixedKey(); const v = await Vault.open(p, mk, new Redactor(), fakeClock());
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const use = { connector: "fred", origin: "https://x.example", raw: false };
    await v.recordUse("fred.default.api_key", use);
    expect(await (await Vault.open(p, mk, new Redactor(), fakeClock())).recordUse("fred.default.api_key", use)).toBe("seen");
  });
  it("no-op operations do not rewrite the vault or rotate .bak", async () => {
    const p = tmpHome(); const v = await Vault.open(p, fixedKey(), new Redactor(), fakeClock());
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const use = { connector: "fred", origin: "https://x.example", raw: false };
    expect(await v.recordUse("fred.default.api_key", use)).toBe("first");
    await v.set("fred", "default", "other", "fakeOtherValue12", { source: "cli", secret: true });
    const snap = () => ["vault.json", "vault.json.bak"].map((f) => [readFileSync(join(p.vault, f), "utf8"), statSync(join(p.vault, f)).mtimeMs]);
    const before = snap();
    await new Promise((r) => setTimeout(r, 20));
    expect(await v.recordUse("fred.default.api_key", use)).toBe("seen");
    expect(await v.recordUse("nope.default.x", use)).toBe("seen");
    expect(await v.delete("zzz", "default")).toBe(0);
    await v.kvDelete("kis", "missing");
    expect(snap()).toEqual(before);
  });
  it("a throwing changed listener does not fail a saved write", async () => {
    const v = await openFresh(); v.on("changed", () => { throw new Error("listener"); });
    await expect(v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true })).resolves.toBeUndefined();
    expect(v.has("fred")).toBe(true);
  });
  it("opens locked when the master key cannot be created", async () => {
    const mk: MasterKeyProvider = { kind: "dpapi", load: async () => undefined, create: async () => { throw new Error("did not read back"); } };
    const v = await Vault.open(tmpHome(), mk, new Redactor(), fakeClock());
    expect(v.state).toBe("locked"); expect(v.lockedReason).toMatch(/read back/);
  });
  it("list never contains values", async () => { const v = await openWithFredKey(); expect(JSON.stringify(v.list())).not.toContain("fakeFredKey"); });
  it("lists, filters, profiles, has and delete by field", async () => {
    const v = await openFresh();
    await v.set("kis", "default", "app_key", "PSfakeKisAppKey1234", { source: "cli", secret: true });
    await v.set("kis", "stock", "account_no", "12345678-01", { source: "admin", secret: false });
    await v.set("kis", "stock", "note", "fakeNoteValue", { source: "admin", secret: false });
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "import", secret: true });
    expect(v.profiles("kis")).toEqual(["default", "stock"]);
    expect(v.has("kis")).toBe(true); expect(v.has("kis", "stock")).toBe(true); expect(v.has("kis", "nope")).toBe(false); expect(v.has("zzz")).toBe(false);
    expect(v.list("kis").map((s) => s.id).sort()).toEqual(["kis.default.app_key", "kis.stock.account_no", "kis.stock.note"]);
    expect(v.list().length).toBe(4);
    expect(await v.delete("kis", "stock", "note")).toBe(1);
    expect(await v.delete("kis", "stock")).toBe(1);
    expect(await v.delete("kis", "stock")).toBe(0);
  });
  it("serializes concurrent writes", async () => {
    const p = tmpHome(); const mk = fixedKey(); const v = await Vault.open(p, mk, new Redactor(), fakeClock());
    await Promise.all(Array.from({ length: 12 }, (_, i) => v.set("c", "default", `f${i}`, `fakeValue${i}xyz`, { source: "cli", secret: true })));
    expect((await Vault.open(p, mk, new Redactor(), fakeClock())).list("c").length).toBe(12);
  });
  it("kv stores derived tokens with expiry and redacts them", async () => {
    const p = tmpHome(); const mk = fixedKey();
    await (await Vault.open(p, mk, new Redactor(), fakeClock())).kvSet("kis", "token:x", "fakeDerivedToken123", { expiresAt: 1_700_000_600_000 });
    const r = new Redactor(); const again = await Vault.open(p, mk, r, fakeClock());
    expect(again.kvGet("kis", "token:x")).toEqual({ value: "fakeDerivedToken123", expiresAt: 1_700_000_600_000 }); expect(r.redact("fakeDerivedToken123")).toBe("***");
    await again.kvDelete("kis", "token:x"); expect(again.kvGet("kis", "token:x")).toBeUndefined();
  });
  it("kvGet hides expired values", async () => {
    const c = fakeClock(); const v = await Vault.open(tmpHome(), fixedKey(), new Redactor(), c);
    await v.kvSet("kis", "t", "fakeDerivedToken123", { expiresAt: c.now() + 1000 });
    expect(v.kvGet("kis", "t")).toBeDefined(); c.advance(2000); expect(v.kvGet("kis", "t")).toBeUndefined();
  });
  it("creates a master key when no vault exists and none is stored", async () => {
    let created = 0; const k = randomBytes(32);
    const mk: MasterKeyProvider = { kind: "file", load: async () => undefined, create: async () => { created++; return k; } };
    const v = await Vault.open(tmpHome(), mk, new Redactor(), fakeClock());
    expect(v.state).toBe("unlocked"); expect(created).toBe(1);
  });
});

describe("vault durability and .bak (W8)", () => {
  const files = (p: { vault: string }) => readdirSync(p.vault).sort();
  const bytes = (f: string) => (existsSync(f) ? readFileSync(f) : undefined);
  /** A vault whose vault.json holds fred+kis and whose vault.json.bak holds fred only. */
  async function twoVersions() {
    const p = tmpHome(); const mk = fixedKey(); const v = await Vault.open(p, mk, new Redactor(), fakeClock());
    await v.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    await v.set("kis", "default", "app_key", "PSfakeKisAppKey1234", { source: "cli", secret: true });
    return { p, mk, v, file: join(p.vault, "vault.json"), bak: join(p.vault, "vault.json.bak") };
  }

  it("isVaultEnvelope accepts only the v1 envelope", () => {
    expect(isVaultEnvelope(Buffer.from(JSON.stringify({ v: 1, iv: "a", tag: "b", data: "c" })))).toBe(true);
    for (const bad of ["", "{not json", "null", "[]", JSON.stringify({ v: 2, iv: "a", tag: "b", data: "c" }), JSON.stringify({ v: 1, iv: "a", tag: 1, data: "c" })]) {
      expect(isVaultEnvelope(Buffer.from(bad)), bad).toBe(false);
    }
    expect(isVaultEnvelope(Buffer.alloc(64))).toBe(false);
  });

  it("writes fsync the temp file and keep .bak", async () => {
    vi.stubEnv("SONBAL_TEST_NO_FSYNC", "");   // as outside the tests
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { v, file, bak } = await twoVersions();
    const before = readFileSync(file);
    rec.calls = []; rec.on = true;
    try { await v.set("fred", "default", "other", "fakeOtherValue12", { source: "cli", secret: true }); } finally { rec.on = false; }
    const seq = rec.calls.map((c) => c.split(file).join("<v>").replace(/\.\d+\.[0-9a-f]+\.tmp/g, ".TMP"));
    expect(seq.filter((c) => !c.startsWith("open:") || c.includes("<v>"))).toEqual(expect.arrayContaining([
      "fsync:<v>.bak.TMP", "rename:<v>.bak.TMP><v>.bak", "fsync:<v>.TMP", "rename:<v>.TMP><v>",
    ]));
    const at = (c: string) => seq.indexOf(c);
    expect(at("fsync:<v>.bak.TMP")).toBeLessThan(at("rename:<v>.bak.TMP><v>.bak"));
    expect(at("rename:<v>.bak.TMP><v>.bak")).toBeLessThan(at("fsync:<v>.TMP"));
    expect(at("fsync:<v>.TMP")).toBeLessThan(at("rename:<v>.TMP><v>"));
    expect(seq.some((c) => c.startsWith("writeFile:") || c.startsWith("copy:"))).toBe(false);   // no unsynced write path left
    expect(readFileSync(bak)).toEqual(before);
    expect(readdirSync(join(file, "..")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("a zero-filled vault.json opens from .bak: unlocked, the entries of .bak, a .corrupt- copy, one restored repair", async () => {
    const { p, mk, file, bak } = await twoVersions();
    const good = readFileSync(bak);
    writeFileSync(file, Buffer.alloc(300));
    const reps: StateRepair[] = []; const r = new Redactor();
    const v = await Vault.open(p, mk, r, fakeClock(), (x) => reps.push(x));
    expect(v.state).toBe("unlocked");
    expect(v.list().map((e) => e.id)).toEqual(["fred.default.api_key"]);
    expect(r.redact("fakeFredKey123456")).toBe("***");
    expect(readFileSync(file)).toEqual(good);
    expect(readFileSync(bak)).toEqual(good);
    const corrupt = files(p).filter((f) => f.startsWith("vault.json.corrupt-"));
    expect(corrupt).toHaveLength(1);
    expect(readFileSync(join(p.vault, corrupt[0]!))).toEqual(Buffer.alloc(300));
    expect(reps).toHaveLength(1);
    expect(reps[0]).toMatchObject({ kind: "restored", file, corrupt: join(p.vault, corrupt[0]!) });
    expect(reps[0]!.text).toMatch(/restored from its previous version/);
    // the restored vault is the normal one from now on
    const again = await Vault.open(p, mk, new Redactor(), fakeClock(), (x) => reps.push(x));
    expect(again.list().map((e) => e.id)).toEqual(["fred.default.api_key"]); expect(reps).toHaveLength(1);
  });

  it("vault.json missing but .bak present → opens from .bak", async () => {
    const { p, mk, file, bak } = await twoVersions();
    unlinkSync(file);
    const reps: StateRepair[] = [];
    let created = 0;
    const counting: MasterKeyProvider = { ...mk, create: async () => { created++; return mk.create(); } };
    const v = await Vault.open(p, counting, new Redactor(), fakeClock(), (x) => reps.push(x));
    expect(v.state).toBe("unlocked");
    expect(v.list().map((e) => e.id)).toEqual(["fred.default.api_key"]);   // never a new empty vault
    expect(readFileSync(file)).toEqual(readFileSync(bak));
    expect(reps.map((x) => x.kind)).toEqual(["restored"]);
    expect(reps[0]!.text).toMatch(/missing/);
    expect(files(p).some((f) => f.includes(".corrupt-"))).toBe(false);
    expect(created).toBe(0);
  });

  it("only vault.json.bak and no master key → locked, no new key", async () => {
    const { p, file, bak } = await twoVersions();
    unlinkSync(file); const before = readFileSync(bak);
    let created = 0;
    const none: MasterKeyProvider = { kind: "file", load: async () => undefined, create: async () => { created++; return randomBytes(32); } };
    const v = await Vault.open(p, none, new Redactor(), fakeClock());
    expect(v.state).toBe("locked"); expect(v.lockedReason).toMatch(/master key is missing/);
    expect(created).toBe(0); expect(readFileSync(bak)).toEqual(before); expect(existsSync(file)).toBe(false);
  });

  it("both undecryptable (wrong key) → locked, reason names both, vault.json and .bak bytes unchanged, no .corrupt- file", async () => {
    const { p, file, bak } = await twoVersions();
    const before = [bytes(file), bytes(bak)]; const list = files(p);
    const reps: StateRepair[] = [];
    const v = await Vault.open(p, fixedKey(randomBytes(32)), new Redactor(), fakeClock(), (x) => reps.push(x));
    expect(v.state).toBe("locked");
    expect(v.lockedReason).toBe("could not decrypt the vault (wrong master key or damaged file); the previous version (vault.json.bak) did not open either");
    expect([bytes(file), bytes(bak)]).toEqual(before);
    expect(files(p)).toEqual(list);
    expect(reps).toEqual([]);
  });

  it("a damaged vault.json without .bak stays locked with its own reason and is left alone", async () => {
    const p = tmpHome(); const mk = fixedKey();
    await (await Vault.open(p, mk, new Redactor(), fakeClock())).set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    const file = join(p.vault, "vault.json"); writeFileSync(file, Buffer.alloc(100));
    const v = await Vault.open(p, mk, new Redactor(), fakeClock());
    expect(v.state).toBe("locked"); expect(v.lockedReason).toBe("vault file is corrupt (not valid JSON)");
    expect(readFileSync(file)).toEqual(Buffer.alloc(100)); expect(files(p)).toEqual(["vault.json"]);
  });

  it("a write after a damaged current file leaves the good .bak alone", async () => {
    const { p, mk, v, file, bak } = await twoVersions();
    const good = readFileSync(bak);
    for (const damage of [Buffer.alloc(200), Buffer.from("{not json"), Buffer.from(JSON.stringify({ v: 1, iv: "AAAA", tag: "AAAA", data: "AAAA" }))]) {
      writeFileSync(file, damage);
      await v.set("x", "default", "f", "fakeValueXyz12345", { source: "cli", secret: true });
      expect(readFileSync(bak)).toEqual(good);
    }
    const again = await Vault.open(p, mk, new Redactor(), fakeClock());
    expect(again.state).toBe("unlocked"); expect(again.has("x")).toBe(true); expect(again.has("kis")).toBe(true);
  });

  describe("when the damaged vault.json cannot be copied aside", () => {
    afterEach(() => { rec.failCopy = 0; rec.failRenameTo = undefined; });

    it("opens from .bak, holds writes, and saves again once a later copy aside works", async () => {
      const { p, mk, file, bak } = await twoVersions();
      const good = readFileSync(bak); const damage = Buffer.alloc(300);
      writeFileSync(file, damage);
      rec.failCopy = 1;
      const reps: StateRepair[] = [];
      const v = await Vault.open(p, mk, new Redactor(), fakeClock(), (x) => reps.push(x));
      expect(v.state).toBe("unlocked"); expect(v.list().map((e) => e.id)).toEqual(["fred.default.api_key"]);
      expect(readFileSync(file)).toEqual(damage);                       // left in place, not restored over
      expect(files(p).some((f) => f.includes(".corrupt-"))).toBe(false);
      expect(reps).toHaveLength(1);
      expect(reps[0]).toMatchObject({ kind: "restored", corrupt: file });
      expect(reps[0]!.text).toMatch(/left in place/); expect(reps[0]!.text).toMatch(/changes are held until the damaged file can be copied aside/);
      await v.set("x", "default", "f", "fakeValueXyz12345", { source: "cli", secret: true });   // the retry copies it aside, then writes
      const corrupt = files(p).filter((f) => f.includes(".corrupt-"));
      expect(corrupt).toHaveLength(1);
      expect(readFileSync(join(p.vault, corrupt[0]!))).toEqual(damage);
      expect(readFileSync(bak)).toEqual(good);
      expect(reps).toHaveLength(2); expect(reps[1]!.corrupt).toBe(join(p.vault, corrupt[0]!));
      const again = await Vault.open(p, mk, new Redactor(), fakeClock());
      expect(again.has("x")).toBe(true); expect(again.has("fred")).toBe(true);
    });

    it("a copy aside that keeps failing refuses each write and keeps the damaged bytes; reads still work", async () => {
      const { p, mk, file, bak } = await twoVersions();
      const good = readFileSync(bak); const damage = Buffer.alloc(300);
      writeFileSync(file, damage);
      rec.failCopy = 1_000;
      const v = await Vault.open(p, mk, new Redactor(), fakeClock());
      for (let i = 0; i < 2; i++) {
        const w = v.set("x", "default", "f", "fakeValueXyz12345", { source: "cli", secret: true });
        await expect(w).rejects.toMatchObject({ cause: "vault_locked" });
        await expect(w).rejects.toThrow(/vault\.json is damaged and could not be copied aside \(EPERM\)/);
        await expect(v.kvSet("kis", "t", "fakeToken1234567")).rejects.toMatchObject({ cause: "vault_locked" });
      }
      expect(readFileSync(file)).toEqual(damage); expect(readFileSync(bak)).toEqual(good);
      expect(v.state).toBe("unlocked");
      expect(v.resolveField("fred", undefined, "api_key")!.value).toBe("fakeFredKey123456");
      expect(v.has("x")).toBe(false);
    });

    it("a damaged vault.json that is gone by the next write (ENOENT) no longer holds writes", async () => {
      const { p, mk, file } = await twoVersions();
      writeFileSync(file, Buffer.alloc(300));
      rec.failCopy = 1;
      const v = await Vault.open(p, mk, new Redactor(), fakeClock());
      unlinkSync(file);   // set aside or removed meanwhile by something else
      await v.set("x", "default", "f", "fakeValueXyz12345", { source: "cli", secret: true });
      const again = await Vault.open(p, mk, new Redactor(), fakeClock());
      expect(again.has("x")).toBe(true); expect(again.has("fred")).toBe(true);
    });

    it("a copy aside that worked is named even when the restore write fails, and writes go on", async () => {
      const { p, mk, file, bak } = await twoVersions();
      const good = readFileSync(bak); writeFileSync(file, Buffer.alloc(300));
      rec.failRenameTo = file;
      const reps: StateRepair[] = [];
      const v = await Vault.open(p, mk, new Redactor(), fakeClock(), (x) => reps.push(x));
      rec.failRenameTo = undefined;
      const corrupt = files(p).filter((f) => f.includes(".corrupt-"));
      expect(corrupt).toHaveLength(1);
      expect(reps).toHaveLength(1);
      expect(reps[0]!.corrupt).toBe(join(p.vault, corrupt[0]!));
      expect(reps[0]!.text).not.toMatch(/could not be (set|copied) aside/);
      expect(reps[0]!.text).toMatch(/restoring it from its previous version failed \(EPERM\)/);
      await v.set("x", "default", "f", "fakeValueXyz12345", { source: "cli", secret: true });
      expect(readFileSync(bak)).toEqual(good);
      expect((await Vault.open(p, mk, new Redactor(), fakeClock())).has("x")).toBe(true);
    });

    it("a second restore in the same second gets its own .corrupt- name", async () => {
      const { p, mk, file } = await twoVersions();
      for (const fill of [1, 2]) {
        writeFileSync(file, Buffer.alloc(300, fill));
        expect((await Vault.open(p, mk, new Redactor(), fakeClock())).state).toBe("unlocked");
      }
      const corrupt = files(p).filter((f) => f.includes(".corrupt-"));
      expect(corrupt).toHaveLength(2);
      expect(corrupt.map((f) => readFileSync(join(p.vault, f))[0]).sort()).toEqual([1, 2]);
    });
  });
});
