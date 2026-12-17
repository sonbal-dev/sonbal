import * as realFs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AsideHold, RepairLog, REPAIR_TEXT, copyAside, corruptName, isZeroFilled, readDurable, sweepStaleTemps, writeDurable, type DurableFs, type StateRepair } from "../../src/core/durable.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sonbal-durable-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const errno = (code: string): Error => Object.assign(new Error(code), { code });

/** A DurableFs that records every call and can be told to fail some. */
function recording(over: Partial<DurableFs> = {}): { fs: DurableFs; calls: string[] } {
  const calls: string[] = [];
  const names = new Map<number, string>();
  const fs = {
    ...realFs,
    openSync: (p: string, ...a: unknown[]) => { calls.push(`open:${p}`); const fd = (realFs.openSync as (...x: unknown[]) => number)(p, ...a); names.set(fd, p); return fd; },
    writeSync: (fd: number, ...a: unknown[]) => { calls.push("write"); return (realFs.writeSync as (...x: unknown[]) => number)(fd, ...a); },
    fsyncSync: (fd: number) => { calls.push("fsync"); return realFs.fsyncSync(fd); },
    closeSync: (fd: number) => { calls.push("close"); return realFs.closeSync(fd); },
    renameSync: (a: string, b: string) => { calls.push(`rename:${a}>${b}`); return realFs.renameSync(a, b); },
    ...over,
  } as unknown as DurableFs;
  return { fs, calls };
}
const rel = (s: string): string => s.split(dir).join("<d>").replace(/\\/g, "/").replace(/\.\d+\.[0-9a-f]+\.tmp/g, ".TMP");

describe("writeDurable", () => {
  it("writes the temp file, fsyncs it, renames it, then fsyncs the folder, in that order", () => {
    const { fs, calls } = recording();
    const p = join(dir, "a.json");
    writeDurable(p, "hello", { fs });
    expect(calls.map(rel)).toEqual([
      "open:<d>/a.json.TMP", "write", "fsync", "close", "rename:<d>/a.json.TMP><d>/a.json", "open:<d>", "fsync", "close",
    ]);
    expect(readFileSync(p, "utf8")).toBe("hello");
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });

  it("with backup, the previous good version becomes .bak, fsynced before the rename", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, "old");
    const { fs, calls } = recording();
    writeDurable(p, "new", { fs, backup: true });
    expect(readFileSync(`${p}.bak`, "utf8")).toBe("old");
    expect(readFileSync(p, "utf8")).toBe("new");
    const seq = calls.map(rel);
    const bakRename = seq.findIndex((c) => c.endsWith(">" + "<d>/a.json.bak"));
    const mainRename = seq.findIndex((c) => c.endsWith("><d>/a.json"));
    expect(bakRename).toBeGreaterThan(-1);
    expect(seq.slice(0, bakRename)).toContain("fsync");
    expect(bakRename).toBeLessThan(mainRename);
    expect(readdirSync(dir).sort()).toEqual(["a.json", "a.json.bak"]);
  });

  it("a damaged current file never replaces a good .bak", () => {
    const p = join(dir, "a.json");
    writeFileSync(`${p}.bak`, "good");
    writeFileSync(p, Buffer.alloc(16));
    writeDurable(p, "new", { backup: true, valid: (b) => !isZeroFilled(b) });
    expect(readFileSync(`${p}.bak`, "utf8")).toBe("good");
    expect(readFileSync(p, "utf8")).toBe("new");
  });

  it("a folder that cannot be opened (EPERM) is skipped without error", () => {
    const p = join(dir, "a.json");
    const { fs } = recording({
      openSync: ((path: string, ...a: unknown[]) => {
        if (path === dir) throw errno("EPERM");
        return (realFs.openSync as (...x: unknown[]) => number)(path, ...a);
      }) as DurableFs["openSync"],
    });
    expect(() => writeDurable(p, "x", { fs })).not.toThrow();
    expect(readFileSync(p, "utf8")).toBe("x");
  });

  it("rename EPERM is retried, and after 5 failures the old file is intact and the temp file removed", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, "old");
    let tries = 0;
    const { fs } = recording({ renameSync: (() => { tries++; throw errno("EPERM"); }) as DurableFs["renameSync"] });
    expect(() => writeDurable(p, "new", { fs })).toThrow();
    expect(tries).toBe(5);
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });

  it("rename tries are spaced 50 ms apart", () => {
    const p = join(dir, "a.json");
    const at: number[] = [];
    const { fs } = recording({ renameSync: ((a: string, b: string) => { at.push(Date.now()); if (at.length < 3) throw errno("EBUSY"); realFs.renameSync(a, b); }) as DurableFs["renameSync"] });
    writeDurable(p, "ok", { fs });
    expect(at).toHaveLength(3);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(45);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(45);
  });

  it("when only the .bak step fails, the old .bak stays and the new version is still written", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, "current"); writeFileSync(`${p}.bak`, "older");
    const { fs } = recording({ renameSync: ((a: string, b: string) => { if (b.endsWith(".bak")) throw errno("EACCES"); realFs.renameSync(a, b); }) as DurableFs["renameSync"] });
    writeDurable(p, "new", { fs, backup: true });
    expect(readFileSync(p, "utf8")).toBe("new");
    expect(readFileSync(`${p}.bak`, "utf8")).toBe("older");
    expect(readdirSync(dir).sort()).toEqual(["a.json", "a.json.bak"]);
  });

  it("a rename that succeeds on a later try goes through", () => {
    const p = join(dir, "a.json");
    let tries = 0;
    const { fs } = recording({ renameSync: ((a: string, b: string) => { if (++tries < 3) throw errno("EBUSY"); realFs.renameSync(a, b); }) as DurableFs["renameSync"] });
    writeDurable(p, "ok", { fs });
    expect(readFileSync(p, "utf8")).toBe("ok");
  });
});

describe("readDurable", () => {
  const parse = (t: string): { v: number } => { const o = JSON.parse(t) as { v: number }; return o; };

  it("reads a good file as ok without reporting", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, '{"v":1}');
    const reports: StateRepair[] = [];
    expect(readDurable(p, { parse, onRepair: (r) => reports.push(r) })).toEqual({ state: "ok", value: { v: 1 } });
    expect(reports).toEqual([]);
  });

  it("restores a zero-filled file from .bak and reports restored", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, Buffer.alloc(32));
    writeFileSync(`${p}.bak`, '{"v":2}');
    const reports: StateRepair[] = [];
    const r = readDurable(p, { parse, onRepair: (x) => reports.push(x), now: () => Date.UTC(2026, 10, 26, 1, 2, 3) });
    expect(r).toEqual({ state: "restored", value: { v: 2 } });
    const corrupt = `${p}.corrupt-20261126T010203`;
    expect(corruptName(p, Date.UTC(2026, 10, 26, 1, 2, 3))).toBe(corrupt);
    expect(isZeroFilled(readFileSync(corrupt))).toBe(true);
    expect(readFileSync(p, "utf8")).toBe('{"v":2}');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ kind: "restored", file: p, corrupt });
    expect(reports[0]!.text).toBe(REPAIR_TEXT.restored(p, corrupt));
    expect(reports[0]!.text).toContain(p);
    expect(reports[0]!.text).toContain(corrupt);
  });

  it("an empty or unparsable file without .bak is reset and reported, never silently empty", () => {
    for (const content of ["", "{not json"]) {
      const p = join(dir, `b${content.length}.json`);
      writeFileSync(p, content);
      const reports: StateRepair[] = [];
      expect(readDurable(p, { parse, onRepair: (x) => reports.push(x) })).toEqual({ state: "reset" });
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ kind: "reset", file: p });
      expect(existsSync(p)).toBe(false);
      expect(existsSync(reports[0]!.corrupt)).toBe(true);
    }
  });

  it("a damaged .bak too means reset", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, "");
    writeFileSync(`${p}.bak`, "garbage");
    expect(readDurable(p, { parse })).toEqual({ state: "reset" });
  });

  it.runIf(process.platform !== "win32")("a file restored from .bak gets the mode the caller asks for", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, Buffer.alloc(8), { mode: 0o644 });
    writeFileSync(`${p}.bak`, '{"v":5}');
    readDurable(p, { parse, mode: 0o600 });
    expect(realFs.statSync(p).mode & 0o777).toBe(0o600);
  });

  it("a damaged file never overwrites an earlier damaged copy of the same second", () => {
    const p = join(dir, "a.json");
    const now = (): number => Date.UTC(2026, 10, 26, 1, 2, 3);
    const first = corruptName(p, now());
    writeFileSync(first, "earlier damage");
    writeFileSync(p, "{ torn");
    const reports: StateRepair[] = [];
    expect(readDurable(p, { parse, now, onRepair: (x) => reports.push(x) })).toEqual({ state: "reset" });
    expect(readFileSync(first, "utf8")).toBe("earlier damage");
    expect(reports[0]!.corrupt).toBe(`${first}-2`);
    expect(readFileSync(`${first}-2`, "utf8")).toBe("{ torn");
  });

  it("a missing file is missing (no report); a missing file with a good .bak is restored", () => {
    const p = join(dir, "a.json");
    const reports: StateRepair[] = [];
    expect(readDurable(p, { parse, onRepair: (x) => reports.push(x) })).toEqual({ state: "missing" });
    expect(reports).toEqual([]);
    writeFileSync(`${p}.bak`, '{"v":3}');
    expect(readDurable(p, { parse, onRepair: (x) => reports.push(x) })).toEqual({ state: "restored", value: { v: 3 } });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text).toBe(`${p} was missing and was restored from its previous version`);   // no "damaged copy" path that is not one
    expect(readFileSync(p, "utf8")).toBe('{"v":3}');
  });
});

describe("readDurable when the damaged file cannot be renamed", () => {
  const parse = (t: string): { v: number } => JSON.parse(t) as { v: number };
  const failRename = { renameSync: ((a: string, b: string) => { if (!a.endsWith(".tmp")) throw errno("EPERM"); realFs.renameSync(a, b); }) as DurableFs["renameSync"] };

  it("falls back to copying the damaged bytes aside, then restores", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, Buffer.alloc(8));
    writeFileSync(`${p}.bak`, '{"v":4}');
    const reports: StateRepair[] = [];
    const { fs } = recording(failRename);
    expect(readDurable(p, { parse, fs, onRepair: (x) => reports.push(x) })).toEqual({ state: "restored", value: { v: 4 } });
    expect(isZeroFilled(readFileSync(reports[0]!.corrupt))).toBe(true);
    expect(readFileSync(p, "utf8")).toBe('{"v":4}');
  });

  it("when the copy fails too, the damaged file is left in place, and the .bak is read without writing anything", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, Buffer.alloc(8));
    writeFileSync(`${p}.bak`, '{"v":4}');
    const reports: StateRepair[] = [];
    const { fs } = recording({ ...failRename, copyFileSync: (() => { throw errno("EPERM"); }) as DurableFs["copyFileSync"] });
    const hold = new AsideHold(p, Date.now, (x) => reports.push(x));
    expect(readDurable(p, { parse, fs, onRepair: hold.report })).toEqual({ state: "restored", value: { v: 4 } });
    expect(isZeroFilled(readFileSync(p))).toBe(true);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ kind: "restored", corrupt: p, text: REPAIR_TEXT.heldRestored(p) });
    expect(reports[0]!.text).toContain("could not be set aside");
    expect(hold.isHeld).toBe(true);   // the caller's writes wait for the copy aside
    expect(readdirSync(dir).sort()).toEqual(["a.json", "a.json.bak"]);
  });

  it("when the copy fails and there is no usable .bak, it is a reset that holds writes", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, Buffer.alloc(8));
    const reports: StateRepair[] = [];
    const { fs } = recording({ ...failRename, copyFileSync: (() => { throw errno("EPERM"); }) as DurableFs["copyFileSync"] });
    const hold = new AsideHold(p, Date.now, (x) => reports.push(x));
    expect(readDurable(p, { parse, fs, onRepair: hold.report })).toEqual({ state: "reset" });
    expect(reports[0]).toMatchObject({ kind: "reset", corrupt: p, text: REPAIR_TEXT.heldReset(p) });
    expect(hold.isHeld).toBe(true);
  });
});

describe("copyAside", () => {
  it("fsyncs the copy, never overwrites an existing one, and picks the next free name", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, "damaged");
    const now = Date.UTC(2026, 10, 26, 1, 2, 3);
    writeFileSync(corruptName(p, now), "kept");
    const { fs, calls } = recording();
    const name = copyAside(p, now, fs);
    expect(name).toBe(`${corruptName(p, now)}-2`);
    expect(readFileSync(corruptName(p, now), "utf8")).toBe("kept");
    expect(readFileSync(name, "utf8")).toBe("damaged");
    const seq = calls.map(rel);
    const open = seq.indexOf(`open:${rel(name)}`);
    expect(open).toBeGreaterThan(-1);
    expect(seq[open + 1]).toBe("fsync");
  });

  it("a copy that cannot be fsynced is removed and the error thrown", () => {
    const p = join(dir, "a.json");
    writeFileSync(p, "damaged");
    const { fs } = recording({ fsyncSync: (() => { throw errno("EIO"); }) as DurableFs["fsyncSync"] });
    expect(() => copyAside(p, Date.now(), fs)).toThrow("EIO");
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });
});

describe("sweepStaleTemps", () => {
  it("removes temp files of dead processes only, in each folder given", () => {
    const sub = join(dir, "kv"); realFs.mkdirSync(sub);
    const dead = join(dir, "vault.json.111.0a1b2c3d.tmp");
    const deadBak = join(sub, "ns.json.bak.111.deadbeef.tmp");
    const live = join(dir, "vault.json.222.0a1b2c3d.tmp");
    for (const f of [dead, deadBak, live, join(dir, "vault.json"), join(dir, "notes.tmp")]) writeFileSync(f, "x");
    const removed = sweepStaleTemps([dir, sub, join(dir, "missing")], (pid) => pid === 222);
    expect(removed.sort()).toEqual([deadBak, dead].sort());
    expect(readdirSync(dir).sort()).toEqual(["kv", "notes.tmp", "vault.json", "vault.json.222.0a1b2c3d.tmp"]);
    expect(readdirSync(sub)).toEqual([]);
  });

  it("never removes a temp file of this process", () => {
    const own = join(dir, `a.json.${process.pid}.0a1b2c3d.tmp`);
    writeFileSync(own, "x");
    expect(sweepStaleTemps([dir])).toEqual([]);
    expect(existsSync(own)).toBe(true);
  });
});

describe("RepairLog", () => {
  it("adds one notice per repair and lists them", () => {
    const notices: { kind: string; message: string }[] = [];
    const warns: string[] = [];
    const log = new RepairLog({ add: (n) => { notices.push(n as { kind: string; message: string }); return Promise.resolve({} as never); } }, { warn: (m) => warns.push(m) });
    const r: StateRepair = { file: "f", kind: "reset", corrupt: "c", at: "t", text: REPAIR_TEXT.reset("f", "c") };
    log.report(r);
    expect(notices).toEqual([{ kind: "state_repaired", message: r.text }]);
    expect(warns).toEqual([r.text]);
    expect(log.list()).toEqual([r]);
  });
});
