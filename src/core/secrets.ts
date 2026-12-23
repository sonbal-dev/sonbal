// Secret broker: connector definitions compile {{secret.x}} into opaque tokens that are resolved
// only at send time, so a key never appears in text the AI or the logs see. By default uses are never blocked, only
// noticed (first use per entry/connector/origin) and audited. With policy.secret_scope confirm, a key's first use by
// another connector, to a new host or in raw form waits until the owner allows it on the admin page (design 1, 6.5).

import { askKey } from "./ask-key.js";
import { createHmac, randomBytes } from "node:crypto";
import { BRAND } from "../brand.js";
import { auditSession, type AuditLog } from "./audit.js";
import { originOf } from "./effects.js";
import type { Notices } from "./notices.js";
import type { Redactor } from "./redact.js";
import { SonbalError, type SessionInfo } from "./types.js";
import type { Vault } from "./vault.js";

export interface SecretUse { connector: string; origin: string; session: SessionInfo }

/** Where policy.secret_scope confirm keeps waiting and allowed uses: key `<entry id>|<connector>|<origin or raw>`. */
export const GRANT_NS = "_secret_grants";
export const grantKey = (id: string, connector: string, origin: string): string => `${id}|${connector}|${origin}`;

type Algorithm = "hmac-sha256" | "hmac-sha512";
type Encoding = "hex" | "base64";
interface Ref { owner: string; profile: string | undefined; field: string }

export function hmac(algorithm: Algorithm, key: string, payload: string, encoding: Encoding): string {
  return createHmac(algorithm === "hmac-sha512" ? "sha512" : "sha256", key).update(payload).digest(encoding);
}

const SAFE_PART = /^[A-Za-z0-9_-]+$/;
const PLACEHOLDER = /\{\{\s*secret\.([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*\}\}/g;

export class SecretBroker {
  private readonly nonce = randomBytes(8).toString("hex");
  private readonly pattern = new RegExp(`@@sb:${this.nonce}:([^:@]+):([^:@]+):([^:@]+)@@`, "g");
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly vault: Vault,
    private readonly notices: Notices,
    private readonly audit: AuditLog,
    private readonly redactor: Redactor,
    private readonly ownerOrigins: (connector: string) => string[],
    private readonly onError: (e: unknown) => void = () => {},
    private readonly scope: () => "open" | "confirm" = () => "open",
  ) {
    redactor.register(this.nonce);
  }

  token(owner: string, profile: string | undefined, field: string): string {
    for (const part of [owner, field, ...(profile === undefined ? [] : [profile])]) {
      if (!SAFE_PART.test(part)) throw new SonbalError("bad_request", `Invalid secret reference part: ${JSON.stringify(part)}`);
    }
    return `@@sb:${this.nonce}:${owner}:${profile ?? "*"}:${field}@@`;
  }

  /** {{secret.f}} refers to the connector's own field, {{secret.c.f}} to another connector's. */
  compile(text: string, connector: string, profile?: string): string {
    return text.replace(PLACEHOLDER, (_m, a: string, b: string | undefined) =>
      b === undefined ? this.token(connector, profile, a) : this.token(a, profile, b));
  }

  hasTokens(text: string): boolean {
    return new RegExp(this.pattern.source).test(text);
  }

  /** The text with each token as its reference (`<secret owner:profile:field>`, `*` for no profile): no nonce, no value. */
  references(text: string): string {
    return text.replace(new RegExp(this.pattern.source, "g"), (_m, owner: string, profile: string, field: string) => `<secret ${owner}:${profile}:${field}>`);
  }

  private refs(text: string): Array<{ match: string; ref: Ref }> {
    const seen = new Map<string, Ref>();
    for (const m of text.matchAll(this.pattern)) {
      seen.set(m[0], { owner: m[1]!, profile: m[2] === "*" ? undefined : m[2]!, field: m[3]! });
    }
    return [...seen].map(([match, ref]) => ({ match, ref }));
  }

  private lookup(ref: Ref): { id: string; value: string } {
    if (this.vault.state === "locked") {
      throw new SonbalError("vault_locked", `The vault is locked: ${this.vault.lockedReason ?? "unknown reason"}`, { next_steps: [`${BRAND.cli} doctor`] });
    }
    const f = this.vault.resolveField(ref.owner, ref.profile, ref.field);
    if (!f) throw new SonbalError("not_configured", `${ref.owner}.${ref.field} is not registered`, { next_steps: [askKey(ref.owner)] });
    return f;
  }

  /**
   * policy.secret_scope confirm: a use that would be noticed (another connector, a new host, raw) and that the owner has
   * not allowed throws secret_scope; it is listed on the admin page as waiting. Synchronous, so sign() can use it.
   */
  private gate(uses: Array<{ id: string; owner: string }>, use: SecretUse, raw: boolean): void {
    if (this.scope() !== "confirm") return;
    const origin = raw ? "raw" : originOf(use.origin);
    const waiting: string[] = [];
    for (const { id, owner } of uses) {
      if (this.vault.knownUse(id, { connector: use.connector, origin, raw })) continue;
      const noticed = raw || use.connector !== owner || !this.ownerOrigins(owner).some((x) => originOf(x) === origin);
      if (!noticed) continue;
      const key = grantKey(id, use.connector, origin);
      if (this.vault.kvGet(GRANT_NS, key)?.value === "allowed") continue;
      waiting.push(raw ? `${id} read in raw form by ${use.connector}` : `${id} used by ${use.connector} for ${origin}`);
      if (this.vault.kvGet(GRANT_NS, key) === undefined) this.vault.kvSet(GRANT_NS, key, "waiting").catch((e: unknown) => { try { this.onError(e); } catch { /* ignore */ } });
    }
    if (waiting.length) {
      throw new SonbalError("secret_scope", `policy.secret_scope is confirm, and this key use waits for the owner's permission: ${waiting.join("; ")}. Nothing was sent.`, {
        next_steps: ["Ask the user to allow it on the admin page (Keys, \"Key uses waiting\"), then call again.", `${BRAND.cli} open`],
      });
    }
  }

  /** Records the use of each vault entry; the chain keeps first-use handling in call order. Failures go to onError, never to the caller. */
  private record(uses: Array<{ id: string; owner: string }>, use: SecretUse, raw: boolean): Promise<void> {
    const report = (e: unknown): void => { try { this.onError(e); } catch { /* ignore */ } };
    const origin = raw ? "raw" : originOf(use.origin);
    const job = this.tail.then(async () => {
      for (const { id, owner } of uses) {
        try {
          const first = await this.vault.recordUse(id, { connector: use.connector, origin, raw });
          if (first !== "first") continue;
          const kinds: Array<[string, string]> = [];
          if (raw) kinds.push(["secret_raw", `${id} was read in raw form by ${use.connector}`]);
          else {
            if (use.connector !== owner) kinds.push(["secret_cross_connector", `${id} was used by connector ${use.connector}`]);
            if (!this.ownerOrigins(owner).some((x) => originOf(x) === origin)) kinds.push(["secret_new_host", `${id} was sent to a new host ${origin} by ${use.connector}`]);
          }
          for (const [kind, text] of kinds) {
            const message = this.redactor.redact(text);
            try {
              await this.notices.add({ kind, message, connector: use.connector });
              await this.audit.write({
                session: auditSession(use.session),
                connector: use.connector, effect: "admin", note: `${kind}: ${message}`,
              });
            } catch (e) { report(e); }
          }
        } catch (e) { report(e); }
      }
    });
    this.tail = job.catch(() => undefined);
    return job;
  }

  async resolve(text: string, use: SecretUse, encode: (value: string) => string = (v) => v): Promise<string> {
    const found = this.refs(text).map(({ match, ref }) => ({ match, ref, ...this.lookup(ref) }));
    if (found.length === 0) return text;
    const byToken = new Map(found.map((f) => [f.match, f.value]));
    this.gate(dedupe(found), use, false);
    await this.record(dedupe(found), use, false);
    return text.replace(this.pattern, (m) => (byToken.has(m) ? encode(byToken.get(m)!) : m));
  }

  /** Synchronous; the use is recorded in the background, in order. */
  sign(o: { algorithm: Algorithm; key: string; payload: string; encoding: Encoding }, use: SecretUse): string {
    const found: Array<{ match: string; ref: Ref; id: string; value: string }> = [];
    const sub = (text: string): string => {
      const refs = this.refs(text).map(({ match, ref }) => ({ match, ref, ...this.lookup(ref) }));
      found.push(...refs);
      const m = new Map(refs.map((f) => [f.match, f.value]));
      return text.replace(this.pattern, (t) => m.get(t) ?? t);
    };
    const key = sub(o.key), payload = sub(o.payload);
    if (found.length > 0) {
      this.gate(dedupe(found), use, false);
      void this.record(dedupe(found), use, false);
    }
    return hmac(o.algorithm, key, payload, o.encoding);
  }

  async raw(owner: string, profile: string | undefined, field: string, use: SecretUse): Promise<string | undefined> {
    if (this.vault.state === "locked") this.lookup({ owner, profile, field });
    const f = this.vault.resolveField(owner, profile, field);
    if (!f) return undefined;
    this.gate([{ id: f.id, owner }], use, true);
    await this.record([{ id: f.id, owner }], use, true);
    return f.value;
  }
}

function dedupe(found: Array<{ id: string; ref: Ref }>): Array<{ id: string; owner: string }> {
  return [...new Map(found.map((f) => [f.id, { id: f.id, owner: f.ref.owner }])).values()];
}
