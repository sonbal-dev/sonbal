import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, UpdateCheck } from "../../src/core/updates.js";

const DAY = 86_400_000;
function make(o: { now?: () => number; enabled?: boolean; latest?: string; fail?: boolean; older?: Array<{ name: string; version: string }> } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), "upd-")), "update-check.json");
  let fetched = 0;
  let now = o.now ?? (() => Date.UTC(2026, 11, 21, 3));
  const mk = () => new UpdateCheck({
    file, now: () => now(), current: "0.1.12", enabled: () => o.enabled ?? true, log: { warn: () => {} },
    fetchLatest: async () => { fetched++; if (o.fail) throw new Error("offline"); return { version: o.latest ?? "0.1.13", url: "https://example.test/r" }; },
    ...(o.older ? { olderPcs: () => o.older! } : {}),
  });
  return { mk, fetched: () => fetched, setNow: (f: () => number) => { now = f; } };
}

describe("compareVersions", () => {
  it("compares three numbers", () => {
    expect(compareVersions("0.1.13", "0.1.12")).toBe(1);
    expect(compareVersions("0.1.9", "0.1.12")).toBe(-1);
    expect(compareVersions("v0.2.0", "0.2.0")).toBe(0);
  });
});

describe("UpdateCheck", () => {
  it("asks once a day, only when used, and not again after a restart the same day", async () => {
    const t = make();
    const u = t.mk();
    expect(t.fetched()).toBe(0);           // nothing until a call
    await u.touch();
    await u.touch();
    expect(t.fetched()).toBe(1);
    await t.mk().touch();                  // a restart: the day's check is on disk
    expect(t.fetched()).toBe(1);
    t.setNow(() => Date.UTC(2026, 11, 21, 3) + DAY);
    await t.mk().touch();
    expect(t.fetched()).toBe(2);
  });

  it("does not ask when turned off, and a failure waits for the next day", async () => {
    const off = make({ enabled: false });
    await off.mk().touch();
    expect(off.fetched()).toBe(0);
    const bad = make({ fail: true });
    const u = bad.mk();
    await u.touch(); await u.touch();
    expect(bad.fetched()).toBe(1);
    expect(u.info().latest).toBeUndefined();
  });

  it("waits on the admin page until the update, and is new until it was seen", async () => {
    const t = make({}), u = t.mk();
    expect(u.waiting()).toBeUndefined();
    await u.touch();
    expect(u.waiting()).toMatchObject({ version: "0.1.13", current: "0.1.12", seen: false, url: expect.stringMatching(/^https:\/\/github\.com\//) });
    u.seen();
    expect(t.mk().waiting()).toMatchObject({ version: "0.1.13", seen: true });   // on disk
    const same = make({ latest: "0.1.12" }).mk();
    await same.touch();
    expect(same.waiting()).toBeUndefined();
  });

  it("hints once a day about a newer release and older PCs; nothing when up to date", async () => {
    const t = make({ older: [{ name: "Desk2", version: "0.1.9" }] });
    const u = t.mk();
    await u.touch();
    const h = u.hint();
    expect(h).toContain("0.1.13");
    expect(h).toContain("0.1.12");
    expect(h).toContain("Desk2 0.1.9");
    expect(u.hint()).toBeUndefined();
    expect(t.mk().hint()).toBeUndefined();   // the day's hint is on disk too
    expect(u.info()).toMatchObject({ current: "0.1.12", latest: "0.1.13", newer: true, older_pcs: [{ name: "Desk2", version: "0.1.9" }] });
    const same = make({ latest: "0.1.12" });
    const s = same.mk();
    await s.touch();
    expect(s.hint()).toBeUndefined();
    expect(s.info().newer).toBe(false);
  });
});
