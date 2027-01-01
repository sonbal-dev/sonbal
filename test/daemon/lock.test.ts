import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireLock, BEAT_MS, keepLock, releaseLock } from "../../src/daemon/lock.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const yes = async (): Promise<boolean> => true;
const no = async (): Promise<boolean> => false;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("acquireLock", () => {
  it("only one lock holder; dead or silent holders are replaced", async () => {
    const p = tmpHome();
    expect(await acquireLock(p, no)).toBe(true); expect(await acquireLock(p, yes)).toBe(false);   // alive and answering
    writeFileSync(p.daemonLock, "999999"); expect(await acquireLock(p, no)).toBe(true);          // dead pid
    writeFileSync(p.daemonLock, String(process.pid)); expect(await acquireLock(p, no)).toBe(true); // live foreign pid, no answer
    writeFileSync(p.daemonLock, "999999"); const both = await Promise.all([acquireLock(p, no), acquireLock(p, no)]); expect(both.filter(Boolean)).toHaveLength(1);
  });

  it("a fresh lock of a live pid is held during the start grace even if nothing answers yet", async () => {
    const p = tmpHome();
    writeFileSync(p.daemonLock, JSON.stringify({ pid: process.pid, nonce: "other", created: Date.now() - 2000 }));
    expect(await acquireLock(p, no)).toBe(false);
    const made = Date.now() - 20_000;
    writeFileSync(p.daemonLock, JSON.stringify({ pid: process.pid, nonce: "other", created: made }));
    utimesSync(p.daemonLock, made / 1000, made / 1000);
    expect(await acquireLock(p, yes)).toBe(false);   // past the grace, but answering
    expect(await acquireLock(p, no)).toBe(true);     // past the grace and silent
  });

  it("a holder that touched its lock lately is there although it does not answer in time; one that stopped is not", async () => {
    const p = tmpHome(), lock = (touched: number): void => { writeFileSync(p.daemonLock, JSON.stringify({ pid: process.pid, nonce: "busy", created: Date.now() - 600_000 })); utimesSync(p.daemonLock, (Date.now() - touched) / 1000, (Date.now() - touched) / 1000); };
    lock(5_000);
    expect(await acquireLock(p, no)).toBe(false);
    lock(60_000);
    expect(await acquireLock(p, no)).toBe(true);
  });

  it("the lock records pid, nonce and creation time", async () => {
    const p = tmpHome();
    const before = Date.now();
    expect(await acquireLock(p, no)).toBe(true);
    const body = JSON.parse(readFileSync(p.daemonLock, "utf8"));
    expect(body.pid).toBe(process.pid);
    expect(body.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(body.created).toBeGreaterThanOrEqual(before);
  });

  it("an unreadable lock is held while recent (mid-write), replaced once old", async () => {
    const p = tmpHome();
    writeFileSync(p.daemonLock, "");
    expect(await acquireLock(p, no)).toBe(false);
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(p.daemonLock, old, old);
    expect(await acquireLock(p, no)).toBe(true);
  });

  it("a fresh takeover marker blocks a takeover; a stale one is cleared and the lock taken", async () => {
    const p = tmpHome();
    const marker = `${p.daemonLock}.takeover`;
    writeFileSync(p.daemonLock, "999999");
    writeFileSync(marker, "someone");
    expect(await acquireLock(p, no)).toBe(false);   // another contender is mid-takeover
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(marker, old, old);
    expect(await acquireLock(p, no)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(dirname(p.daemonLock)).filter((f) => f.includes("takeover"))).toEqual([]);
  });

  it("releaseLock removes only a lock this process holds", async () => {
    const p = tmpHome();
    writeFileSync(p.daemonLock, JSON.stringify({ pid: process.pid, nonce: "not-mine", created: Date.now() }));
    releaseLock(p);
    expect(existsSync(p.daemonLock)).toBe(true);
    writeFileSync(p.daemonLock, "999999");
    expect(await acquireLock(p, no)).toBe(true);
    releaseLock(p);
    expect(existsSync(p.daemonLock)).toBe(false);
    releaseLock(p);   // nothing there: no throw
  });

  it("separate processes taking over a stale lock: exactly one wins", async () => {
    // A tiny bundle of lock.ts so real processes race on the file system.
    const dir = tmpDir("lock-race-");
    const script = join(dir, "race.mjs");
    buildSync({
      stdin: {
        contents: `import { acquireLock } from "./src/daemon/lock.ts"; import { paths } from "./src/core/paths.ts";
          const [home, at] = process.argv.slice(2);
          while (Date.now() < Number(at)) { /* start together */ }
          const ok = await acquireLock(paths(home), async () => false);
          process.stdout.write(ok ? "won" : "lost");
          if (ok) setTimeout(() => {}, 4000);   // stay alive like a daemon so the lock's pid is live`,
        resolveDir: REPO, loader: "ts",
      },
      bundle: true, platform: "node", format: "esm", outfile: script, logLevel: "silent",
    });
    const run = (home: string, at: number): Promise<string> => new Promise((done) => {
      const c = spawn(process.execPath, [script, home, String(at)], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      c.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; });
      c.on("close", () => done(out));
    });
    for (const stale of ["999999", JSON.stringify({ pid: 999999, nonce: "x", created: 0 }), undefined]) {
      const p = tmpHome();
      if (stale !== undefined) writeFileSync(p.daemonLock, stale);
      const at = Date.now() + 1500;
      const results = await Promise.all(Array.from({ length: 6 }, () => run(p.home, at)));
      expect(results.filter((r) => r === "won")).toHaveLength(1);
      expect(results.filter((r) => r === "lost")).toHaveLength(5);
    }
  }, 60_000);
});

describe("keepLock", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("touches the lock it holds, and says once when another live daemon has it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const p = tmpHome(), lost: number[] = [];
    expect(await acquireLock(p, no)).toBe(true);
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(p.daemonLock, old, old);
    const stop = keepLock(p, (pid) => lost.push(pid));
    vi.advanceTimersByTime(BEAT_MS);
    expect(Date.now() - statSync(p.daemonLock).mtimeMs).toBeLessThan(10_000);
    writeFileSync(p.daemonLock, JSON.stringify({ pid: 999_999, nonce: "dead", created: Date.now() }));
    vi.advanceTimersByTime(BEAT_MS);
    expect(lost).toEqual([]);
    writeFileSync(p.daemonLock, JSON.stringify({ pid: process.ppid, nonce: "other", created: Date.now() }));
    vi.advanceTimersByTime(3 * BEAT_MS);
    expect(lost).toEqual([process.ppid]);
    stop();
  });
});
