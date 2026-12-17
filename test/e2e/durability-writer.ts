// Child of durability.test.ts: keeps writing the vault, kv and the audit log until it is killed.
// Run as `node writer.mjs <home> [--torn=vault|kv|audit]` with the master key in the environment.
// --torn=vault|kv|audit tears exactly that store (rewritten in place in two halves, with a gap); the others use the real durable path.
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../../src/core/audit.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { ensureDirs, paths } from "../../src/core/paths.js";
import { selectMasterKey } from "../../src/core/masterkey.js";
import { KvStore } from "../../src/core/kv.js";
import { Redactor } from "../../src/core/redact.js";
import { systemClock } from "../../src/core/types.js";
import { Vault } from "../../src/core/vault.js";

const home = process.argv[2]!;
const torn = /^--torn=(vault|kv|audit)$/.exec(process.argv.find((a) => a.startsWith("--torn")) ?? "")?.[1];
const p = paths(home);
ensureDirs(p);
const redactor = new Redactor();
const vault = await Vault.open(p, selectMasterKey(p), redactor, systemClock);
if (vault.state !== "unlocked") throw new Error(`vault locked: ${vault.lockedReason}`);
const kv = new KvStore(p, vault, systemClock);
const config = { ...DEFAULT_CONFIG, timezone: "UTC" };
const audit = new AuditLog(p, () => config, redactor, systemClock);

const spin = (ms: number): void => { const end = performance.now() + ms; while (performance.now() < end) { /* widen the torn window */ } };
const SESSION = { client: "w6", id: "w6", route: "local" as const };

let i = Number(vault.resolveField("w6", "default", "n")?.value ?? -1) + 1;
for (let first = true; ; first = false, i++) {
  await vault.set("w6", "default", "n", String(i), { source: "cli", secret: false });
  if (torn === "vault") {
    // vault.json rewritten in place with its own bytes: a kill between the two halves leaves a truncated file.
    const file = join(p.vault, "vault.json");
    const bytes = readFileSync(file);
    const half = bytes.length >> 1;
    const fd = openSync(file, "w");
    writeSync(fd, bytes, 0, half);
    spin(2);
    writeSync(fd, bytes, half, bytes.length - half);
    closeSync(fd);
  }
  if (torn === "kv") {
    // The kv file written in place: a kill between the two halves leaves a truncated file.
    mkdirSync(join(p.state, "kv"), { recursive: true });
    const text = JSON.stringify({ n: { value: String(i) } });
    const fd = openSync(join(p.state, "kv", "w6.json"), "w");
    writeSync(fd, text.slice(0, 5));
    spin(2);
    writeSync(fd, text.slice(5));
    closeSync(fd);
  } else {
    await kv.set("w6", "n", String(i));
  }
  if (torn === "audit") {
    // The audit line in two writes, with the first half left on disk for a moment.
    mkdirSync(p.audit, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify({ ts: new Date().toISOString(), id: `a_${i}`, session: SESSION, effect: "read", note: `n=${i}` }) + "\n";
    const fd = openSync(join(p.audit, `${day}.jsonl`), "a");
    writeSync(fd, line.slice(0, 20));
    spin(2);
    writeSync(fd, line.slice(20));
    closeSync(fd);
  } else {
    await audit.write({ session: SESSION, effect: "read", note: `n=${i}` });
  }
  if (first) process.stdout.write("ready\n");
}
