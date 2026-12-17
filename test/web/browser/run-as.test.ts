// B5 Task 6 (design 5 9.5, 10.4, J15): how the hub's own browser is started as another OS user, and what it never gets.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../../src/brand.js";
import {
  browserLaunchCommand, downloadsPlace, endRunAsBrowser, isAlive, prepareSharedProfile, restrictUmask, RUN_AS_ENV, sharedProfileReady,
  STOP_HELPER, writeOwnFile, type SharedProfileOps,
} from "../../../src/web/browser/run-as.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const MASTER = `${BRAND.envPrefix}_MASTER_KEY`;
const MASTER_FILE = `${BRAND.envPrefix}_MASTER_KEY_FILE`;
const ARGS = ["--user-data-dir=/data/browser/profile", "--remote-debugging-pipe"];

describe("browserLaunchCommand", () => {
  it("launch env has no master key, with and without run-as", () => {
    const base = { PATH: "/usr/bin", HOME: "/home/node", [MASTER]: "k".repeat(43), [MASTER_FILE]: "/run/secrets/k", [`${BRAND.envPrefix}_BROWSER_NO_SANDBOX`]: "1" };
    for (const env of [base, { ...base, [RUN_AS_ENV]: "sonbal-browser" }]) {
      const c = browserLaunchCommand("/usr/bin/chromium", ARGS, env);
      expect(Object.keys(c.env)).not.toContain(MASTER);
      expect(Object.keys(c.env)).not.toContain(MASTER_FILE);
      expect(JSON.stringify(c)).not.toContain("k".repeat(43));
      expect(c.env.PATH).toBe("/usr/bin");
    }
    expect(base[MASTER]).toBeDefined();   // the caller's env is not changed
  });

  it("without run-as it is the browser itself", () => {
    const c = browserLaunchCommand("/usr/bin/chromium", ARGS, { PATH: "/usr/bin" });
    expect(c.file).toBe("/usr/bin/chromium");
    expect(c.args).toEqual(ARGS);
  });

  it("run-as wraps in sudo -n -C 5 -u", () => {
    const c = browserLaunchCommand("/usr/bin/chromium", ARGS, { PATH: "/usr/bin", [RUN_AS_ENV]: "sonbal-browser" });
    expect(c.file).toBe("sudo");
    expect(c.args).toEqual(["-n", "-C", "5", "-u", "sonbal-browser", `/usr/local/bin/${BRAND.cli}-chromium`, ...ARGS]);
  });

  it("a run-as name that is not a plain user name is refused", () => {
    expect(() => browserLaunchCommand("/usr/bin/chromium", ARGS, { [RUN_AS_ENV]: "-u root" })).toThrow(/user name/);
    expect(() => browserLaunchCommand("/usr/bin/chromium", ARGS, { [RUN_AS_ENV]: "a b" })).toThrow(/user name/);
  });
});

describe("prepareSharedProfile", () => {
  function fixture(): { home: string; dir: string; calls: string[]; ops: SharedProfileOps } {
    const home = tmpDir("run-as-");
    const dir = join(home, "browser");
    mkdirSync(join(dir, "profile", "Default"), { recursive: true });
    writeFileSync(join(dir, "profile", "Default", "Preferences"), "{}");
    mkdirSync(join(home, "vault"));
    writeFileSync(join(home, "vault", "vault.json"), "{}");
    writeFileSync(join(home, "config.yaml"), "");
    const calls: string[] = [];
    const ops: SharedProfileOps = {
      chmod: (p, mode) => { calls.push(`chmod ${p.slice(home.length) || "/"} ${mode.toString(8)}`); },
      chown: (p, gid) => { calls.push(`chown ${p.slice(home.length) || "/"} ${gid}`); },
      gidOf: (g) => (g === "sonbal-browser" ? 4242 : undefined),
    };
    return { home, dir, calls, ops };
  }

  it("makes the home 0711 and the shared dir group-owned with mode 2770, recursively", () => {
    const { dir, calls, ops } = fixture();
    prepareSharedProfile(dir, "sonbal-browser", ops);
    const sep = (s: string): string => s.replaceAll("\\", "/");
    const seen = calls.map(sep);
    expect(seen).toContain("chmod / 711");
    for (const p of ["/browser", "/browser/profile", "/browser/profile/Default"]) expect(seen).toContain(`chown ${p} 4242`);
    // The shared folder itself is sticky (3770): the browser's user cannot delete or replace the daemon's entries in it.
    expect(seen).toContain("chmod /browser 3770");
    for (const p of ["/browser/profile", "/browser/profile/Default"]) expect(seen).toContain(`chmod ${p} 2770`);
    expect(seen).toContain("chown /browser/profile/Default/Preferences 4242");
    expect(sharedProfileReady(dir, "sonbal-browser")).toBe(true);
  });

  it("everything else in the home is closed to group and others: the browser's user cannot read the vault, the key or the config", () => {
    const { dir, calls, ops } = fixture();
    prepareSharedProfile(dir, "sonbal-browser", ops);
    const seen = calls.map((c) => c.replaceAll("\\", "/"));
    expect(seen).toContain("chmod /vault 700");
    expect(seen).toContain("chmod /config.yaml 600");
    expect(seen.filter((c) => /^chmod \/(vault|config\.yaml)/.test(c) && !/ (700|600)$/.test(c))).toEqual([]);
  });

  it("does the walk once, but closes the other entries of the home on every start", () => {
    const { home, dir, calls, ops } = fixture();
    prepareSharedProfile(dir, "sonbal-browser", ops);
    calls.length = 0;
    writeFileSync(join(home, "added-later.yaml"), "");   // e.g. a file an upgrade wrote before this start
    prepareSharedProfile(dir, "sonbal-browser", ops);
    const seen = calls.map((c) => c.replaceAll("\\", "/"));
    expect(seen).toContain("chmod / 711");
    expect(seen).toContain("chmod /vault 700");
    expect(seen).toContain("chmod /config.yaml 600");
    expect(seen).toContain("chmod /added-later.yaml 600");
    expect(seen.filter((c) => c.startsWith("chown") || c.includes("/browser/profile"))).toEqual([]);
  });

  it("keeps its marker in the daemon's own state folder, not in the shared one", () => {
    const { home, dir, ops } = fixture();
    prepareSharedProfile(dir, "sonbal-browser", ops);
    expect(existsSync(join(dir, ".shared-group"))).toBe(false);
    expect(readFileSync(join(home, "state", "browser-shared-group"), "utf8").trim()).toBe("sonbal-browser");
  });

  it("an unknown group fails with a clear line", () => {
    const { dir, ops } = fixture();
    expect(() => prepareSharedProfile(dir, "nobody-here", ops)).toThrow(/group nobody-here/);
  });

  it("a volume whose files this user does not own fails with a clear line", () => {
    const { dir, ops } = fixture();
    const denied: SharedProfileOps = { ...ops, chown: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } };
    expect(() => prepareSharedProfile(dir, "sonbal-browser", denied)).toThrow(/does not own|not owned/);
    expect(sharedProfileReady(dir, "sonbal-browser")).toBe(false);
  });
});

describe("writeOwnFile", () => {
  it("writes a file", () => {
    const d = tmpDir("own-file-");
    writeOwnFile(join(d, "v"), "1.2.3.4\n");
    expect(readFileSync(join(d, "v"), "utf8")).toBe("1.2.3.4\n");
  });

  it.skipIf(process.platform === "win32")("never writes through a planted link", () => {
    const d = tmpDir("own-file-");
    const target = join(d, "master.key");
    writeFileSync(target, "secret");
    symlinkSync(target, join(d, "browser-version"));
    expect(() => writeOwnFile(join(d, "browser-version"), "9.9.9.9\n")).toThrow();
    expect(readFileSync(target, "utf8")).toBe("secret");
  });
});

describe("restrictUmask", () => {
  it("sets umask 077 under run-as only", () => {
    const set: number[] = [];
    restrictUmask({}, (m) => { set.push(m); return 0; });
    expect(set).toEqual([]);
    restrictUmask({ [RUN_AS_ENV]: "sonbal-browser" }, (m) => { set.push(m); return 0; });
    expect(set).toEqual([0o077]);
  });
});

describe("downloadsPlace", () => {
  it("under run-as: a group folder (2770) in the shared browser folder, which the browser's user can write", () => {
    expect(downloadsPlace({ [RUN_AS_ENV]: "sonbal-browser" }, join("/data", "browser", "profile"), "/tmp")).toEqual({ parent: join("/data", "browser"), mode: 0o2770 });
  });
  it("otherwise: the temp folder, 0700", () => {
    expect(downloadsPlace({}, join("/data", "browser", "profile"), "/tmp")).toEqual({ parent: "/tmp", mode: 0o700 });
  });
});

describe("isAlive", () => {
  it("a process this user may not signal (EPERM) is alive; ESRCH is gone", () => {
    const err = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
    expect(isAlive(1, err("EPERM"))).toBe(true);
    expect(isAlive(1, err("ESRCH"))).toBe(false);
    expect(isAlive(1, () => true)).toBe(true);
  });
});

describe("endRunAsBrowser", () => {
  function fake(endsOn: "SIGTERM" | "never") {
    const log: string[] = [];
    let up = true;
    return {
      log,
      deps: {
        kill: (pid: number, sig: string) => { log.push(`kill ${pid} ${sig}`); if (sig === endsOn || sig === "SIGKILL") up = false; },
        alive: () => up,
        stop: async (user: string) => { log.push(`stop ${user}`); },
        sleep: async () => {},
      },
    };
  }

  it("asks sudo to end it with SIGTERM first (sudo relays it to the browser)", async () => {
    const f = fake("SIGTERM");
    await endRunAsBrowser(42, "sonbal-browser", 3_000, f.deps);
    expect(f.log).toEqual(["kill 42 SIGTERM"]);
  });

  it("a browser that does not end: the stop helper ends the browser user's processes, then sudo gets SIGKILL", async () => {
    const f = fake("never");
    await endRunAsBrowser(42, "sonbal-browser", 3_000, f.deps);
    expect(f.log[0]).toBe("kill 42 SIGTERM");
    expect(f.log.slice(-2)).toEqual(["stop sonbal-browser", "kill 42 SIGKILL"]);
  });

  it("the stop helper is the root-owned one next to the launcher", () => {
    expect(STOP_HELPER).toBe(`/usr/local/bin/${BRAND.cli}-chromium-stop`);
  });
});
