import { createHash } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AUTO_ACCEPT_MS, Pairings, pairingName, SEEN_WRITE_MS } from "../../../src/web/extension/pairings.js";
import type { KvStore } from "../../../src/core/kv.js";
import { fakeClock } from "../../helpers/clock.js";
import { testCore } from "../../helpers/test-core.js";

const CHROME = { name: "chrome" as const, version: "157.0.7000.12" };
const EDGE = { name: "edge" as const, version: "140.0.3000.1" };
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
/** Lets queued kv writes run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** A kv that counts writes and can be made to fail. */
function memoryKv(): Pick<KvStore, "get" | "set" | "delete"> & { writes: string[]; fail: boolean; data: Map<string, string> } {
  const data = new Map<string, string>();
  const kv = {
    data, writes: [] as string[], fail: false,
    get: (ns: string, key: string) => data.get(`${ns}/${key}`),
    async set(ns: string, key: string, value: string) {
      if (kv.fail) throw new Error("the vault is locked");
      kv.writes.push(ns);
      data.set(`${ns}/${key}`, value);
    },
    async delete(ns: string, key: string) {
      if (kv.fail) throw new Error("the vault is locked");
      kv.writes.push(ns);
      data.delete(`${ns}/${key}`);
    },
  };
  return kv;
}

describe("pairingName", () => {
  it("names a pairing by browser and major version", () => {
    expect(pairingName(CHROME)).toBe("Chrome 157");
    expect(pairingName(EDGE)).toBe("Edge 140");
    expect(pairingName({ name: "chromium", version: "" })).toBe("Chromium");
  });
});

describe("Pairings", () => {
  it("adds a pairing and keeps only the token's SHA-256 in the kv", async () => {
    const core = await testCore();
    const pairings = new Pairings(core.kv, core.clock);
    const { pairing, token } = pairings.add({ browser: CHROME });
    await pairings.flush();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);   // 32 random bytes, base64url
    expect(pairing).toMatchObject({ name: "Chrome 157", browser: CHROME, created: core.clock.now(), last_seen: core.clock.now() });
    expect(pairing).not.toHaveProperty("token_hash");
    const stored = core.kv.get("extension.pairings", "all")!;
    expect(stored).not.toContain(token);
    expect(JSON.parse(stored)).toEqual([{ ...pairing, token_hash: sha256(token) }]);
    expect(pairings.byToken(token)?.id).toBe(pairing.id);
    expect(pairings.byToken(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)).toBeUndefined();
    expect(pairings.list()).toEqual([pairing]);
    await core.close();
  });

  it("reloads its pairings, pin and auto-accept window from the kv", async () => {
    const core = await testCore();
    const a = new Pairings(core.kv, core.clock);
    const { pairing, token } = a.add({ browser: EDGE, profile: "Profile 1" });
    a.pin(pairing.id);
    a.openAutoAccept();
    await a.flush();
    const b = new Pairings(core.kv, core.clock);
    expect(b.list()).toEqual([pairing]);
    expect(b.byToken(token)?.profile).toBe("Profile 1");
    expect(b.pinned()).toBe(pairing.id);
    expect(b.autoAccepting()).toBe(true);
    await core.close();
  });

  it("a pairing survives a zero-filled kv file via .bak", async () => {
    const core = await testCore();
    const a = new Pairings(core.kv, core.clock);
    const { pairing, token } = a.add({ browser: CHROME });
    await a.flush();
    a.pin(pairing.id);   // a second save of the same namespace set: the first becomes .bak
    a.add({ browser: EDGE });
    await a.flush();
    const file = join(core.paths.state, "kv", "extension.pairings.json");
    expect(readdirSync(join(core.paths.state, "kv"))).toContain("extension.pairings.json.bak");
    writeFileSync(file, Buffer.alloc(200));   // a crash left zeros
    const home = core.paths, masterKey = { kind: "env" as const, load: async () => Buffer.alloc(32, 7), create: async () => Buffer.alloc(32, 7) };
    await core.close();
    const again = await testCore({ home, masterKey });
    const b = new Pairings(again.kv, again.clock);
    expect(b.byToken(token)?.id).toBe(pairing.id);   // no re-accept after the crash
    expect(again.repairs.list().some((r) => r.file === file && r.kind === "restored")).toBe(true);
    await again.close();
  });

  it("ignores a stored value that is not a list of pairings", async () => {
    const kv = memoryKv();
    kv.data.set("extension.pairings/all", JSON.stringify([{ id: "x" }, "junk", { id: "y", name: "Chrome 1", browser: { name: "chrome", version: "1" }, created: 1, last_seen: 1, token_hash: "nothex" }]));
    kv.data.set("extension.pinned/all", "x");
    const pairings = new Pairings(kv, fakeClock());
    expect(pairings.list()).toEqual([]);
    expect(pairings.pinned()).toBeUndefined();
  });

  it("opens the auto-accept window for 10 minutes", () => {
    const clock = fakeClock();
    const pairings = new Pairings(memoryKv(), clock);
    expect(AUTO_ACCEPT_MS).toBe(600_000);
    expect(pairings.autoAccepting()).toBe(false);
    pairings.openAutoAccept();
    clock.advance(AUTO_ACCEPT_MS - 1);
    expect(pairings.autoAccepting()).toBe(true);
    clock.advance(1);
    expect(pairings.autoAccepting()).toBe(false);
    pairings.openAutoAccept(1000);
    expect(pairings.autoAccepting()).toBe(true);
  });

  it("moves last_seen in memory and writes it at most once a minute", async () => {
    const clock = fakeClock();
    const kv = memoryKv();
    const pairings = new Pairings(kv, clock);
    const { pairing } = pairings.add({ browser: CHROME });
    await pairings.flush();
    const writes = kv.writes.length;
    clock.advance(1000);
    pairings.touch(pairing.id);
    await settle();
    expect(pairings.get(pairing.id)?.last_seen).toBe(clock.now());
    expect(kv.writes.length).toBe(writes);   // within a minute of the last write: memory only
    clock.advance(SEEN_WRITE_MS);
    pairings.touch(pairing.id);
    await settle();
    expect(kv.writes.length).toBe(writes + 1);
    expect(JSON.parse(kv.data.get("extension.pairings/all")!)[0].last_seen).toBe(clock.now());
    clock.advance(1000);
    pairings.touch(pairing.id);
    await pairings.flush();   // flush writes what only moved in memory
    expect(kv.writes.length).toBe(writes + 2);
    expect(JSON.parse(kv.data.get("extension.pairings/all")!)[0].last_seen).toBe(clock.now());
  });

  it("sets a profile, pins, removes and clears", async () => {
    const kv = memoryKv();
    const removed: string[][] = [];
    const pairings = new Pairings(kv, fakeClock(), { onRemoved: (ids) => removed.push(ids) });
    const a = pairings.add({ browser: CHROME }).pairing;
    const b = pairings.add({ browser: EDGE }).pairing;
    expect(pairings.setProfile(a.id, "Default")).toBe(true);
    expect(pairings.get(a.id)?.profile).toBe("Default");
    expect(pairings.setProfile("nope", "Default")).toBe(false);

    expect(pairings.pin(b.id)).toBe(true);
    expect(pairings.pinned()).toBe(b.id);
    expect(pairings.pin("nope")).toBe(false);
    expect(pairings.pinned()).toBe(b.id);
    expect(pairings.remove(b.id)).toBe(true);   // removing the pinned pairing unpins it
    expect(pairings.pinned()).toBeUndefined();
    expect(pairings.remove(b.id)).toBe(false);
    expect(removed).toEqual([[b.id]]);
    pairings.pin(a.id);
    pairings.pin(undefined);
    expect(pairings.pinned()).toBeUndefined();

    pairings.add({ browser: EDGE });
    pairings.pin(a.id);
    pairings.clear();
    await pairings.flush();
    expect(pairings.list()).toEqual([]);
    expect(pairings.pinned()).toBeUndefined();
    expect(removed).toHaveLength(2);
    expect(removed[1]).toHaveLength(2);
    expect(JSON.parse(kv.data.get("extension.pairings/all")!)).toEqual([]);
    expect(kv.data.has("extension.pinned/all")).toBe(false);
  });

  it("keeps working in memory when the kv refuses writes, and says so", async () => {
    const kv = memoryKv();
    kv.fail = true;
    const errors: string[] = [];
    const pairings = new Pairings(kv, fakeClock(), { onError: (m) => errors.push(m) });
    const { token } = pairings.add({ browser: CHROME });
    await pairings.flush();
    expect(pairings.byToken(token)).toBeDefined();
    expect(errors.join("\n")).toMatch(/could not save the extension pairings \(the vault is locked\)/);
  });
});
