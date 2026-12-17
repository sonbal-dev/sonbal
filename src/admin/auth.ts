// Admin page access: single-use links (10 minutes) that turn into a session cookie. Only hashes of session
// cookies are stored (state/admin-sessions.json), so the file alone cannot be used to log in.
//
// Sessions have a scope. A link handed to an MCP client (secret_request's address) makes a "keys" session: it can enter
// keys and view pages, but cannot decide trades or change trade settings. Links the daemon opens itself and the CLI's
// `open` make "full" sessions. A keys session that opens a full link becomes full. A stored session without a scope
// (written before scopes existed) counts as keys.
//
// Hub (server) mode makes sessions only from the owner's sign-in: full scope, 30 days (local sessions last 7).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { AsideHold, readDurable, writeDurable, type RepairReporter } from "../core/durable.js";
import type { Logger } from "../core/log.js";
import type { Paths } from "../core/paths.js";
import type { Clock } from "../core/types.js";

export const COOKIE_NAME = "sb_admin";
const LINK_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 7 * 86_400_000;
/** How long an owner sign-in lasts in server mode (design 6.4). */
export const SERVER_SESSION_TTL_MS = 30 * 86_400_000;
const MAX_SESSIONS = 50;
/** admin-sessions.json is readable by the user only. */
const SESSIONS_MODE = 0o600;

export type Scope = "keys" | "full";

interface Session { h: string; exp: number; scope: Scope }

function parseSessions(text: string): Session[] {
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) throw new Error("not a list");
  return v
    .filter((x): x is { h: string; exp: number; scope?: unknown } => typeof x?.h === "string" && typeof x?.exp === "number")
    .map((x) => ({ h: x.h, exp: x.exp, scope: x.scope === "full" ? "full" : "keys" }));
}
const validSessions = (b: Buffer): boolean => { try { parseSessions(b.toString("utf8")); return true; } catch { return false; } };

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");

export class AdminAuth {
  private readonly links = new Map<string, { target: string; expires: number; scope: Scope }>();
  private sessions: Session[];
  private readonly file: string;
  private readonly hold: AsideHold;

  constructor(p: Paths, private readonly clock: Clock, onRepair?: RepairReporter, private readonly log?: Pick<Logger, "warn">) {
    this.file = join(p.state, "admin-sessions.json");
    this.hold = new AsideHold(this.file, () => clock.now(), onRepair);
    this.sessions = this.load();
  }

  /** The stored sessions; a damaged file is restored from its previous version or reset, and reported (never silently empty). */
  private load(): Session[] {
    try {
      const r = readDurable(this.file, { parse: parseSessions, onRepair: this.hold.report, now: () => this.clock.now(), mode: SESSIONS_MODE });
      return r.state === "ok" || r.state === "restored" ? r.value : [];
    } catch { return []; }   // unreadable (e.g. locked by another program): nobody is signed in until it can be read
  }

  /** `revoked`: sessions were taken away, so no previous version (.bak) may keep them: written without one, and it is deleted. */
  private save(revoked = false): void {
    // First, even when the write below is held: a .bak left with revoked sessions would bring them back after a restart.
    if (revoked) {
      try { rmSync(`${this.file}.bak`, { force: true }); } catch (e) {   // Windows: EPERM/EBUSY while another program holds it
        this.log?.warn(`${this.file}.bak could not be deleted (${(e as NodeJS.ErrnoException).code ?? String(e)}); signed-out sessions may come back after a restart`);
      }
    }
    // A damaged file that could not be set aside is kept as it is: sessions then live in memory only (the repair report
    // said so) until it can be copied aside, which is tried again at every save.
    try { this.hold.release(); } catch { return; }
    writeDurable(this.file, JSON.stringify(this.sessions), { backup: !revoked, mode: SESSIONS_MODE, valid: (b) => validSessions(b) });
  }

  /** A link token for `target` (a path on the admin server), valid once for 10 minutes, making a `scope` session. */
  oneTime(target: string, scope: Scope): string {
    const now = this.clock.now();
    for (const [t, l] of this.links) if (l.expires <= now) this.links.delete(t);
    const token = randomBytes(24).toString("base64url");
    this.links.set(token, { target, expires: now + LINK_TTL_MS, scope });
    return token;
  }

  /** Uses a token up. Returns its target and scope, or undefined when unknown, used or expired. */
  consume(token: string): { target: string; scope: Scope } | undefined {
    const l = this.links.get(token);
    if (!l) return undefined;
    this.links.delete(token);
    return l.expires > this.clock.now() ? { target: l.target, scope: l.scope } : undefined;
  }

  /** A new session cookie value, valid for `ttlMs`; only its hash is kept. */
  newSession(scope: Scope, ttlMs: number = SESSION_TTL_MS): string {
    const cookie = randomBytes(32).toString("base64url");
    const now = this.clock.now();
    this.sessions = [...this.sessions.filter((s) => s.exp > now), { h: hash(cookie), exp: now + ttlMs, scope }].slice(-MAX_SESSIONS);
    this.save();
    return cookie;
  }

  private find(cookie: string | undefined): Session | undefined {
    if (!cookie) return undefined;
    const h = Buffer.from(hash(cookie));
    const now = this.clock.now();
    let found: Session | undefined;
    for (const s of this.sessions) {
      const b = Buffer.from(s.h);
      if (b.length === h.length && timingSafeEqual(b, h) && s.exp > now) found = s;
    }
    return found;
  }

  /** The scope of a live session cookie, or undefined when it is not one. */
  scopeOf(cookie: string | undefined): Scope | undefined {
    return this.find(cookie)?.scope;
  }

  valid(cookie: string | undefined): boolean {
    return this.find(cookie) !== undefined;
  }

  /** Ends the session of this cookie (sign out in one browser); the others stay. */
  end(cookie: string | undefined): void {
    if (!cookie) return;
    const h = hash(cookie);
    const kept = this.sessions.filter((s) => s.h !== h);
    if (kept.length === this.sessions.length) return;
    this.sessions = kept;
    this.save(true);
  }

  /** Ends every session (the owner password was replaced). */
  clear(): void {
    this.sessions = [];
    this.save(true);
  }

  /** Makes a live session full (it opened a full link). */
  upgrade(cookie: string | undefined): void {
    const s = this.find(cookie);
    if (!s || s.scope === "full") return;
    s.scope = "full";
    this.save();
  }
}
