// Key backup and restore. A backup file holds every key the vault keeps (not the gateway's internal namespaces),
// encrypted with a passphrase the owner chooses: scrypt derives the key, AES-256-GCM seals the JSON. The file can sit
// anywhere (a USB stick, a password manager attachment): without the passphrase it opens nothing, and it does not
// depend on the master key, so a hub whose disk or master key is lost can be rebuilt from it.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { BRAND } from "../brand.js";
import { SonbalError } from "./types.js";
import type { SecretSource, Vault } from "./vault.js";
import { isInternalNs } from "./vault.js";

export const BACKUP_FORMAT = `${BRAND.cli}-key-backup`;
/** A passphrase shorter than this is refused: the file may travel, and scrypt only slows guessing down. */
export const PASSPHRASE_MIN = 12;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
/** A backup file larger than this is not a backup (the vault is a few hundred keys at most). */
export const BACKUP_MAX_BYTES = 8 * 1024 * 1024;

export interface BackupEntry { connector: string; profile: string; field: string; value: string; secret: boolean }
export interface RestoreResult { added: number; replaced: number; kept: number; created_at: string }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function checkPassphrase(p: unknown): string {
  if (typeof p !== "string" || p.length < PASSPHRASE_MIN) {
    throw new SonbalError("bad_request", `The backup passphrase must be at least ${PASSPHRASE_MIN} characters.`);
  }
  return p;
}

/** Every key in the vault, with its value (internal namespaces left out). */
export function vaultEntries(vault: Pick<Vault, "list" | "resolveField">): BackupEntry[] {
  const out: BackupEntry[] = [];
  for (const info of vault.list()) {
    if (isInternalNs(info.connector)) continue;
    const e = vault.resolveField(info.connector, info.profile, info.field);
    if (e === undefined || e.id !== info.id) continue;
    out.push({ connector: info.connector, profile: info.profile, field: info.field, value: e.value, secret: info.secret });
  }
  return out;
}

const derive = (passphrase: string, salt: Buffer): Buffer => scryptSync(passphrase, salt, 32, SCRYPT);

/** The backup file's text. */
export function makeBackup(entries: BackupEntry[], passphrase: string, createdAt: string): string {
  checkPassphrase(passphrase);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", derive(passphrase, salt), iv);
  c.setAAD(Buffer.from(BACKUP_FORMAT, "utf8"));
  const data = Buffer.concat([c.update(JSON.stringify({ created_at: createdAt, entries }), "utf8"), c.final()]);
  return JSON.stringify({
    format: BACKUP_FORMAT, v: 1, created_at: createdAt, count: entries.length,
    kdf: { name: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64") },
    iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64"),
  }, null, 1) + "\n";
}

/** Opens a backup file's text; a wrong passphrase and a damaged file both say so (they cannot be told apart). */
export function openBackup(text: string, passphrase: string): { created_at: string; entries: BackupEntry[] } {
  if (text.length > BACKUP_MAX_BYTES) throw new SonbalError("bad_request", "This file is too large to be a key backup.");
  let f: unknown;
  try { f = JSON.parse(text); } catch { throw new SonbalError("bad_request", "This file is not a key backup (not JSON)."); }
  if (!isObj(f) || f.format !== BACKUP_FORMAT || f.v !== 1 || !isObj(f.kdf) || f.kdf.name !== "scrypt"
    || typeof f.kdf.salt !== "string" || typeof f.iv !== "string" || typeof f.tag !== "string" || typeof f.data !== "string") {
    throw new SonbalError("bad_request", `This file is not a ${BRAND.product} key backup.`);
  }
  const { N, r, p } = f.kdf;
  if (N !== SCRYPT.N || r !== SCRYPT.r || p !== SCRYPT.p) throw new SonbalError("bad_request", "This backup uses scrypt settings this version does not read.");
  let plain: unknown;
  try {
    const d = createDecipheriv("aes-256-gcm", derive(passphrase, Buffer.from(f.kdf.salt, "base64")), Buffer.from(f.iv, "base64"));
    d.setAAD(Buffer.from(BACKUP_FORMAT, "utf8"));
    d.setAuthTag(Buffer.from(f.tag, "base64"));
    plain = JSON.parse(Buffer.concat([d.update(Buffer.from(f.data, "base64")), d.final()]).toString("utf8"));
  } catch {
    throw new SonbalError("bad_request", "The backup did not open: the passphrase is wrong, or the file was changed.");
  }
  if (!isObj(plain) || !Array.isArray(plain.entries)) throw new SonbalError("bad_request", "The backup opened but holds no key list.");
  const entries = plain.entries.filter((e): e is BackupEntry => isObj(e)
    && typeof e.connector === "string" && typeof e.profile === "string" && typeof e.field === "string"
    && typeof e.value === "string" && typeof e.secret === "boolean" && !isInternalNs(e.connector));
  return { created_at: typeof plain.created_at === "string" ? plain.created_at : "", entries };
}

/**
 * Stores a backup's keys. A key the vault already has stays as it is unless `replace` (then the backup's value wins).
 * Secret values are registered with the redactor by the vault.
 */
export async function restoreBackup(vault: Pick<Vault, "list" | "set">, entries: BackupEntry[], replace: boolean, source: SecretSource = "import"): Promise<Omit<RestoreResult, "created_at">> {
  const have = new Set(vault.list().map((e) => e.id));
  let added = 0, replaced = 0, kept = 0;
  for (const e of entries) {
    const id = `${e.connector}.${e.profile}.${e.field}`;
    if (have.has(id) && !replace) { kept++; continue; }
    await vault.set(e.connector, e.profile, e.field, e.value, { source, secret: e.secret });
    if (have.has(id)) replaced++; else added++;
  }
  return { added, replaced, kept };
}
