import { describe, expect, it } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import { COOLDOWN_MS, Cooldowns } from "../../src/web/cooldown.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

describe("Cooldowns", () => {
  it("starts a 15-minute cooldown per renderer and host, counts down, and expires", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock });
    const c = new Cooldowns(core.kv, clock);
    expect(COOLDOWN_MS).toBe(15 * 60_000);
    expect(c.active("local", "example.test")).toBeUndefined();
    await c.start("local", "example.test");
    expect(c.active("local", "example.test")).toBe(COOLDOWN_MS);
    expect(c.active("local", "other.example.test")).toBeUndefined();   // per host
    expect(c.active("pc", "example.test")).toBeUndefined();            // per renderer
    expect(c.active("local", "EXAMPLE.test.")).toBe(COOLDOWN_MS);       // the same host, however written
    clock.advance(10 * 60_000);
    expect(c.active("local", "example.test")).toBe(5 * 60_000);
    clock.advance(5 * 60_000);
    expect(c.active("local", "example.test")).toBeUndefined();
    await core.close();
  });

  it("is kept in core.kv (a new instance sees it) and cleared on success", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock });
    await new Cooldowns(core.kv, clock).start("local", "example.test");
    const again = new Cooldowns(core.kv, clock);
    expect(again.active("local", "example.test")).toBe(COOLDOWN_MS);
    await again.clear("local", "example.test");
    expect(again.active("local", "example.test")).toBeUndefined();
    expect(new Cooldowns(core.kv, clock).active("local", "example.test")).toBeUndefined();
    await again.clear("local", "never-started.example.test");   // nothing to clear: no error
    expect(Cooldowns.shared(core.kv, clock)).toBe(Cooldowns.shared(core.kv, clock));
    await core.close();
  });

  it("drops the cooldowns that ended whenever it writes", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock });
    const c = new Cooldowns(core.kv, clock);
    await c.start("local", "a.example.test");
    clock.advance(COOLDOWN_MS + 1);
    await c.start("local", "b.example.test");
    expect(Object.keys(JSON.parse(core.kv.get("web.cooldown", "all")!))).toEqual(["local|b.example.test"]);
    await core.close();
  });

  it("holds in memory while the vault is locked (kv refuses writes), and never fails a read", async () => {
    const clock = fakeClock();
    // KvStore.set refuses with vault_locked while the vault is locked; get still reads.
    const locked = { get: () => undefined, set: async () => { throw new SonbalError("vault_locked", "The vault is locked: wrong key"); } };
    const errors: string[] = [];
    const c = new Cooldowns(locked, clock, (m) => errors.push(m));
    await c.start("local", "example.test");
    expect(errors[0]).toMatch(/could not record the bot-check cooldown of local on example\.test \(.*locked.*\); it holds in memory/i);
    expect(c.active("local", "example.test")).toBe(COOLDOWN_MS);
    await c.clear("local", "example.test");
    expect(c.active("local", "example.test")).toBeUndefined();

    const broken = new Cooldowns({ get: () => { throw new Error("disk gone"); }, set: async () => { throw new Error("disk full"); } }, clock, (m) => errors.push(m));
    await broken.start("local", "example.test");
    expect(broken.active("local", "example.test")).toBe(COOLDOWN_MS);
    expect(errors.some((m) => m.includes("disk full"))).toBe(true);
  });
});
