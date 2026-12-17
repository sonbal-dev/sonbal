// Hub mode: the owner's password, the setup codes that set it, the global sign-in lockout (design 6.1, 6.4), and the
// small helpers the login flow needs: whether a request came over HTTPS (for the cookie's Secure flag) and a safe
// "next" path to return to after signing in.
//
// Only a scrypt hash of the password is stored (state/server/owner.json). Setup codes live in memory only, single use,
// 30 minutes; the newest one replaces any older one.
//
// Failed sign-ins share one counter for every source (behind a tunnel the client address cannot be trusted): every
// 5th failure locks sign-in for twice as long as the last lock, starting at 60 s, at most 24 hours. Someone on the
// internet can keep that lock on, so the owner always has two ways back that the lock does not touch, both on the hub
// itself: `server set-password` (over the daemon's token-protected pipe) and `server setup-code`. Both clear the lock.
// Setup codes have their own counter: 5 wrong codes end the current code, so a code cannot be guessed, and they never
// lock sign-in.
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { BRAND } from "../brand.js";
import type { Logger } from "../core/log.js";
import type { Paths } from "../core/paths.js";
import type { Clock } from "../core/types.js";
import { writeDurable } from "../core/durable.js";

export const SETUP_CODE_TTL_MS = 30 * 60_000;
export const PASSWORD_MIN_CHARS = 8;
const PASSWORD_MAX_CHARS = 1024;
const LOCK_EVERY = 5;
const LOCK_FIRST_MS = 60_000;
const LOCK_MAX_MS = 24 * 3_600_000;
/** Wrong attempts that end the current setup code. */
const CODE_TRIES = 5;
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
/** 32 characters without 0, 1, I and O, so a code read from a log is not mistyped. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
const NEXT_MAX_CHARS = 2048;

/**
 * Why a password was refused. `bad_code`: a live code exists and this was not it (counted); `no_code`: no code is
 * live (none issued, used, ended after wrong tries, or expired earlier).
 */
export class OwnerError extends Error {
  constructor(readonly code: "bad_code" | "no_code" | "expired" | "short" | "long", message: string) {
    super(message);
  }
}

interface StoredHash { salt: string; hash: string; N: number; r: number; p: number }

const sha256 = (s: string): Buffer => createHash("sha256").update(s).digest();
const normalizeCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, "");
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function derive(password: string, salt: Buffer, o: { N: number; r: number; p: number }): Promise<Buffer> {
  const options: ScryptOptions = { N: o.N, r: o.r, p: o.p, maxmem: SCRYPT_MAXMEM };
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, HASH_BYTES, options, (e, key) => (e ? reject(e) : resolve(key)));
  });
}

/** The line the daemon logs on a first hub start with no owner password (the code is single use, so not masked). */
export function setupCodeLine(code: string): string {
  return `Setup code: ${code} (valid ${SETUP_CODE_TTL_MS / 60_000} minutes; run "${BRAND.cli} server setup-code" for a new one)`;
}

export class OwnerAccount {
  private readonly file: string;
  private stored: StoredHash | undefined;
  private code: { hash: Buffer; expires: number; wrong: number } | undefined;
  private failures = 0;
  private lockedUntil = 0;
  /** Checks run one at a time, so parallel guesses cannot all slip in before a lock. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly changed: Array<() => void> = [];

  constructor(p: Paths, private readonly clock: Clock, private readonly log: Logger) {
    this.file = join(p.state, "server", "owner.json");
    this.stored = this.load();
  }

  private load(): StoredHash | undefined {
    if (!existsSync(this.file)) return undefined;
    try {
      const v: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      const s = (v as { scrypt?: Partial<StoredHash> } | null)?.scrypt;
      const int = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0;
      if (!s || typeof s.salt !== "string" || typeof s.hash !== "string" || !int(s.N) || !int(s.r) || !int(s.p)) {
        throw new Error("it does not hold a scrypt hash");
      }
      return { salt: s.salt, hash: s.hash, N: s.N, r: s.r, p: s.p };
    } catch (e) {
      this.log.warn(`${this.file} is unreadable (${errorText(e)}); the owner password counts as not set until it is set again with a setup code`);
      return undefined;
    }
  }

  private save(s: StoredHash): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeDurable(this.file, JSON.stringify({ scrypt: s }), { mode: 0o600 });
  }

  hasPassword(): boolean {
    return this.stored !== undefined;
  }

  /** Runs `fn` after every password set or replacement (the admin page ends its sessions there). */
  onPasswordChange(fn: () => void): void {
    this.changed.push(fn);
  }

  /**
   * A new single-use code (30 minutes) that sets or replaces the password; it replaces any earlier code. Only the hub
   * itself issues one (daemon start, `server setup-code`), so it also clears the sign-in lock.
   */
  newSetupCode(): string {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    this.code = { hash: sha256(code), expires: this.clock.now() + SETUP_CODE_TTL_MS, wrong: 0 };
    this.reset();
    return code;
  }

  /** Sets the password without a setup code: for `server set-password` over the daemon pipe only. Clears the lock. */
  replacePassword(password: string): Promise<void> {
    return this.serial(async () => {
      await this.store(password);
      this.code = undefined;   // a waiting setup code would replace the password just set
      this.log.info("owner password set from the CLI; the sign-in lock is cleared");
    });
  }

  /** Seconds left of a sign-in lock, or undefined when not locked. */
  lockedFor(): number | undefined {
    const left = this.lockedUntil - this.clock.now();
    return left > 0 ? Math.ceil(left / 1000) : undefined;
  }

  setPassword(code: string, password: string): Promise<void> {
    return this.serial(() => this.set(code, password));
  }

  verify(password: string): Promise<{ ok: true } | { ok: false; wait_s?: number }> {
    return this.serial(() => this.check(password));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Counts a failure; returns the lock in seconds when this one starts a lock. */
  private fail(): number | undefined {
    this.failures++;
    if (this.failures % LOCK_EVERY !== 0) return undefined;
    const ms = Math.min(LOCK_MAX_MS, LOCK_FIRST_MS * 2 ** (this.failures / LOCK_EVERY - 1));
    this.lockedUntil = this.clock.now() + ms;
    this.log.warn(`owner sign-in locked for ${ms / 1000} s after ${this.failures} failed attempts; `
      + `"${BRAND.cli} server set-password" or "${BRAND.cli} server setup-code" on the hub clears the lock`);
    return ms / 1000;
  }

  private reset(): void {
    this.failures = 0;
    this.lockedUntil = 0;
  }

  /** Checked even while sign-in is locked: a code comes from the hub itself, and it is how the owner gets back in. */
  private async set(code: string, password: string): Promise<void> {
    const again = `Run "${BRAND.cli} server setup-code" on the hub for a new one.`;
    const c = this.code;
    if (!c) throw new OwnerError("no_code", `No setup code is waiting (it was used, ended or never issued). ${again}`);
    const given = sha256(normalizeCode(typeof code === "string" ? code : ""));
    if (!timingSafeEqual(c.hash, given)) {
      if (++c.wrong >= CODE_TRIES) {
        this.code = undefined;
        this.log.warn(`the setup code was ended after ${CODE_TRIES} wrong attempts; run "${BRAND.cli} server setup-code" on the hub for a new one`);
      }
      throw new OwnerError("bad_code", `The setup code is wrong or was already used. ${again}`);
    }
    if (c.expires <= this.clock.now()) {
      this.code = undefined;
      throw new OwnerError("expired", `The setup code expired (codes are valid ${SETUP_CODE_TTL_MS / 60_000} minutes). ${again}`);
    }
    const replaced = this.stored !== undefined;
    await this.store(password);   // a refused password leaves the code usable
    this.code = undefined;
    this.log.info(`owner password ${replaced ? "replaced" : "set"} with a setup code`);
  }

  /** Checks, hashes and saves a new password; clears the sign-in lock and tells the listeners. */
  private async store(password: string): Promise<void> {
    const chars = typeof password === "string" ? [...password].length : 0;
    if (chars < PASSWORD_MIN_CHARS) throw new OwnerError("short", `The password must be at least ${PASSWORD_MIN_CHARS} characters.`);
    if (chars > PASSWORD_MAX_CHARS) throw new OwnerError("long", `The password must be at most ${PASSWORD_MAX_CHARS} characters.`);
    const salt = randomBytes(SALT_BYTES);
    const hash = await derive(password, salt, SCRYPT);
    const next: StoredHash = { salt: salt.toString("base64"), hash: hash.toString("base64"), ...SCRYPT };
    this.save(next);
    this.stored = next;
    this.reset();
    for (const fn of this.changed) {
      try { fn(); } catch (e) { this.log.error(`after the owner password changed: ${errorText(e)}`); }
    }
  }

  private async check(password: string): Promise<{ ok: true } | { ok: false; wait_s?: number }> {
    const s = this.stored;
    if (!s) return { ok: false };
    const locked = this.lockedFor();
    if (locked !== undefined) return { ok: false, wait_s: locked };
    let ok = false;
    if (typeof password === "string" && [...password].length <= PASSWORD_MAX_CHARS) {
      const want = Buffer.from(s.hash, "base64");
      const got = await derive(password, Buffer.from(s.salt, "base64"), s);
      ok = got.length === want.length && timingSafeEqual(got, want);
    }
    if (ok) {
      this.reset();
      return { ok: true };
    }
    const wait = this.fail();
    return wait === undefined ? { ok: false } : { ok: false, wait_s: wait };
  }
}

/**
 * A path on this site to go to after signing in, or "/" when `next` is anything else: an absolute or
 * protocol-relative URL, a backslash (browsers read it as a slash), a control character, or the sign-in pages.
 */
export function safeNext(next: unknown): string {
  if (typeof next !== "string" || next.length > NEXT_MAX_CHARS) return "/";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /[\x00-\x1f\x7f]/.test(next)) return "/";
  const probe = "http://next.invalid";
  let u: URL;
  try { u = new URL(next, probe); } catch { return "/"; }
  if (u.origin !== probe) return "/";
  if (u.pathname === "/login" || u.pathname === "/setup") return "/";
  return next;
}

/** Where to send a browser that must sign in first, coming back to `next` afterwards. */
export function loginPath(next: string): string {
  return `/login?next=${encodeURIComponent(safeNext(next))}`;
}

/**
 * Whether the request reached the hub over HTTPS: its Host is the public base's host and that base is https, or it
 * came from that host with `x-forwarded-proto: https` (a tunnel or proxy in front of a plain-HTTP listener).
 */
export function isHttps(req: IncomingMessage, publicBase?: string): boolean {
  if (publicBase === undefined) return false;
  let base: URL;
  try { base = new URL(publicBase); } catch { return false; }
  if ((req.headers.host ?? "").toLowerCase() !== base.host.toLowerCase()) return false;
  if (base.protocol === "https:") return true;
  const proto = req.headers["x-forwarded-proto"];
  const first = (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}
