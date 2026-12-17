import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateRepair } from "../../src/core/durable.js";
import { stuck } from "../helpers/stuck-state.js";
import { KvStore } from "../../src/core/kv.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

vi.mock("node:fs", async (l) => (await import("../helpers/stuck-state.js")).stuckFs(await l()));
vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));
afterEach(() => { stuck.on = false; stuck.copyFails = true; stuck.writes.length = 0; stuck.synced.length = 0; });

async function kvSetup(locked = false, onRepair?: (r: StateRepair) => void) {
  const p = tmpHome(), clock = fakeClock(), r = new Redactor(), k = randomBytes(32);
  const vault = await Vault.open(p, { kind: "env", load: async () => k, create: async () => k }, r, clock);
  if (locked) { const bad = randomBytes(32); await vault.kvSet("x", "y", "fakeValue123456"); return { kv: new KvStore(p, await Vault.open(p, { kind: "env", load: async () => bad, create: async () => bad }, r, clock), clock, onRepair), p, r, clock }; }
  return { kv: new KvStore(p, vault, clock, onRepair), p, r, clock };
}

describe("kv store", () => {
  it("secret values live in the vault and are redacted", async () => {
    const { kv, p, r } = await kvSetup(); const f = join(p.state, "kv", "kis.json");
    await kv.set("kis", "token", "fakeKvSecret123456", { secret: true });
    expect(kv.get("kis", "token")).toBe("fakeKvSecret123456"); expect(r.redact("fakeKvSecret123456")).toBe("***");
    expect(existsSync(f) ? readFileSync(f, "utf8") : "").not.toContain("fakeKvSecret");
  });
  it("plain values live in state/kv and expire", async () => {
    const { kv, p, clock } = await kvSetup(); await kv.set("kis", "n", "plain-1", { expiresAt: clock.now() + 1000 });
    expect(readFileSync(join(p.state, "kv", "kis.json"), "utf8")).toContain("plain-1");
    clock.advance(1001); expect(kv.get("kis", "n")).toBeUndefined();
  });
  it("switching a key between secret and plain leaves one copy, delete removes it", async () => {
    const { kv, p } = await kvSetup();
    await kv.set("a", "k", "fakeValue123456", { secret: true }); await kv.set("a", "k", "plain-2");
    expect(kv.get("a", "k")).toBe("plain-2");
    await kv.delete("a", "k"); expect(kv.get("a", "k")).toBeUndefined();
    expect(readFileSync(join(p.state, "kv", "a.json"), "utf8")).not.toContain("plain-2");
  });
  it("keys lists the plain keys that have not expired, never a secret one", async () => {
    const { kv, clock } = await kvSetup();
    expect(kv.keys("k")).toEqual([]);
    await kv.set("k", "a", "1"); await kv.set("k", "b", "2", { expiresAt: clock.now() + 10 }); await kv.set("k", "s", "fakeSecret123456", { secret: true });
    expect(kv.keys("k")).toEqual(["a", "b"]);
    clock.advance(10);
    expect(kv.keys("k")).toEqual(["a"]);
  });
  it("rejects namespaces that are not file-safe", async () => {
    const { kv } = await kvSetup();
    await expect(kv.set("../x", "k", "v")).rejects.toMatchObject({ cause: "bad_request" });
  });
  it("delete and plain set fail while the vault is locked", async () => {
    const { kv } = await kvSetup(true);
    await expect(kv.delete("a", "k")).rejects.toMatchObject({ cause: "vault_locked" });
    await expect(kv.set("a", "k", "plain")).rejects.toMatchObject({ cause: "vault_locked" });
  });

  it("writes go through writeDurable", async () => {
    const { kv, p } = await kvSetup(); await kv.set("kis", "n", "plain-1");
    expect(stuck.writes).toContain(join(p.state, "kv", "kis.json"));
  });
  it("creating state/kv fsyncs state, once", async () => {
    const { kv, p } = await kvSetup(); stuck.synced.length = 0;
    await kv.set("kis", "n", "plain-1"); await kv.set("kis", "n", "plain-2");
    expect(stuck.synced).toEqual([p.state]);
  });
  it("a zero-filled namespace file is reset, reported, and the next set writes a good file and .bak", async () => {
    const repairs: StateRepair[] = [];
    const { kv, p } = await kvSetup(false, (r) => repairs.push(r)); const f = join(p.state, "kv", "z.json");
    mkdirSync(join(p.state, "kv"), { recursive: true }); writeFileSync(f, Buffer.alloc(64));
    expect(kv.get("z", "k")).toBeUndefined();
    expect(repairs).toHaveLength(1); expect(repairs[0]).toMatchObject({ file: f, kind: "reset" });
    expect(readdirSync(join(p.state, "kv")).some((n) => n.startsWith("z.json.corrupt-"))).toBe(true);
    await kv.set("z", "k", "one"); await kv.set("z", "k", "two");
    expect(JSON.parse(readFileSync(f, "utf8")).k.value).toBe("two");
    expect(JSON.parse(readFileSync(`${f}.bak`, "utf8")).k.value).toBe("one");
    expect(repairs).toHaveLength(1);
  });
  it("a damaged file with a good .bak is restored", async () => {
    const repairs: StateRepair[] = [];
    const { kv, p, clock, r } = await kvSetup(false, (x) => repairs.push(x)); const f = join(p.state, "kv", "b.json");
    await kv.set("b", "k", "one"); await kv.set("b", "k2", "two");
    writeFileSync(f, "{ torn");
    const again = new KvStore(p, (kv as unknown as { vault: Vault }).vault, clock, (x) => repairs.push(x));
    expect(again.get("b", "k")).toBe("one");
    expect(repairs).toHaveLength(1); expect(repairs[0]).toMatchObject({ file: f, kind: "restored" });
    expect(JSON.parse(readFileSync(f, "utf8")).k.value).toBe("one"); void r;
  });
  it("a secret set is refused up front while the plain file is held, so no secret is stored beside a plain copy", async () => {
    const { kv, p } = await kvSetup(); const f = join(p.state, "kv", "h.json");
    await kv.set("h", "k", "plain-1");
    stuck.on = true;
    await expect(kv.set("h", "k", "fakeSecretValue123456", { secret: true })).rejects.toThrow(/could not be copied aside/);
    stuck.on = false;
    expect(JSON.parse(readFileSync(f, "utf8")).k.value).toBe("plain-1");
    expect(kv.get("h", "k")).toBe("plain-1");   // the vault was not touched
  });
  it("a damaged file that cannot be set aside is not written over; reads still work", async () => {
    const repairs: StateRepair[] = [];
    const { kv, p } = await kvSetup(false, (x) => repairs.push(x)); const f = join(p.state, "kv", "s.json");
    mkdirSync(join(p.state, "kv"), { recursive: true }); writeFileSync(f, "garbage");
    stuck.on = true;
    expect(kv.get("s", "k")).toBeUndefined();
    await expect(kv.set("s", "k", "v")).rejects.toThrow(/could not be copied aside/);
    expect(readFileSync(f, "utf8")).toBe("garbage");
    expect(stuck.writes).not.toContain(f);
    stuck.copyFails = false; // the copy works again: the write goes on and the damaged bytes are kept aside
    await kv.set("s", "k", "v"); stuck.on = false;
    expect(kv.get("s", "k")).toBe("v");
    expect(readdirSync(join(p.state, "kv")).some((n) => n.startsWith("s.json.corrupt-"))).toBe(true);
    expect(repairs.some((x) => /changes are saved again/.test(x.text))).toBe(true);
  });
});
