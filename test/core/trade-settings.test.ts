import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { ConfigStore } from "../../src/core/config.js";
import { KvStore } from "../../src/core/kv.js";
import { Redactor } from "../../src/core/redact.js";
import { DEFAULT_TRADE_SETTINGS, TradeSettingsStore, parseTradeSettings, type TradeSettings } from "../../src/core/trade-settings.js";
import type { TradeDescription } from "../../src/core/trade-describe.js";
import { Vault } from "../../src/core/vault.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

async function setup(tz = "UTC", locked = false) {
  const p = tmpHome(), clock = fakeClock(Date.UTC(2026, 10, 18, 12, 0, 0)), r = new Redactor(), k = randomBytes(32);
  let vault = await Vault.open(p, { kind: "env", load: async () => k, create: async () => k }, r, clock);
  if (locked) {
    await vault.kvSet("x", "y", "fakeValue123456");
    const bad = randomBytes(32);
    vault = await Vault.open(p, { kind: "env", load: async () => bad, create: async () => bad }, r, clock);
  }
  let zone = tz;
  const store = new TradeSettingsStore(vault, clock, () => zone);
  return { store, vault, p, clock, setZone: (z: string) => { zone = z; } };
}
const auto = (o: Partial<TradeSettings> = {}): TradeSettings => ({ ...DEFAULT_TRADE_SETTINGS, approval: "auto", order_limits: { USDT: 100 }, ...o });
const order = (value: number | undefined, currency = "USDT"): TradeDescription =>
  ({ kind: "order", summary: "buy", ...(value === undefined ? {} : { amount: { currency, value } }) });

describe("trade settings", () => {
  it("defaults to confirm and never auto-approves", async () => {
    const { store } = await setup();
    expect(store.get()).toEqual({ approval: "confirm", order_limits: {}, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session" });
    expect(store.autoDecision(order(1))).toMatchObject({ auto: false });
    expect(store.autoDecision({ kind: "cancel", summary: "c" })).toMatchObject({ auto: false });
  });

  it("auto approves an order within the currency limit and counts it", async () => {
    const { store } = await setup();
    await store.set(auto({ daily_max: 2 }));
    expect(store.autoDecision(order(50))).toEqual({ auto: true });
    expect(store.autoDecision(order(100))).toEqual({ auto: true });
    const over = store.autoDecision(order(100.5));
    expect(over).toMatchObject({ auto: false });
    expect((over as { reason: string }).reason).toContain("order_limits");
    await store.countAuto(); await store.countAuto();
    const full = store.autoDecision(order(1));
    expect(full).toMatchObject({ auto: false });
    expect((full as { reason: string }).reason).toContain("daily");
  });

  it("auto never approves an order without an amount, without that currency's limit, or over the daily count", async () => {
    const { store } = await setup();
    await store.set(auto({ daily_max: 1 }));
    expect((store.autoDecision(order(undefined)) as { reason: string }).reason).toContain("amount");
    expect((store.autoDecision(order(5, "KRW")) as { reason: string }).reason).toContain("KRW");
    expect(store.autoDecision(order(5, "usdt"))).toEqual({ auto: true }); // case-insensitive currency
    await store.countAuto();
    expect(store.autoDecision(order(5))).toMatchObject({ auto: false });
    await store.set(auto({ daily_max: 0 }));
    expect(store.autoDecision({ kind: "cancel", summary: "c" })).toMatchObject({ auto: false });
  });

  it("the daily count follows the configured time zone and resets on the local date", async () => {
    const { store, clock, setZone } = await setup("Asia/Seoul");
    clock.advance(2 * 3600_000); // 14:00 UTC = 23:00 KST on 2026-11-18
    await store.set(auto({ daily_max: 1 }));
    await store.countAuto();
    expect(store.autoDecision(order(1))).toMatchObject({ auto: false });
    clock.advance(2 * 3600_000); // 16:00 UTC (still Nov 18 in UTC) = 01:00 KST on Nov 19
    expect(store.autoDecision(order(1))).toEqual({ auto: true });
    setZone("UTC"); // in UTC it is still Nov 18, the day the count was made
    expect(store.autoDecision(order(1))).toMatchObject({ auto: false });
  });

  it("cancels are auto under auto; transfers only with a transfer limit", async () => {
    const { store } = await setup();
    await store.set(auto());
    expect(store.autoDecision({ kind: "cancel", summary: "c" })).toEqual({ auto: true });
    const t: TradeDescription = { kind: "transfer", summary: "t", amount: { currency: "USDT", value: 10 } };
    expect(store.autoDecision(t)).toMatchObject({ auto: false }); // order limit does not apply
    expect(store.autoDecision({ ...t, kind: "withdraw" })).toMatchObject({ auto: false });
    await store.set(auto({ transfer_limits: { USDT: 10 } }));
    expect(store.autoDecision(t)).toEqual({ auto: true });
    expect(store.autoDecision({ ...t, kind: "withdraw", amount: { currency: "USDT", value: 11 } })).toMatchObject({ auto: false });
    expect(store.autoDecision({ kind: "other", summary: "o" })).toMatchObject({ auto: false });
  });

  it("deny and confirm never auto-approve", async () => {
    const { store } = await setup();
    for (const approval of ["deny", "confirm"] as const) {
      await store.set(auto({ approval }));
      expect(store.autoDecision(order(1))).toMatchObject({ auto: false });
    }
  });

  it("settings live in the vault: a locked vault refuses with vault_locked and config.yaml cannot change them", async () => {
    const { store, p } = await setup("UTC", true);
    expect(() => store.get()).toThrowError(expect.objectContaining({ cause: "vault_locked" }));
    await expect(store.set(auto())).rejects.toMatchObject({ cause: "vault_locked" });
    await expect(store.countAuto()).rejects.toMatchObject({ cause: "vault_locked" });
    expect(() => store.autoDecision(order(1))).toThrowError(expect.objectContaining({ cause: "vault_locked" }));
    await expect(store.tryConsumeAuto(order(1))).rejects.toMatchObject({ cause: "vault_locked" });

    const u = await setup();
    await u.store.set(auto({ order_limits: { USDT: 7777 } }));
    expect(u.store.get().order_limits).toEqual({ USDT: 7777 });
    // encrypted at rest: neither the value nor the namespace appears in any file under the home
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
    for (const f of walk(u.p.vault)) expect(readFileSync(f, "utf8")).not.toContain("7777");
    expect(existsSync(u.p.state) ? walk(u.p.state).map((f) => readFileSync(f, "utf8")).join("") : "").not.toContain("7777");
    // config.yaml cannot change them: a trades section is only an unknown-key warning
    const cfgFile = join(u.p.home, "config.yaml");
    writeFileSync(cfgFile, "trades:\n  approval: deny\n");
    const cfg = new ConfigStore(cfgFile);
    expect(cfg.errors().some((e) => e.severity === "warning" && e.message.includes("trades"))).toBe(true);
    expect(u.store.get().approval).toBe("auto");
    // it is not a connector credential
    expect(u.vault.kvGet("_internal.trade-approval", "settings")).toBeDefined();
  });

  it("settings survive reopening the vault", async () => {
    const { store, vault } = await setup();
    await store.set(auto({ expiry_s: 600 }));
    const again = new TradeSettingsStore(vault, fakeClock(), () => "UTC");
    expect(again.get()).toMatchObject({ approval: "auto", expiry_s: 600 });
  });

  it("set rejects unknown approval values, negative limits and expiry outside 60..3600", async () => {
    const { store } = await setup();
    const rej = (s: unknown) => expect(store.set(s as TradeSettings)).rejects.toMatchObject({ cause: "bad_request" });
    await rej({ ...DEFAULT_TRADE_SETTINGS, approval: "yes" });
    await rej({ ...DEFAULT_TRADE_SETTINGS, order_limits: { USDT: -1 } });
    await rej({ ...DEFAULT_TRADE_SETTINGS, transfer_limits: { USDT: Number.NaN } });
    await rej({ ...DEFAULT_TRADE_SETTINGS, expiry_s: 59 });
    await rej({ ...DEFAULT_TRADE_SETTINGS, expiry_s: 3601 });
    await rej({ ...DEFAULT_TRADE_SETTINGS, daily_max: -1 });
    await rej({ ...DEFAULT_TRADE_SETTINGS, extra: 1 });
    expect(store.get()).toEqual(DEFAULT_TRADE_SETTINGS); // nothing was stored
    await store.set({ ...DEFAULT_TRADE_SETTINGS, expiry_s: 60 });
    await store.set({ ...DEFAULT_TRADE_SETTINGS, expiry_s: 3600 });
  });
});

describe("trade settings: fix round 1", () => {
  it("tryConsumeAuto is atomic: two parallel calls with daily_max 1 give exactly one auto", async () => {
    const { store } = await setup();
    await store.set(auto({ daily_max: 1 }));
    const r = await Promise.all([store.tryConsumeAuto(order(1)), store.tryConsumeAuto(order(2))]);
    expect(r.filter((x) => x.auto)).toHaveLength(1);
    expect(r.filter((x) => !x.auto)).toHaveLength(1);
    expect(store.autoDecision(order(1))).toMatchObject({ auto: false }); // preview does not consume, count is 1
  });
  it("autoDecision is a pure preview", async () => {
    const { store } = await setup();
    await store.set(auto({ daily_max: 1 }));
    for (let i = 0; i < 3; i++) expect(store.autoDecision(order(1))).toEqual({ auto: true });
  });
  it("non-finite, zero or negative amounts are never auto; estimated amounts are auto and flagged", async () => {
    const { store } = await setup();
    await store.set(auto());
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, -5, 0]) expect(store.autoDecision(order(v))).toMatchObject({ auto: false });
    const est: TradeDescription = { kind: "order", summary: "m", amount: { currency: "USDT", value: 40, estimated: true } };
    expect(store.autoDecision(est)).toEqual({ auto: true, estimated: true });
    expect(await store.tryConsumeAuto(est)).toEqual({ auto: true, estimated: true });
    expect(store.autoDecision({ ...est, amount: { currency: "USDT", value: 400, estimated: true } })).toMatchObject({ auto: false });
  });
  it("a damaged record fails visibly instead of falling back to confirm, and set repairs it", async () => {
    const { store, vault } = await setup();
    await vault.kvSet("_internal.trade-approval", "settings", "{not json");
    expect(() => store.get()).toThrowError(expect.objectContaining({ cause: "plugin_error", message: expect.stringContaining("save them again") }));
    expect(() => store.autoDecision(order(1))).toThrow();
    await store.set({ ...DEFAULT_TRADE_SETTINGS, approval: "deny" });
    expect(store.get().approval).toBe("deny");
  });
  it("a record that parses but holds a bad value fails visibly too", async () => {
    const { store, vault } = await setup();
    await vault.kvSet("_internal.trade-approval", "settings", JSON.stringify({ ...DEFAULT_TRADE_SETTINGS, daily_max: -1 }));
    expect(() => store.get()).toThrowError(expect.objectContaining({ cause: "plugin_error", message: expect.stringContaining("save them again") }));
    expect(() => store.autoDecision(order(1))).toThrow();
  });
  it("a limit of 0 never auto-approves; an amount equal to the transfer limit does", async () => {
    const { store } = await setup();
    await store.set(auto({ order_limits: { USDT: 0 }, transfer_limits: { USDT: 25 } }));
    expect(store.autoDecision(order(1))).toMatchObject({ auto: false });
    const t: TradeDescription = { kind: "transfer", summary: "t", amount: { currency: "USDT", value: 25 } };
    expect(store.autoDecision(t)).toEqual({ auto: true });
  });
  it("internal entries are not redaction patterns", async () => {
    const p = tmpHome(), clock = fakeClock(), r = new Redactor(), k = randomBytes(32);
    const vault = await Vault.open(p, { kind: "env", load: async () => k, create: async () => k }, r, clock);
    const store = new TradeSettingsStore(vault, clock, () => "UTC");
    await store.set(auto()); await store.countAuto();
    expect(r.has(JSON.stringify(auto()))).toBe(false);
    expect(r.redact(JSON.stringify(auto()))).toBe(JSON.stringify(auto()));
  });
  it("connectors cannot reach the internal namespace through KvStore (get, set, delete)", async () => {
    const { store, vault, p, clock } = await setup();
    await store.set(auto({ order_limits: { USDT: 4242 } }));
    const kv = new KvStore(p, vault, clock);
    for (const ns of ["_internal.trade-approval", "_internal", "_x"]) {
      expect(() => kv.get(ns, "settings")).toThrowError(expect.objectContaining({ cause: "bad_request" }));
      await expect(kv.set(ns, "settings", "x")).rejects.toMatchObject({ cause: "bad_request" });
      await expect(kv.set(ns, "settings", "x", { secret: true })).rejects.toMatchObject({ cause: "bad_request" });
      await expect(kv.delete(ns, "settings")).rejects.toMatchObject({ cause: "bad_request" });
    }
    expect(store.get().order_limits).toEqual({ USDT: 4242 });
  });
});

describe("trade settings: chat_approval", () => {
  const base = { approval: "confirm", order_limits: {}, transfer_limits: {}, daily_max: 20, expiry_s: 300 };

  it("a stored object without chat_approval parses to any_session", async () => {
    const { store, vault } = await setup();
    await vault.kvSet("_internal.trade-approval", "settings", JSON.stringify(base));
    expect(store.get().chat_approval).toBe("any_session");
    expect(parseTradeSettings(base).chat_approval).toBe("any_session");
  });

  it("accepts local_only and keeps it through a save", async () => {
    const { store } = await setup();
    await store.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    expect(store.get().chat_approval).toBe("local_only");
  });

  it("rejects any other value with bad_request", () => {
    for (const v of ["remote_only", "", null, true, 1]) {
      expect(() => parseTradeSettings({ ...base, chat_approval: v })).toThrow(expect.objectContaining({ cause: "bad_request" }));
    }
  });
});
