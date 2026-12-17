// Kill-9 durability (W6): a child keeps writing the vault, kv and the audit log through the durable code, the test kills
// it at random moments, and every time each file must be its previous or its new state: never zero-filled or half-written.
// Power loss cannot be simulated here; the fsync order is covered by the unit test of src/core/durable.ts (Task 2).
// <ENVPREFIX>_DURABILITY_TORN=vault|kv|audit tears exactly that store in the writer; this test must then fail (proof that it catches damage).
// Normal runs pause the durable write between the temp-file write and the rename (test hook), so kills land inside that window.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { AuditLog } from "../../src/core/audit.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { parsePlainObject } from "../../src/core/kv.js";
import { readDurable } from "../../src/core/durable.js";
import { selectMasterKey } from "../../src/core/masterkey.js";
import { ensureDirs, paths } from "../../src/core/paths.js";
import { Redactor } from "../../src/core/redact.js";
import { systemClock } from "../../src/core/types.js";
import { Vault } from "../../src/core/vault.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const ITERATIONS = 100;
const TORN_ENV = `${BRAND.envPrefix}_DURABILITY_TORN`;
const TORN = process.env[TORN_ENV];
if (TORN !== undefined && !/^(vault|kv|audit)$/.test(TORN)) throw new Error(`${TORN_ENV} must be vault, kv or audit`);
const PAUSE_ENV = `${BRAND.envPrefix}_TEST_DURABLE_PAUSE_MS`;
const MIN_WINDOW_HITS = 3;
const MASTER_ENV = `${BRAND.envPrefix}_MASTER_KEY`;

let writerFile = "";
beforeAll(async () => {
  // The product bundles export nothing, so the writer is bundled on its own.
  writerFile = join(tmpDir(`${BRAND.cli}-writer-`), "writer.mjs");
  await build({
    entryPoints: ["test/e2e/durability-writer.ts"], outfile: writerFile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "warning",
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
}, 60_000);

/** Runs the writer until `ready` plus a random 0-150 ms, then kills it hard and waits until it is gone. */
function runAndKill(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [writerFile, home, ...(TORN ? [`--torn=${TORN}`] : [])], { env, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    let killed = false;
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.stdout.on("data", (d: Buffer) => {
      if (killed || !d.toString().includes("ready")) return;
      killed = true;
      setTimeout(() => child.kill("SIGKILL"), Math.floor(Math.random() * 151));   // TerminateProcess on Windows
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal === "SIGKILL" && killed) resolve();
      else reject(new Error(`writer ended with code ${code}, signal ${signal} (${killed ? "after" : "before"} ready), not by the test's kill: ${err}`));
    });
  });
}

function tmpFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.name.endsWith(".tmp")).map((e) => join(e.parentPath, e.name));
}

function corruptFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.name.includes(".corrupt-")) out.push(join(e.parentPath, e.name));
  return out;
}

describe("durability under hard kills", () => {
  it("vault, kv and audit survive 100 hard kills", async () => {
    const home = tmpDir(`${BRAND.cli}-kill9-`);
    const p = paths(home);
    ensureDirs(p);
    const env = { ...process.env, [MASTER_ENV]: randomBytes(32).toString("base64"), ...(TORN ? {} : { [PAUSE_ENV]: "4" }) };
    const seenTmp = new Set<string>();
    let tmpHits = 0, tailCuts = 0;
    const config = { ...DEFAULT_CONFIG, timezone: "UTC" };
    let lastVault = -1, lastKv = -1, lastAuditMax = -1;

    for (let it = 0; it < ITERATIONS; it++) {
      await runAndKill(home, env);
      const at = `iteration ${it}`;
      const fresh = tmpFiles(home).filter((f) => !seenTmp.has(f));   // a temp file the kill left behind: the kill landed inside a write
      fresh.forEach((f) => seenTmp.add(f));
      if (fresh.length > 0) tmpHits++;

      const vault = await Vault.open(p, selectMasterKey(p, env), new Redactor(), systemClock);
      expect(vault.state, `${at}: ${vault.lockedReason}`).toBe("unlocked");
      const vn = Number(vault.resolveField("w6", "default", "n")?.value);
      expect(vn, at).toBeGreaterThanOrEqual(lastVault);
      lastVault = vn;

      const kvFile = join(p.state, "kv", "w6.json");
      const r = readDurable(kvFile, { parse: parsePlainObject });
      expect(r.state, `${at}: kv file`).toBe("ok");
      const kn = Number((r as { value: Record<string, { value: string }> }).value.n?.value);
      expect(kn, at).toBeGreaterThanOrEqual(lastKv);
      lastKv = kn;

      if (await new AuditLog(p, () => config, new Redactor(), systemClock).repairTail()) tailCuts++;
      const lines = readdirSync(p.audit).filter((f) => f.endsWith(".jsonl")).sort()
        .flatMap((f) => readFileSync(join(p.audit, f), "utf8").split("\n").filter((l) => l !== "").map((l) => `${f}: ${l}`));
      let lastAudit = -1;   // the day files are read whole each time, so the values rise from the first line
      for (const l of lines) {
        const text = l.slice(l.indexOf(": ") + 2);
        let rec: { note?: string };
        try { rec = JSON.parse(text); } catch { throw new Error(`${at}: audit line does not parse: ${l.slice(0, 80)}`); }
        const n = Number(/^n=(\d+)$/.exec(rec.note ?? "")?.[1]);
        expect(n, `${at}: audit n`).toBeGreaterThan(lastAudit);
        lastAudit = n;
      }
      expect(lastAudit, `${at}: audit lost lines`).toBeGreaterThanOrEqual(lastAuditMax);
      lastAuditMax = lastAudit;
      expect(corruptFiles(home), `${at}: .corrupt- files`).toEqual([]);
    }
    process.stderr.write(`kill tally: ${tmpHits} of ${ITERATIONS} iterations left a temp file (kill inside a write), ${tailCuts} had the audit tail cut
`);
    if (!TORN) expect(tmpHits + tailCuts, "kills must land inside write windows").toBeGreaterThanOrEqual(MIN_WINDOW_HITS);
    expect(existsSync(join(p.state, "kv", "w6.json"))).toBe(true);
    expect(lastVault).toBeGreaterThan(0);
  }, 300_000);
});
