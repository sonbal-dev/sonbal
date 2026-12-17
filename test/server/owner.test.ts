import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Logger } from "../../src/core/log.js";
import type { Paths } from "../../src/core/paths.js";
import { Redactor } from "../../src/core/redact.js";
import { CliError, serverCommands } from "../../src/daemon/cli-commands.js";
import { isHttps, loginPath, OwnerAccount, safeNext, setupCodeLine } from "../../src/server/owner.js";
import { setupNeededPage } from "../../src/server/login-pages.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";

const PASSWORD = "correct horse battery";
let clock: ReturnType<typeof fakeClock>;
let home: Paths;
let log: Logger;

const logText = (): string => {
  const f = join(home.logs, "daemon.log");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};

beforeEach(() => {
  clock = fakeClock();
  home = tmpHome();
  log = new Logger(join(home.logs, "daemon.log"), new Redactor());
});

async function withPassword(): Promise<OwnerAccount> {
  const o = new OwnerAccount(home, clock, log);
  await o.setPassword(o.newSetupCode(), PASSWORD);
  return o;
}

describe("OwnerAccount", () => {
  it("a setup code works once within 30 minutes and sets the password", async () => {
    const o = new OwnerAccount(home, clock, log);
    expect(o.hasPassword()).toBe(false);
    const code = o.newSetupCode();
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    await o.setPassword(code, PASSWORD);
    expect(o.hasPassword()).toBe(true);
    await expect(o.setPassword(code, "again")).rejects.toThrow(/setup code/);
    const late = o.newSetupCode();
    clock.advance(31 * 60_000);
    await expect(o.setPassword(late, "x".repeat(12))).rejects.toThrow(/expired/);
    expect((await o.verify(PASSWORD)).ok).toBe(true);
  });

  it("a setup code is accepted in lower case and with spaces or dashes; a newer code replaces the older one", async () => {
    const o = new OwnerAccount(home, clock, log);
    const first = o.newSetupCode();
    const second = o.newSetupCode();
    if (first !== second) await expect(o.setPassword(first, PASSWORD)).rejects.toThrow(/setup code/);
    const typed = `${second.slice(0, 4).toLowerCase()}-${second.slice(4)} `;
    await o.setPassword(typed, PASSWORD);
    expect(o.hasPassword()).toBe(true);
  });

  it("passwords shorter than 8 characters are refused", async () => {
    const o = new OwnerAccount(home, clock, log);
    const code = o.newSetupCode();
    await expect(o.setPassword(code, "sevench")).rejects.toThrow(/8 characters/);
    expect(o.hasPassword()).toBe(false);
    // the refused password did not use the code up
    await o.setPassword(code, "twelve chars");
    expect(o.hasPassword()).toBe(true);
  });

  it("stores only a scrypt hash with its parameters in state/server/owner.json, and never logs the password", async () => {
    await withPassword();
    const file = join(home.state, "server", "owner.json");
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(PASSWORD);
    const v = JSON.parse(raw);
    expect(Object.keys(v)).toEqual(["scrypt"]);
    expect(v.scrypt).toMatchObject({ N: 16384, r: 8, p: 1 });
    expect(typeof v.scrypt.salt).toBe("string");
    expect(typeof v.scrypt.hash).toBe("string");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    // a restart reads it back
    const again = new OwnerAccount(home, clock, log);
    expect(again.hasPassword()).toBe(true);
    expect((await again.verify(PASSWORD)).ok).toBe(true);
    expect((await again.verify("wrong password!")).ok).toBe(false);
    expect(logText()).not.toContain(PASSWORD);
  });

  it("an unreadable owner.json counts as no password and says so in the log", () => {
    const file = join(home.state, "server", "owner.json");
    new OwnerAccount(home, clock, log);   // creates nothing
    expect(existsSync(file)).toBe(false);
    mkdirSync(join(home.state, "server"), { recursive: true });
    writeFileSync(file, "{not json");
    expect(new OwnerAccount(home, clock, log).hasPassword()).toBe(false);
    expect(logText()).toMatch(/owner\.json/);
  });

  it("every 5th failure doubles the wait, starting at 60 s, for every source", async () => {
    const o = await withPassword();
    for (let i = 0; i < 4; i++) expect(await o.verify("wrong password!")).toEqual({ ok: false });
    expect(await o.verify("wrong password!")).toEqual({ ok: false, wait_s: 60 });
    // during the wait even the right password is refused
    const during = await o.verify(PASSWORD);
    expect(during.ok).toBe(false);
    expect(!during.ok && during.wait_s).toBeGreaterThan(0);
    clock.advance(30_000);
    expect(await o.verify(PASSWORD)).toEqual({ ok: false, wait_s: 30 });
    expect(o.lockedFor()).toBe(30);
    clock.advance(30_000);
    expect(o.lockedFor()).toBeUndefined();
    for (let i = 0; i < 4; i++) expect(await o.verify("wrong password!")).toEqual({ ok: false });
    expect(await o.verify("wrong password!")).toEqual({ ok: false, wait_s: 120 });
    clock.advance(120_000);
    expect(await o.verify(PASSWORD)).toEqual({ ok: true });
    // the counter reset: the next lock is 60 s again
    for (let i = 0; i < 4; i++) expect(await o.verify("wrong password!")).toEqual({ ok: false });
    expect(await o.verify("wrong password!")).toEqual({ ok: false, wait_s: 60 });
    expect(logText()).toMatch(/locked for 60 s/);
    expect(logText()).not.toContain(PASSWORD);
  });

  it("parallel guesses are checked one at a time, so the lock holds", async () => {
    const o = await withPassword();
    const results = await Promise.all(Array.from({ length: 8 }, () => o.verify("wrong password!")));
    expect(results.filter((r) => !r.ok && r.wait_s !== undefined).length).toBe(4);   // the 5th locks, the 3 after it are refused
    expect((await o.verify(PASSWORD)).ok).toBe(false);
  });

  it("the lock doubles at most to 24 hours", async () => {
    const o = await withPassword();
    const waits: number[] = [];
    for (let round = 0; round < 12; round++) {
      let last: Awaited<ReturnType<OwnerAccount["verify"]>> = { ok: false };
      for (let i = 0; i < 5; i++) last = await o.verify("wrong password!");
      const wait = !last.ok ? last.wait_s! : 0;
      waits.push(wait);
      clock.advance(wait * 1000);
    }
    expect(waits.slice(0, 3)).toEqual([60, 120, 240]);
    expect(Math.max(...waits)).toBe(86_400);
    expect(waits.at(-1)).toBe(86_400);
  });

  it("a setup code works during a password lock, and wrong codes never lock sign-in", async () => {
    const o = await withPassword();
    const code = o.newSetupCode();
    for (let i = 0; i < 5; i++) await o.verify("wrong password!");
    expect(o.lockedFor()).toBe(60);
    await expect(o.setPassword("AAAAAAAA", "a brand new password")).rejects.toMatchObject({ code: "bad_code" });
    expect(o.lockedFor()).toBe(60);   // a wrong code did not add to the lock
    await o.setPassword(code, "a brand new password");
    expect(o.lockedFor()).toBeUndefined();   // a new password clears the lock
    expect((await o.verify("a brand new password")).ok).toBe(true);
    // wrong codes alone never lock sign-in
    o.newSetupCode();
    for (let i = 0; i < 12; i++) await o.setPassword("AAAAAAAA", "x".repeat(12)).catch(() => {});
    expect(o.lockedFor()).toBeUndefined();
  });

  it("5 wrong setup codes end the current code, and the log says how to get a new one", async () => {
    const o = new OwnerAccount(home, clock, log);
    const code = o.newSetupCode();
    for (let i = 0; i < 4; i++) await expect(o.setPassword("AAAAAAAA", PASSWORD)).rejects.toMatchObject({ code: "bad_code" });
    await o.setPassword(code, PASSWORD);   // the right code still works after 4 wrong ones
    const next = o.newSetupCode();
    for (let i = 0; i < 5; i++) await expect(o.setPassword("AAAAAAAA", PASSWORD)).rejects.toMatchObject({ code: "bad_code" });
    await expect(o.setPassword(next, "another long password")).rejects.toMatchObject({ code: "no_code" });
    expect(logText()).toMatch(/setup code was ended after 5 wrong attempts; run "sonbal server setup-code"/);
    const fresh = o.newSetupCode();
    await o.setPassword(fresh, "another long password");
    expect((await o.verify("another long password")).ok).toBe(true);
  });

  it("a new setup code clears the sign-in lock", async () => {
    const o = await withPassword();
    for (let i = 0; i < 5; i++) await o.verify("wrong password!");
    expect(o.lockedFor()).toBe(60);
    o.newSetupCode();
    expect(o.lockedFor()).toBeUndefined();
    expect((await o.verify(PASSWORD)).ok).toBe(true);
  });

  it("replacePassword works during a lock, clears it, ends a waiting code and tells the listeners", async () => {
    const o = await withPassword();
    let changed = 0;
    o.onPasswordChange(() => changed++);
    const code = o.newSetupCode();
    for (let i = 0; i < 5; i++) await o.verify("wrong password!");
    await expect(o.replacePassword("short")).rejects.toThrow(/8 characters/);
    expect(changed).toBe(0);
    await o.replacePassword("set from the hub itself");
    expect(changed).toBe(1);
    expect(o.lockedFor()).toBeUndefined();
    expect((await o.verify("set from the hub itself")).ok).toBe(true);
    await expect(o.setPassword(code, "a code issued before")).rejects.toMatchObject({ code: "no_code" });
    expect(logText()).not.toContain("set from the hub itself");
  });

  it("verify without a password set is a plain failure", async () => {
    const o = new OwnerAccount(home, clock, log);
    expect(await o.verify(PASSWORD)).toEqual({ ok: false });
  });

  it("the setup-code log line names the CLI command", () => {
    expect(setupCodeLine("ABCD2345")).toBe('Setup code: ABCD2345 (valid 30 minutes; run "sonbal server setup-code" for a new one)');
  });

  it("the lock message points to the hub commands, not to a restart", async () => {
    const { serverText } = await import("../../src/server/login-pages.js");
    for (const lang of ["en", "ko"] as const) {
      expect(serverText(lang).locked).toContain("sonbal server set-password");
      expect(serverText(lang).locked).toContain("sonbal server setup-code");
      expect(serverText(lang).locked).not.toMatch(/restart|다시 시작/i);
    }
  });
});

describe("next paths and HTTPS", () => {
  it("next is a same-origin path; anything else becomes /", () => {
    expect(safeNext("/approvals#x")).toBe("/approvals#x");
    expect(safeNext("/?t=abc_-1")).toBe("/?t=abc_-1");
    expect(safeNext("/oauth/authorize?client_id=a&state=b")).toBe("/oauth/authorize?client_id=a&state=b");
    for (const bad of ["//evil.example.net", "/\\evil.example.net", "\\\\evil.example.net", "https://evil.example.net/",
      "javascript:alert(1)", "evil", "", "/a\nb", "/a\rb", "/a\tb", "/login?next=/", "/setup", undefined, 5, "/x".repeat(2000)]) {
      expect(safeNext(bad)).toBe("/");
    }
    expect(loginPath("/?t=abc")).toBe(`/login?next=${encodeURIComponent("/?t=abc")}`);
    expect(loginPath("//evil.example.net")).toBe("/login?next=%2F");
  });

  it("HTTPS is the public host with an https base, or x-forwarded-proto https from that host", () => {
    const req = (host: string, proto?: string): IncomingMessage =>
      ({ headers: { host, ...(proto ? { "x-forwarded-proto": proto } : {}) } }) as unknown as IncomingMessage;
    expect(isHttps(req("sonbal.example.com"), "https://sonbal.example.com")).toBe(true);
    expect(isHttps(req("SONBAL.example.com", "https"), "https://sonbal.example.com")).toBe(true);
    expect(isHttps(req("nas.local:7662"), "https://sonbal.example.com")).toBe(false);
    expect(isHttps(req("nas.local:7662", "https"), "https://sonbal.example.com")).toBe(false);
    expect(isHttps(req("sonbal.example.test"), "http://sonbal.example.test")).toBe(false);
    expect(isHttps(req("sonbal.example.test", "https"), "http://sonbal.example.test")).toBe(true);
    expect(isHttps(req("sonbal.example.test", "https, http"), "http://sonbal.example.test")).toBe(true);
    expect(isHttps(req("127.0.0.1:7662", "https"), undefined)).toBe(false);
  });
});

describe("server setup-code (daemon side)", () => {
  it("issues a code the owner account accepts, audited without the code", async () => {
    const core = await testCore({ clock });
    try {
      const o = new OwnerAccount(core.paths, clock, core.log);
      const cmd = serverCommands(o)["server-setup-code"]!;
      const ctx = { core, links: {} as never, session: { info: { id: "cli-1" } } as never };
      const r = (await cmd({}, ctx)) as { code: string; expires_in_s: number; replaces_password: boolean };
      expect(r.expires_in_s).toBe(1800);
      expect(r.replaces_password).toBe(false);
      await o.setPassword(r.code, PASSWORD);
      const records = await core.audit.query({ effect: "admin" });
      expect(records.some((x) => x.tool === "cli_server_setup_code")).toBe(true);
      expect(JSON.stringify(records)).not.toContain(r.code);
      await expect(Promise.resolve(serverCommands(undefined)["server-setup-code"]!({}, ctx))).rejects.toBeInstanceOf(CliError);
      await expect(Promise.resolve(serverCommands(undefined)["server-set-password"]!({ password: "x".repeat(12) }, ctx))).rejects.toBeInstanceOf(CliError);
      // setup-code clears a sign-in lock
      for (let i = 0; i < 5; i++) await o.verify("wrong password!");
      expect(o.lockedFor()).toBe(60);
      await cmd({}, ctx);
      expect(o.lockedFor()).toBeUndefined();
    } finally {
      await core.close();
    }
  });

  it("server-set-password sets the password during a lock, clears it, and keeps the value out of the audit", async () => {
    const core = await testCore({ clock });
    try {
      const o = new OwnerAccount(core.paths, clock, core.log);
      await o.setPassword(o.newSetupCode(), PASSWORD);
      for (let i = 0; i < 5; i++) await o.verify("wrong password!");
      const set = serverCommands(o)["server-set-password"]!;
      const ctx = { core, links: {} as never, session: { info: { id: "cli-1" } } as never };
      await expect(Promise.resolve(set({ password: "tooshrt" }, ctx))).rejects.toThrow(/8 characters/);
      expect(await set({ password: "the new hub password" }, ctx)).toEqual({ set: true, replaced: true });
      expect(o.lockedFor()).toBeUndefined();
      expect((await o.verify("the new hub password")).ok).toBe(true);
      const records = JSON.stringify(await core.audit.query({ effect: "admin" }));
      expect(records).toContain("cli_server_set_password");
      expect(records).not.toContain("the new hub password");
      expect(core.redactor.redact("x the new hub password y")).not.toContain("the new hub password");
    } finally {
      await core.close();
    }
  });

  it("the setup-needed page names the CLI command", () => {
    const page = setupNeededPage("en", "nonce1", {});
    expect(page).toContain("sonbal server setup-code");
    expect(setupNeededPage("ko", "nonce1", {})).toContain("sonbal server setup-code");
  });
});
