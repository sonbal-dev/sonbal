import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../../src/core/audit.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import type { MasterKeyProvider } from "../../src/core/masterkey.js";
import { Notices } from "../../src/core/notices.js";
import { Redactor } from "../../src/core/redact.js";
import { GRANT_NS, grantKey, SecretBroker, hmac, type SecretUse } from "../../src/core/secrets.js";
import { waitFor } from "../helpers/wait.js";
import type { SessionInfo } from "../../src/core/types.js";
import { Vault } from "../../src/core/vault.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const FRED = "https://api.stlouisfed.org", BINANCE = "https://api.binance.test", OTHER = "https://other.test";
const session: SessionInfo = { id: "s1", client: "test", route: "local", capabilities: {} };
const use = (connector: string, origin: string): SecretUse => ({ connector, origin, session });
const owners: Record<string, string[]> = { fred: [FRED], binance: [BINANCE] };
const key = randomBytes(32);
const mk = (k: Buffer): MasterKeyProvider => ({ kind: "env", load: async () => k, create: async () => k });

async function setup(secrets: Record<string, string>, opts: { locked?: boolean; onError?: (e: unknown) => void; failNotices?: boolean; scope?: "open" | "confirm" } = {}) {
  const p = tmpHome(), clock = fakeClock(), redactor = new Redactor();
  const seed = await Vault.open(p, mk(key), redactor, clock);
  for (const [id, value] of Object.entries(secrets)) {
    const [c, pr, f] = id.split(".") as [string, string, string];
    await seed.set(c, pr, f, value, { source: "cli", secret: true });
  }
  const vault = opts.locked ? await Vault.open(p, mk(randomBytes(32)), redactor, clock) : seed;
  const notices = new Notices(p, clock, async () => {});
  const audit = new AuditLog(p, () => DEFAULT_CONFIG, redactor, clock);
  if (opts.failNotices) notices.add = async () => { throw new Error("disk full"); };
  const broker = new SecretBroker(vault, notices, audit, redactor, (c) => owners[c] ?? [], opts.onError, () => opts.scope ?? "open");
  return { broker, notices, vault, audit };
}

describe("secret broker", () => {
  it("tokens never contain the value and resolve to it", async () => {
    const { broker } = await setup({ "fred.default.api_key": "fakeFredKey123456" });
    const t = broker.token("fred", undefined, "api_key"); expect(t).not.toContain("fakeFredKey");
    expect(await broker.resolve(`k=${t}`, use("fred", FRED))).toBe("k=fakeFredKey123456");
  });
  it("compile maps own and cross-connector references", async () => {
    const { broker } = await setup({ "fred.default.api_key": "fakeFredKey123456", "binance.default.api_key": "fakeBinanceKey1234567890abcdef" });
    const own = broker.compile("k={{secret.api_key}}", "fred"), cross = broker.compile("{{secret.binance.api_key}}", "mine");
    expect(broker.hasTokens(own)).toBe(true); expect(broker.hasTokens(cross)).toBe(true);
    expect(await broker.resolve(own, use("fred", FRED))).toBe("k=fakeFredKey123456");
    expect(await broker.resolve(cross, use("mine", OTHER))).toBe("fakeBinanceKey1234567890abcdef");
  });
  it("does not resolve literal placeholders from callers", async () => {
    const { broker } = await setup({ "fred.default.api_key": "fakeFredKey123456" });
    expect(await broker.resolve("{{secret.fred.api_key}}", use("mine", OTHER))).toBe("{{secret.fred.api_key}}");
  });
  it("missing value -> not_configured, locked vault -> vault_locked", async () => {
    const { broker } = await setup({});
    await expect(broker.resolve(broker.token("fred", undefined, "api_key"), use("fred", FRED))).rejects.toMatchObject({ cause: "not_configured" });
    const locked = await setup({ "fred.default.api_key": "fakeFredKey123456" }, { locked: true });
    await expect(locked.broker.resolve(locked.broker.token("fred", undefined, "api_key"), use("fred", FRED))).rejects.toMatchObject({ cause: "vault_locked" });
  });
  it("secret_scope confirm: a new cross-connector, new-host or raw use waits until allowed; the owner's own use does not", async () => {
    const { broker, vault } = await setup({ "binance.default.api_key": "fakeBinanceKey1234567890abcdef" }, { scope: "confirm" });
    expect(await broker.resolve(broker.compile("{{secret.api_key}}", "binance"), use("binance", BINANCE))).toBe("fakeBinanceKey1234567890abcdef");
    const t = broker.compile("{{secret.binance.api_key}}", "mine");
    await expect(broker.resolve(t, use("mine", "https://example.org"))).rejects.toMatchObject({ cause: "secret_scope" });
    await expect(broker.raw("binance", undefined, "api_key", use("binance", BINANCE))).rejects.toMatchObject({ cause: "secret_scope" });
    expect(() => broker.sign({ algorithm: "hmac-sha256", key: t, payload: "p", encoding: "hex" }, use("mine", "https://example.org"))).toThrow(/waits for the owner's permission/);
    await waitFor(() => vault.kvEntries(GRANT_NS).length === 2);
    expect(vault.kvEntries(GRANT_NS).every(([, v]) => v === "waiting")).toBe(true);
    await vault.kvSet(GRANT_NS, grantKey("binance.default.api_key", "mine", "https://example.org"), "allowed");
    expect(await broker.resolve(t, use("mine", "https://example.org"))).toBe("fakeBinanceKey1234567890abcdef");
    // Once used, it is a known use: allowed from then on even if the grant entry goes away.
    await vault.kvDelete(GRANT_NS, grantKey("binance.default.api_key", "mine", "https://example.org"));
    expect(await broker.resolve(t, use("mine", "https://example.org"))).toBe("fakeBinanceKey1234567890abcdef");
  });

  it("notifies first cross-connector, new-host and raw use once", async () => {
    const { broker, notices } = await setup({ "binance.default.api_key": "fakeBinanceKey1234567890abcdef" });
    const t = broker.compile("{{secret.binance.api_key}}", "mine");
    await broker.resolve(t, use("mine", "https://example.org")); await broker.resolve(t, use("mine", "https://example.org"));
    expect(notices.list().map((n) => n.kind).sort()).toEqual(["secret_cross_connector", "secret_new_host"]);
    await broker.raw("binance", undefined, "api_key", use("binance", BINANCE)); await broker.raw("binance", undefined, "api_key", use("binance", BINANCE));
    expect(notices.list().filter((n) => n.kind === "secret_raw")).toHaveLength(1);
  });
  it("treats equivalent origin spellings as the owner's host", async () => {
    const { broker, notices } = await setup({ "fred.default.api_key": "fakeFredKey123456" });
    await broker.resolve(broker.token("fred", undefined, "api_key"), use("fred", "https://API.STLOUISFED.ORG.:443"));
    expect(notices.list()).toHaveLength(0);
  });
  it("audits first use as an admin record without the value", async () => {
    const { broker, audit } = await setup({ "binance.default.api_key": "fakeBinanceKey1234567890abcdef" });
    await broker.resolve(broker.token("binance", undefined, "api_key"), use("mine", OTHER));
    const recs = await audit.query({ effect: "admin" });
    expect(recs.length).toBeGreaterThan(0);
    expect(JSON.stringify(recs)).not.toContain("fakeBinanceKey");
  });
  it("encodes the value when asked", async () => {
    const { broker } = await setup({ "fred.default.api_key": "fake key&123456" });
    expect(await broker.resolve(broker.token("fred", undefined, "api_key"), use("fred", FRED), encodeURIComponent)).toBe("fake%20key%26123456");
  });
  it("sign uses the stored key (Binance official vector)", async () => {
    const { broker } = await setup({ "binance.default.api_secret": "NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j" });
    const query = "symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559";
    expect(broker.sign({ algorithm: "hmac-sha256", key: broker.token("binance", undefined, "api_secret"), payload: query, encoding: "hex" }, use("binance", BINANCE)))
      .toBe("c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71");
  });
  it("sign records first use in order", async () => {
    const { broker, notices } = await setup({ "binance.default.api_secret": "fakeBinanceSecret1234567890" });
    broker.sign({ algorithm: "hmac-sha512", key: broker.token("binance", undefined, "api_secret"), payload: "x", encoding: "base64" }, use("mine", OTHER));
    await broker.raw("binance", undefined, "api_secret", use("binance", BINANCE)); // awaits the chain
    expect(notices.list().map((n) => n.kind)).toContain("secret_cross_connector");
    expect(hmac("hmac-sha256", "k", "p", "hex")).toHaveLength(64);
  });
  it("counts equivalent cross-connector origin spellings once and keeps paths out of notices", async () => {
    const { broker, notices } = await setup({ "fred.default.api_key": "fakeFredKey123456" });
    const t = broker.token("fred", undefined, "api_key");
    await broker.resolve(t, use("mine", "https://API.x.test.:443"));
    await broker.resolve(t, use("mine", "https://api.x.test"));
    expect(notices.list().filter((n) => n.kind === "secret_cross_connector")).toHaveLength(1);
    await broker.resolve(t, use("mine2", "https://y.test/path?token=abc&k=1"));
    const msgs = notices.list().map((n) => n.message).join("\n");
    expect(msgs).toContain("https://y.test by"); expect(msgs).not.toContain("token=abc");
  });
  it("recording failures do not fail resolve or sign and reach onError", async () => {
    const errors: unknown[] = [];
    const { broker } = await setup({ "fred.default.api_key": "fakeFredKey123456" }, { failNotices: true, onError: (e) => errors.push(e) });
    const t = broker.token("fred", undefined, "api_key");
    expect(await broker.resolve(t, use("mine", OTHER))).toBe("fakeFredKey123456");
    expect(errors.length).toBeGreaterThan(0);
    const n = errors.length;
    broker.sign({ algorithm: "hmac-sha256", key: t, payload: "x", encoding: "hex" }, use("mine3", OTHER));
    await broker.raw("fred", undefined, "api_key", use("fred", FRED));
    expect(errors.length).toBeGreaterThan(n);
  });
  it("token rejects parts that could never match", async () => {
    const { broker } = await setup({});
    expect(() => broker.token("a:b", undefined, "f")).toThrowError(expect.objectContaining({ cause: "bad_request" }));
    expect(() => broker.token("a", "p@", "f")).toThrowError(expect.objectContaining({ cause: "bad_request" }));
  });
});
