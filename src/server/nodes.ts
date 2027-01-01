// Hub side registry of attached PCs (design 6.5): pairing codes and device tokens.
//
// A pairing code is 8 characters from an unambiguous alphabet, valid 10 minutes, single use; a new code replaces the old
// one and 5 wrong tries void it. It lives in memory only. A device token is 32 random bytes (base64url); only its
// HMAC-SHA256 hash (the same key as OAuth tokens) is kept, in state/server/nodes.json (temp file + rename, mode 0600).
// Token values handed out are registered with the redactor. last_seen / last_request move in memory and reach the disk
// with the next write or flush().
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../core/paths.js";
import type { Redactor } from "../core/redact.js";
import { SonbalError, type Clock } from "../core/types.js";
import type { Vault } from "../core/vault.js";
import { hashToken, loadTokenKey } from "./oauth/store.js";
import { writeDurable } from "../core/durable.js";
import { errorText, isRecord } from "../core/util.js";

export const PAIR_TTL_MS = 600_000;
const PAIR_MAX_TRIES = 5;
const CODE_LENGTH = 8;
/** No 0/O/1/I/L. 31 symbols; 248 is a multiple of 31, so a byte below 248 maps without bias. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const SEEN_WRITE_MS = 60_000;
/** The programs of a PC shown to the owner: the ones used last, forgotten after three months. */
const PROGRAMS_MAX = 30, PROGRAM_KEEP_MS = 90 * 86_400_000, PROGRAM_NAME_MAX = 80;
/** A program on the PC that uses the hub through it (Claude Code, an agent of another make): it needed no approval of its own. */
export interface NodeProgram { name: string; last: number }

export interface NodeRecord {
  id: string;
  name: string;
  token_hash: string;
  paired_at: number;
  last_seen?: number;
  last_request?: string;
  capabilities: string[];
  version: string;
  /** The hub's address as this PC uses it (its hub.url, sent at pairing); links for the PC are built on it. */
  hub_url?: string;
  programs?: NodeProgram[];
}

const isStr = (v: unknown): v is string => typeof v === "string";
const asNode = (v: unknown): NodeRecord | undefined => {
  if (!isRecord(v) || !isStr(v.id) || !isStr(v.name) || !isStr(v.version)) return undefined;
  if (!isStr(v.token_hash) || !/^[0-9a-f]{64}$/.test(v.token_hash)) return undefined;
  if (typeof v.paired_at !== "number" || !Array.isArray(v.capabilities) || !v.capabilities.every(isStr)) return undefined;
  if (v.last_seen !== undefined && typeof v.last_seen !== "number") return undefined;
  if (v.last_request !== undefined && !isStr(v.last_request)) return undefined;
  if (v.hub_url !== undefined && !isStr(v.hub_url)) return undefined;
  const programs = Array.isArray(v.programs) ? v.programs.flatMap((p) => (isRecord(p) && isStr(p.name) && typeof p.last === "number" ? [{ name: p.name, last: p.last }] : [])) : undefined;
  return { ...v, ...(programs !== undefined ? { programs } : {}) } as unknown as NodeRecord;
};

function newCode(): string {
  let out = "";
  while (out.length < CODE_LENGTH) {
    for (const b of randomBytes(16)) {
      if (b < 248 && out.length < CODE_LENGTH) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return out;
}

export class NodeStore {
  private readonly nodes = new Map<string, NodeRecord>();
  private pending?: { code: string; expires: number; tries: number };
  private dirty = false;
  private lastWrite = 0;
  private readonly file: string;

  private constructor(
    private readonly p: Paths,
    private readonly key: Buffer,
    private readonly redactor: Redactor,
    private readonly clock: Clock,
    private readonly warn: (message: string) => void,
  ) {
    this.file = join(p.state, "server", "nodes.json");
  }

  static async open(p: Paths, vault: Vault, redactor: Redactor, clock: Clock, warn: (message: string) => void = () => {}): Promise<NodeStore> {
    const say = (m: string): void => { try { warn(m); } catch { /* a broken log never breaks the store */ } };
    const key = await loadTokenKey(vault, redactor, say);
    const s = new NodeStore(p, key, redactor, clock, say);
    s.load();
    return s;
  }

  /** Makes a new pairing code; any earlier one stops working. */
  pairCode(): { code: string; expires: number } {
    const code = newCode();
    const expires = this.clock.now() + PAIR_TTL_MS;
    this.pending = { code, expires, tries: 0 };
    return { code, expires };
  }

  pair(code: string, info: { name: string; version: string; capabilities: string[]; hub_url?: string }): { node_id: string; device_token: string } {
    if (!isRecord(info) || !isStr(info.name) || !info.name || !isStr(info.version) || !Array.isArray(info.capabilities) || !info.capabilities.every(isStr)) {
      throw new SonbalError("bad_request", "name, version and capabilities are required");
    }
    const bad = new SonbalError("bad_request", "pairing code is wrong or expired");
    const pend = this.pending;
    if (!pend) throw bad;
    if (this.clock.now() >= pend.expires) { this.pending = undefined; throw bad; }
    const a = Buffer.from(String(code).toUpperCase().padEnd(CODE_LENGTH).slice(0, CODE_LENGTH), "utf8");
    const b = Buffer.from(pend.code, "utf8");
    const same = String(code).length === CODE_LENGTH && a.length === b.length && timingSafeEqual(a, b);
    if (!same) {
      if (++pend.tries >= PAIR_MAX_TRIES) this.pending = undefined;
      throw bad;
    }
    this.pending = undefined;
    // Used up: masked from now on (not while it waits, when the admin page and the CLI still show it).
    this.redactor.register(pend.code);
    let id: string;
    do id = randomBytes(8).toString("base64url"); while (this.nodes.has(id));
    const device_token = randomBytes(32).toString("base64url");
    this.redactor.register(device_token);
    this.nodes.set(id, {
      id, name: info.name, token_hash: hashToken(this.key, device_token), paired_at: this.clock.now(),
      capabilities: [...info.capabilities], version: info.version, ...(isStr(info.hub_url) ? { hub_url: info.hub_url } : {}),
    });
    this.save();
    return { node_id: id, device_token };
  }

  authenticate(token: string): NodeRecord | undefined {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return undefined;
    const h = Buffer.from(hashToken(this.key, token), "hex");
    let found: NodeRecord | undefined;
    for (const n of this.nodes.values()) {
      if (timingSafeEqual(h, Buffer.from(n.token_hash, "hex"))) found = n;
    }
    if (found) this.redactor.register(token); // presented after a restart: the value is known again
    return found;
  }

  /**
   * Notes a PC's activity. The times reach the disk at most once a minute; a failed write is a warning, never an error of
   * the PC's request (it is tried again with the next write).
   */
  seen(id: string, patch: Partial<Pick<NodeRecord, "last_seen" | "last_request" | "capabilities" | "version">>): void {
    const n = this.nodes.get(id);
    if (!n) return;
    Object.assign(n, patch, patch.capabilities ? { capabilities: [...patch.capabilities] } : {});
    this.moved();
  }

  /** Notes that a program on the PC connected (`called` false) or called a tool. A new connection of a known one is no use of it: a restart of the hub makes all of them connect again. */
  used(id: string, program: string, called: boolean): void {
    const n = this.nodes.get(id), name = program.trim().slice(0, PROGRAM_NAME_MAX), now = this.clock.now(); if (!n || name === "") return;
    const known = n.programs?.find((p) => p.name === name); if (known !== undefined && !called) return;
    n.programs = [{ name, last: now }, ...(n.programs ?? []).filter((p) => p.name !== name && now - p.last < PROGRAM_KEEP_MS)].slice(0, PROGRAMS_MAX);
    this.moved();
  }

  private moved(): void {
    this.dirty = true;
    if (this.clock.now() - this.lastWrite < SEEN_WRITE_MS) return;
    try {
      this.flush();
    } catch (e) {
      this.lastWrite = this.clock.now();   // not again on every request: the next try is a minute away
      this.warn(`saving attached PC times to ${this.file} failed (tried again later): ${errorText(e)}`);
    }
  }

  list(): NodeRecord[] {
    return [...this.nodes.values()].map((n) => ({ ...n, capabilities: [...n.capabilities], ...(n.programs ? { programs: n.programs.map((p) => ({ ...p })) } : {}) }));
  }

  revoke(id: string): boolean {
    if (!this.nodes.delete(id)) return false;
    this.save();
    return true;
  }

  flush(): void {
    if (this.dirty) this.save();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!isRecord(raw) || !Array.isArray(raw.nodes)) throw new Error("unexpected format");
      let dropped = 0;
      for (const v of raw.nodes) { const n = asNode(v); if (n) this.nodes.set(n.id, n); else dropped++; }
      if (dropped > 0) this.warn(`${this.file} had ${dropped} unreadable record(s); they are dropped and those PCs must pair again`);
    } catch (e) {
      const aside = `${this.file}.corrupt-${this.clock.now()}`;
      let moved = "";
      try { renameSync(this.file, aside); moved = `; moved to ${aside}`; } catch (r) { moved = `; could not move it aside (${errorText(r)})`; }
      this.warn(`${this.file} is unreadable (${errorText(e)}); starting with none${moved}. Attached PCs must pair again`);
    }
  }

  private save(): void {
    mkdirSync(join(this.p.state, "server"), { recursive: true });
    writeDurable(this.file, JSON.stringify({ version: 1, nodes: [...this.nodes.values()] }), { mode: 0o600 });
    this.dirty = false;
    this.lastWrite = this.clock.now();
  }
}
