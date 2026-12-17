// Signed-in sites (design 6.3): registrable domains and the list kept in core.kv.
import { describe, expect, it } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import { LoginHosts, registrableDomain } from "../../src/web/login-hosts.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

describe("registrableDomain", () => {
  it("keeps the name under the public suffix: common TLDs, Korean, British, Japanese and Australian second levels", () => {
    expect(registrableDomain("nid.naver.com")).toBe("naver.com");
    expect(registrableDomain("www.gov.go.kr")).toBe("gov.go.kr");
    expect(registrableDomain("a.b.co.uk")).toBe("b.co.uk");
    expect(registrableDomain("shop.example.co.kr")).toBe("example.co.kr");
    expect(registrableDomain("x.y.example.com.au")).toBe("example.com.au");
    expect(registrableDomain("www.example.co.jp")).toBe("example.co.jp");
    expect(registrableDomain("accounts.google.com")).toBe("google.com");
  });

  it("a known second level under any two-letter country TLD, the regional .kr names and hosting platforms are suffixes", () => {
    expect(registrableDomain("www.example.com.co")).toBe("example.com.co");
    expect(registrableDomain("a.shop.or.jp")).toBe("shop.or.jp");
    expect(registrableDomain("www.city.seoul.kr")).toBe("city.seoul.kr");
    expect(registrableDomain("x.jeju.kr")).toBe("x.jeju.kr");
    expect(registrableDomain("app.my-project.web.app")).toBe("my-project.web.app");
    expect(registrableDomain("me.github.io")).toBe("me.github.io");
    expect(registrableDomain("d123.cloudfront.net")).toBe("d123.cloudfront.net");
    expect(registrableDomain("site.azurewebsites.net")).toBe("site.azurewebsites.net");
    // Not under a two-letter TLD: the last two labels.
    expect(registrableDomain("www.co.example.com")).toBe("example.com");
  });

  it("an unknown suffix falls back to the last two labels; cookie dots, case, IPs and single names are kept", () => {
    expect(registrableDomain("a.b.example.zz")).toBe("example.zz");
    expect(registrableDomain(".Login.Example.COM.")).toBe("example.com");
    expect(registrableDomain("127.0.0.1")).toBe("127.0.0.1");
    expect(registrableDomain("[::1]")).toBe("::1");
    expect(registrableDomain("localhost")).toBe("localhost");
    expect(registrableDomain("co.kr")).toBe("co.kr");
  });
});

describe("LoginHosts", () => {
  it("adds registrable domains once, matches their hosts, lists them and survives a restart; clear empties it", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock });
    const hosts = new LoginHosts(core.kv, clock);
    expect(await hosts.add(["naver.com", "gov.go.kr"], "local")).toEqual(["naver.com", "gov.go.kr"]);
    expect(await hosts.add(["naver.com"], "local")).toEqual([]);
    expect(hosts.has("nid.naver.com")).toBe(true);
    expect(hosts.has("NAVER.com.")).toBe(true);
    expect(hosts.has("www.gov.go.kr")).toBe(true);
    expect(hosts.has("go.kr")).toBe(false);
    expect(hosts.has("notnaver.com")).toBe(false);
    expect(hosts.list()).toEqual([
      { domain: "gov.go.kr", where: "local", at: new Date(clock.now()).toISOString() },
      { domain: "naver.com", where: "local", at: new Date(clock.now()).toISOString() },
    ]);
    // Another instance on the same store (a daemon restart) sees them.
    expect(new LoginHosts(core.kv, clock).has("m.naver.com")).toBe(true);
    expect(core.loginHosts.has("m.naver.com")).toBe(true);
    expect(await hosts.clear()).toBe(2);
    expect(hosts.list()).toEqual([]);
    expect(new LoginHosts(core.kv, clock).has("naver.com")).toBe(false);
    await core.close();
  });

  it("whereOf names the entry that matches (local or node:<id>), by the same suffix rule as has; onAdded hears local adds only", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock });
    const told: string[][] = [];
    const hosts = new LoginHosts(core.kv, clock, () => {}, (d) => told.push(d));
    await hosts.add(["naver.com"], "local");
    await hosts.add(["sub.example.co.kr", "other.org"], "node:abc");
    await hosts.add(["naver.com", "again.net"], "local");
    expect(hosts.whereOf("cafe.naver.com")).toBe("local");
    expect(hosts.whereOf("www.example.co.kr")).toBe("node:abc");
    expect(hosts.whereOf("notnaver.com")).toBeUndefined();
    expect(hosts.whereOf("co.kr")).toBeUndefined();
    expect(told).toEqual([["naver.com"], ["again.net"]]);
    await core.close();
  });

  it("reads the store once: has() after that is answered from memory, add and clear keep it current", async () => {
    let stored: string | undefined = JSON.stringify({ "naver.com": { where: "local", at: "2026-11-21T00:00:00.000Z" } });
    let gets = 0;
    const kv = {
      get: () => { gets++; return stored; },
      set: async (_ns: string, _k: string, v: string) => { stored = v; },
      delete: async () => { stored = undefined; },
    };
    const hosts = new LoginHosts(kv, fakeClock());
    for (let i = 0; i < 5; i++) expect(hosts.has("nid.naver.com")).toBe(true);
    await hosts.add(["example.com"], "local");
    expect(hosts.has("www.example.com")).toBe(true);
    expect(JSON.parse(stored!)).toHaveProperty("example.com");
    await hosts.clear();
    expect(hosts.has("naver.com")).toBe(false);
    expect(gets).toBe(1);
  });

  it("a domain given as a host is recorded as its registrable domain", async () => {
    const core = await testCore();
    const hosts = new LoginHosts(core.kv);
    expect(await hosts.add(["nid.naver.com", ".mail.naver.com"], "local")).toEqual(["naver.com"]);
    await core.close();
  });

  it("a locked vault keeps the list in memory until the daemon stops, and says why", async () => {
    // KvStore.set refuses with vault_locked while the vault is locked; get still reads.
    const locked = {
      get: () => undefined, set: async () => { throw new SonbalError("vault_locked", "The vault is locked: wrong key"); }, delete: async () => {},
    };
    const errors: string[] = [];
    const hosts = new LoginHosts(locked, fakeClock(), (m) => errors.push(m));
    expect(await hosts.add(["naver.com"], "local")).toEqual(["naver.com"]);
    expect(hosts.has("nid.naver.com")).toBe(true);
    expect(errors[0]).toMatch(/^could not record the signed-in sites \(.*locked.*\); they hold in memory until the daemon stops$/);
    expect(await hosts.clear()).toBe(1);
    expect(hosts.has("naver.com")).toBe(false);
  });
});
