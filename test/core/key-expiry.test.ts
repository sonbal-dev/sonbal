import { describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";
import { planEnvImport } from "../../src/core/env-import.js";
import { keyExpiry, KEY_EXPIRES } from "../../src/core/key-expiry.js";
import { GET, testCore } from "../helpers/test-core.js";
import { ECHO, FRED_EXAMPLE } from "../helpers/fixtures.js";

// 2026-12-12 09:00 in Korea (00:00 UTC).
const NOW = Date.UTC(2026, 11, 12, 0, 0, 0);
const clock = { now: () => NOW, sleep: async () => {} };
const KST = `timezone: Asia/Seoul\n`;

describe("API key expiry", () => {
  it("adds an optional, non-secret key_expires field to a definition that has a secret credential", () => {
    const { def } = parseConnector(FRED_EXAMPLE, "fred");
    expect(def!.credentials![KEY_EXPIRES]).toMatchObject({ secret: false, required: false });
    expect(def!.credentials![KEY_EXPIRES]!.env).toEqual(["FRED_KEY_EXPIRES"]);
    const open = parseConnector(`sonbal: 1\nid: open\nkind: http\nhosts: { default: https://example.com }\n`, "open");
    expect(open.def!.credentials?.[KEY_EXPIRES]).toBeUndefined();
  });

  it("refuses a key_expires that is not a real YYYY-MM-DD date", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, clock });
    for (const bad of ["2026-13-01", "2026/12/31", "next year", "2026-02-30"]) {
      await expect(core.vault.set("echo", "default", KEY_EXPIRES, bad, { source: "tool", secret: false })).rejects.toThrow(/YYYY-MM-DD/);
    }
    await core.vault.set("echo", "default", KEY_EXPIRES, "2027-12-11", { source: "tool", secret: false });
    expect(keyExpiry(core, "echo")).toMatchObject({ date: "2027-12-11", days_left: 364, state: "ok" });
  });

  it("warns from 14 days before the date (policy.key_expiry_warn_days) and says when it has passed", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, clock, config: KST, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    const at = async (date: string) => {
      await core.vault.set("echo", "default", KEY_EXPIRES, date, { source: "tool", secret: false });
      return keyExpiry(core, "echo");
    };
    expect((await at("2026-12-27"))!.state).toBe("ok");          // 15 days left
    expect(await at("2026-12-26")).toMatchObject({ state: "soon", days_left: 14 });
    expect(await at("2026-12-12")).toMatchObject({ state: "soon", days_left: 0 });   // valid through the day
    expect(await at("2026-12-11")).toMatchObject({ state: "expired", days_left: -1 });

    // The answer of a call carries it while it is soon or expired, and still sends the request.
    const env = await core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env.ok).toBe(true);
    expect(env.key_expiry).toMatchObject({ date: "2026-12-11", state: "expired" });
    expect(String((env.key_expiry as { message: string }).message)).toMatch(/expired on 2026-12-11/);
    await core.vault.set("echo", "default", KEY_EXPIRES, "2027-06-01", { source: "tool", secret: false });
    expect((await core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items", params: { n: "2" } }, GET)).key_expiry).toBeUndefined();

    const custom = await testCore({ user: { "echo.yaml": ECHO }, clock, config: `${KST}policy:\n  key_expiry_warn_days: 30\n` });
    await custom.vault.set("echo", "default", KEY_EXPIRES, "2027-01-10", { source: "tool", secret: false });
    expect(keyExpiry(custom, "echo")!.state).toBe("soon");
  });

  it("keeps one date per profile and never lends the default profile's date to another", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, clock });
    await core.vault.set("echo", "default", KEY_EXPIRES, "2027-01-01", { source: "tool", secret: false });
    expect(keyExpiry(core, "echo", "other")).toBeUndefined();
    await core.vault.set("echo", "other", KEY_EXPIRES, "2026-12-20", { source: "tool", secret: false });
    expect(keyExpiry(core, "echo", "other")).toMatchObject({ state: "soon", days_left: 8 });
  });

  it("an env file line FRED_KEY_EXPIRES maps to the key_expires field (secret import)", () => {
    const { def } = parseConnector(FRED_EXAMPLE, "fred");
    const plan = planEnvImport([def!], [["FRED_KEY_EXPIRES", "2027-03-31"]]);
    expect(plan.set.map((x) => `${x.connector}.${x.profile}.${x.field}`)).toEqual(["fred.default.key_expires"]);
  });
});
