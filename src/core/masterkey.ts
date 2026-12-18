import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRAND } from "../brand.js";
import { REPAIR_TEXT, copyAside, syncFolder, writeDurable, type DurableFs, type RepairReporter } from "./durable.js";
import type { Paths } from "./paths.js";
import { nativeDpapi, type NativeDpapi } from "./dpapi-native.js";
import { runPowerShell } from "./powershell.js";

export interface MasterKeyProvider {
  kind: "dpapi" | "env" | "file" | "secret-file";
  /** The stored key, or undefined when none exists yet. Throws when a key exists but cannot be read. */
  load(): Promise<Buffer | undefined>;
  /** Creates and persists a key. Never replaces an existing master file; throws unless the stored key reads back identical. */
  create(): Promise<Buffer>;
  /** Called once the vault opened with the key `load` returned: only then is that key proven right, so a `.bak` may be refreshed from it. */
  confirm?(): void;
}

type Runner = typeof runPowerShell;
const KEY_BYTES = 32;

function parseKey(b64: string, what: string): Buffer {
  const k = Buffer.from(b64.trim(), "base64");
  if (k.length !== KEY_BYTES) throw new Error(`${what} must be ${KEY_BYTES} bytes (base64)`);
  return k;
}

const DPAPI_WRAP =
  "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))";
const DPAPI_UNWRAP = DPAPI_WRAP.replace("]::Protect(", "]::Unprotect(");

/** Runs a DPAPI script and returns its base64 output, rejecting empty or non-base64 output. */
async function dpapi(run: Runner, script: string, input: Buffer, native?: NativeDpapi): Promise<string> {
  // The native call first (milliseconds); PowerShell when it is not there or fails, so a key is never out of reach.
  if (native) {
    try { return (script === DPAPI_WRAP ? native.protect(input) : native.unprotect(input)).toString("base64"); } catch { /* PowerShell below */ }
  }
  const r = await run(script, { stdin: input.toString("base64"), timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`DPAPI call failed (exit ${r.code})`);
  const out = r.stdout.trim();
  if (!out || out.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(out)) throw new Error("DPAPI call returned unusable output");
  return out;
}

/**
 * Writes `content` to a temp file, fsyncs it and links it into place, which fails if `file` already exists, so a
 * master key is never overwritten. The folder is fsynced after the link. Returns false when another writer got there first.
 */
function createExclusive(file: string, content: string, mode?: number): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
    syncFolder(nodeFs as unknown as DurableFs, dirname(file));
    return true;
  } finally {
    try { unlinkSync(tmp); } catch { /* best effort */ }
  }
}

/** Appended to the main file's error when its `.bak` did not give a key either. */
export const KEY_BACKUP_FAILED = "; its backup did not open either";

/** A key file (`master.key` or `master.dpapi`) with its `.bak` copy. `decode` throws when the text is not a usable key. */
interface KeyFile { file: string; mode?: number; decode: (text: string) => Promise<Buffer> }

function readIfExists(path: string): Buffer | undefined {
  try { return readFileSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;   // unreadable is not damaged: never restore over a file that may be fine
  }
}

/**
 * Keeps a copy of a key file as `.bak`. `refresh` false (the file only decoded): written only when there is none, because
 * a flipped character can still decode to 32 bytes and must not replace the one good copy. `refresh` true (the vault
 * opened with this key, so it is right): also written when the bytes differ.
 */
function keepBackup(k: KeyFile, bytes: Buffer, refresh = false): void {
  const bak = `${k.file}.bak`;
  try {
    const current = readIfExists(bak);
    if (current !== undefined && (!refresh || current.equals(bytes))) return;
  } catch { return; }   // unreadable .bak: left alone, tried again on the next load
  try { writeDurable(bak, bytes, { ...(k.mode === undefined ? {} : { mode: k.mode }) }); } catch { /* tried again on the next load */ }
}

/**
 * Loads the key from the main file, else from `.bak` once (W8: a key is never silently replaced).
 * - main good: its key (and a `.bak` is made when there is none yet).
 * - main missing and no `.bak`: undefined, so a first run creates a key.
 * - main missing or damaged and `.bak` good: the damaged file is copied to `<file>.corrupt-<time>`, the main file is
 *   rewritten from `.bak`, and a `restored` repair is reported.
 * - otherwise: throws the main file's error, naming the backup when there was one.
 */
function loadKeyFile(k: KeyFile, onRepair?: RepairReporter): { load: () => Promise<Buffer | undefined>; confirm: () => void } {
  let proven: Buffer | undefined;   // the main file's bytes when they decoded: refreshed into .bak once the vault opens
  const load = async (): Promise<Buffer | undefined> => {
    proven = undefined;
    const main = readIfExists(k.file);
    let mainError: Error | undefined;
    if (main !== undefined) {
      try {
        const key = await k.decode(main.toString("utf8"));
        keepBackup(k, main);
        proven = main;
        return key;
      } catch (e) {
        mainError = e instanceof Error ? e : new Error(String(e));
      }
    }
    const bak = readIfExists(`${k.file}.bak`);
    if (bak === undefined) {
      if (mainError) throw mainError;
      return undefined;
    }
    let key: Buffer;
    try { key = await k.decode(bak.toString("utf8")); } catch {
      throw new Error(`${mainError ? mainError.message : `${k.file} is missing`}${KEY_BACKUP_FAILED}`);
    }
    if (main !== undefined) {
      if (main.equals(bak)) return key;   // the same bytes opened on a second try: a passing failure (e.g. DPAPI), not damage
      // .bak may be an older key: a passing failure must not replace a good main file with it. Try the main file once more.
      try { return await k.decode(main.toString("utf8")); } catch { /* damaged: restore from .bak below */ }
    }
    const now = Date.now();
    const why = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? (e instanceof Error ? e.message : String(e));
    const report = (corrupt: string, text: string): void => {
      try { onRepair?.({ file: k.file, kind: "restored", corrupt, at: new Date(now).toISOString(), text }); } catch { /* reporting never blocks the key */ }
    };
    let corrupt: string | undefined;
    if (main !== undefined) {
      try { corrupt = copyAside(k.file, now); } catch (e) {
        // The damaged bytes stay only at the main file: leave it as it is and use the backup's key.
        report(k.file, `${k.file} could not be read and could not be copied aside (${why(e)}), so it was left in place; `
          + `the key was read from its previous version (${k.file}.bak)`);
        return key;
      }
    }
    let text = corrupt ? REPAIR_TEXT.restored(k.file, corrupt) : `${k.file} was missing and was restored from its previous version`;
    try {
      writeDurable(k.file, bak, { ...(k.mode === undefined ? {} : { mode: k.mode }) });
    } catch (e) {
      text = `${k.file} could not be read${corrupt ? ` (the damaged copy is ${corrupt})` : ""} and restoring it from its previous version `
        + `failed (${why(e)}); the key was read from ${k.file}.bak`;
    }
    report(corrupt ?? "(the file was missing)", text);
    return key;
  };
  return { load, confirm: () => { if (proven) keepBackup(k, proven, true); } };
}

/** `store` returns the file content it linked into place, or false when another writer got there first. */
async function createVerified(
  load: () => Promise<Buffer | undefined>, store: (k: Buffer) => Promise<string | false>, keep: (content: string) => void,
): Promise<Buffer> {
  const k = randomBytes(KEY_BYTES);
  const content = await store(k);
  if (content === false) {
    const winner = await load(); // lost a race: use the key the other process stored
    if (!winner) throw new Error("master key file exists but could not be read");
    return winner;
  }
  keep(content);
  const back = await load();
  if (!back || !back.equals(k)) throw new Error("the new master key did not read back identical; refusing to use it");
  return k;
}

/**
 * The secret file a master key may be read from: `${envPrefix}_MASTER_KEY_FILE` resolved to an absolute path, else the
 * conventional Docker secret path off Windows (whether it exists or not). The browser guards keep pages away from it (J15).
 */
export function masterKeyFilePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const explicit = env[`${BRAND.envPrefix}_MASTER_KEY_FILE`];
  if (explicit) return resolve(explicit);
  return platform !== "win32" ? `/run/secrets/${BRAND.cli}_master_key` : undefined;
}

export function selectMasterKey(
  p: Paths,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: Runner = runPowerShell,
  onRepair?: RepairReporter,
): MasterKeyProvider {
  const fromEnv = env[`${BRAND.envPrefix}_MASTER_KEY`];
  if (fromEnv) {
    const key = (): Buffer => parseKey(fromEnv, `${BRAND.envPrefix}_MASTER_KEY`);
    return { kind: "env", load: async () => key(), create: async () => key() };
  }
  // A Docker/Kubernetes secret: named explicitly (any platform) or at the conventional path (not on Windows).
  // Sonbal only reads it; the platform that mounts the secret owns it.
  const explicit = env[`${BRAND.envPrefix}_MASTER_KEY_FILE`];
  const secretFile = masterKeyFilePath(env, platform);
  if (secretFile && (explicit || existsSync(secretFile))) {
    const what = `master key secret file ${secretFile}`;
    const load = async (): Promise<Buffer | undefined> => {
      let text: string;
      try { text = readFileSync(secretFile, "utf8"); } catch (e) {
        throw new Error(`cannot read ${what}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
      return parseKey(text, what);
    };
    const create = async (): Promise<Buffer> => (await load())!;
    return { kind: "secret-file", load, create };
  }
  // A test's own runner means PowerShell is what is under test: the native call is only taken with the real one.
  const native = platform === "win32" && run === runPowerShell ? nativeDpapi(platform) : undefined;
  // file and dpapi: the key file is created by an exclusive link and kept as `.bak` too (both written durably).
  const k: KeyFile = platform === "win32"
    ? {
      file: join(p.vault, "master.dpapi"),
      decode: async (text) => parseKey(await dpapi(run, DPAPI_UNWRAP, Buffer.from(text.trim(), "base64"), native), "DPAPI master key"),
    }
    : { file: join(p.vault, "master.key"), mode: 0o600, decode: async (text) => parseKey(text, "master.key") };
  const { load, confirm } = loadKeyFile(k, onRepair);
  const wrap = async (key: Buffer): Promise<string> => (platform === "win32" ? dpapi(run, DPAPI_WRAP, key, native) : key.toString("base64"));
  return {
    kind: platform === "win32" ? "dpapi" : "file",
    load,
    confirm,
    create: () => createVerified(
      load,
      async (key) => { const content = await wrap(key); return createExclusive(k.file, content, k.mode) ? content : false; },
      (content) => keepBackup(k, Buffer.from(content, "utf8")),
    ),
  };
}
