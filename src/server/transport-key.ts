// Key values sealed end to end (design 6.11). A tunnel ends TLS at its provider and a LAN may be plain HTTP, so a key
// typed into the admin page is encrypted in the browser to a key pair only the hub holds, and opened on the hub.
//
// Scheme (the same construction as HPKE base mode, built from WebCrypto and node:crypto alone):
//   - the hub's transport key pair: ECDH P-256, made once and kept in the vault (`_internal.server` / `transport_key`,
//     the private key as JWK JSON), so it is never in a plain file;
//   - the sender makes an ephemeral P-256 key pair, derives the shared secret with the hub's public key, and runs
//     HKDF-SHA256 over it (salt empty, info SEAL_INFO) for a 32-byte AES-256-GCM key;
//   - the value is encrypted with a random 12-byte IV and, as additional data, the UTF-8 of the target slot
//     ("<connector>\n<field>", sealContext), so a sealed value cannot be replayed into another key slot.
// Envelope: { v: 1, epk: <ephemeral public JWK>, iv: <base64url 12 bytes>, ct: <base64url ciphertext + 16-byte tag> }.
//
// Hybrid (v2): the hub also holds an ML-KEM-768 key pair (`transport_key_mlkem`, JWK) and publishes its public key as
// `mlkem` (base64url, 1184 bytes) beside x and y. The sender adds an ML-KEM encapsulation to the ECDH, and HKDF runs over
// ECDH secret || ML-KEM secret with SEAL_INFO_V2, so the value stays sealed while either half holds (the NSA advisory of
// December 2026 lists P-256 ECDH among what to replace). Envelope v2 adds kem: <base64url 1088-byte ciphertext>.
// A sender without ML-KEM (Node 22, an older browser) or a hub key without `mlkem` gives v1; the hub opens both.
//
// seal() is one function body for both sides: Node (globalThis.crypto.subtle) and the admin page, which gets its
// source through sealScript(). It must therefore stay self-contained: no imports or module-level names inside it.
import { createDecipheriv, createPrivateKey, createPublicKey, decapsulate, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";
import { BRAND } from "../brand.js";
import type { Redactor } from "../core/redact.js";
import type { Vault } from "../core/vault.js";

/** HKDF info: the scheme's label and version. */
export const SEAL_INFO = `${BRAND.formatKey}-secret-v1`;
/** HKDF info of the hybrid envelope: SEAL_INFO with the KEM named. */
export const SEAL_INFO_V2 = `${SEAL_INFO}/ML-KEM-768`;
const KEM_NAME = "transport_key_mlkem";
const KEM_CT_BYTES = 1088;
const KEY_NS = "_internal.server";
const KEY_NAME = "transport_key";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface Sealed { v: 1 | 2; epk: JsonWebKey; kem?: string; iv: string; ct: string }

/** The hub's public key as pages and PCs see it: P-256 point, plus the ML-KEM-768 public key when the hub has one. */
export type TransportPublic = JsonWebKey & { mlkem?: string };

/** Why a sealed value was refused. The message never holds the ciphertext or the value. */
export class SealError extends Error {
  constructor(readonly code: "malformed" | "failed", message: string) { super(message); }
}

/** The additional data a sealed value is bound to: the key slot it is meant for. */
export function sealContext(connector: string, field: string): string {
  // A line break in the connector would let two different (connector, field) pairs give the same slot.
  if (connector.includes("\n")) throw new Error("A connector id cannot hold a line break.");
  return `${connector}\n${field}`;
}

/**
 * Encrypts `plaintext` to the hub's public key for the key slot `context` (sealContext). Runs on WebCrypto, in Node and
 * in the browser (where `crypto.subtle` exists only in secure contexts: HTTPS or localhost). `info` is the HKDF info;
 * the page passes it explicitly, so the default (a module name) is never evaluated there.
 */
export async function seal(publicJwk: TransportPublic, plaintext: string, context: string, info: string = SEAL_INFO): Promise<Sealed> {
  const subtle = globalThis.crypto.subtle;
  const enc = new TextEncoder();
  const b64url = (bytes: Uint8Array): string => {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const hub = await subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, ext: true }, curve, false, []);
  const eph = await subtle.generateKey(curve, true, ["deriveBits"]) as CryptoKeyPair;
  const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: hub }, eph.privateKey, 256));
  // ML-KEM-768 half, when the hub publishes one and this runtime has it; otherwise the classical v1 envelope.
  let kem: Uint8Array | undefined;
  let ikm: Uint8Array<ArrayBuffer> = shared;
  if (typeof publicJwk.mlkem === "string") {
    try {
      const raw = Uint8Array.from(atob(publicJwk.mlkem.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
      const alg = { name: "ML-KEM-768" };
      const kp = await subtle.importKey("raw-public" as "raw", raw, alg, false, ["encapsulateBits" as KeyUsage]);
      const r = await (subtle as unknown as { encapsulateBits(a: object, k: CryptoKey): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }> })
        .encapsulateBits(alg, kp);
      const ss = new Uint8Array(r.sharedKey);
      ikm = new Uint8Array(shared.length + ss.length);
      ikm.set(shared, 0);
      ikm.set(ss, shared.length);
      kem = new Uint8Array(r.ciphertext);
    } catch {
      kem = undefined;
      ikm = shared;
    }
  }
  const hkdf = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  const aes = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(kem ? `${info}/ML-KEM-768` : info) }, hkdf,
    { name: "AES-GCM", length: 256 }, false, ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(context), tagLength: 128 }, aes, enc.encode(plaintext));
  const epk = await subtle.exportKey("jwk", eph.publicKey);
  const point = { kty: "EC", crv: "P-256", x: epk.x, y: epk.y };
  return kem
    ? { v: 2, epk: point, kem: b64url(kem), iv: b64url(iv), ct: b64url(new Uint8Array(ct)) }
    : { v: 1, epk: point, iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

/**
 * Page script that defines `sealValue(publicJwk, plaintext, context)`: seal()'s own source, called with SEAL_INFO.
 * The source is the compiled function text, so the page and the tests run the same code.
 */
export function sealScript(): string {
  return `const sealValue = (k, p, c) => (${seal.toString()})(k, p, c, ${JSON.stringify(SEAL_INFO)});`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function decode(v: unknown, what: string): Buffer {
  if (typeof v !== "string" || !B64URL.test(v)) throw new SealError("malformed", `${what} is not base64url`);
  return Buffer.from(v, "base64url");
}

/** A stored private JWK, or undefined when it is not a P-256 private key. */
function privateFrom(stored: string): KeyObject | undefined {
  try {
    const jwk: unknown = JSON.parse(stored);
    if (!isObj(jwk) || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string") return undefined;
    return createPrivateKey({ key: jwk, format: "jwk" });
  } catch {
    return undefined;
  }
}

/** A stored ML-KEM-768 private JWK, or undefined. */
function kemFrom(stored: string): KeyObject | undefined {
  try {
    const jwk: unknown = JSON.parse(stored);
    if (!isObj(jwk) || jwk.kty !== "AKP" || jwk.alg !== "ML-KEM-768" || typeof jwk.priv !== "string") return undefined;
    return createPrivateKey({ key: jwk, format: "jwk" } as never);
  } catch {
    return undefined;
  }
}

export class TransportKey {
  private readonly pub: TransportPublic;

  private constructor(private readonly priv: KeyObject, private readonly kem?: KeyObject) {
    const j = createPublicKey(priv).export({ format: "jwk" });
    this.pub = { kty: "EC", crv: "P-256", x: j.x, y: j.y };
    if (kem) {
      const raw = createPublicKey(kem).export({ format: "raw-public" } as never) as unknown as Buffer;
      this.pub.mlkem = Buffer.from(raw).toString("base64url");
    }
  }

  /**
   * The hub's transport key, made on first use and kept in the vault. Throws (SonbalError vault_locked) while the vault
   * is locked. The private scalar is registered with `redactor`. An unreadable stored key is replaced (`warn` says so):
   * pages fetch the public key for every save, so nothing else depends on the old one yet.
   */
  static async open(vault: Vault, redactor?: Redactor, warn: (message: string) => void = () => {}): Promise<TransportKey> {
    const stored = vault.kvGet(KEY_NS, KEY_NAME)?.value;
    let priv = stored === undefined ? undefined : privateFrom(stored);
    if (stored !== undefined && priv === undefined) {
      try { warn("The transport key in the vault is unreadable; a new key pair replaces it"); } catch { /* a broken log never stops this */ }
    }
    if (priv === undefined) {
      priv = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
      await vault.kvSet(KEY_NS, KEY_NAME, JSON.stringify(priv.export({ format: "jwk" })));
    }
    redactor?.register(String(priv.export({ format: "jwk" }).d));
    // The ML-KEM-768 half. A Node without ML-KEM (22) leaves it out: the hub then publishes and opens v1 only.
    const kemStored = vault.kvGet(KEY_NS, KEM_NAME)?.value;
    let kem = kemStored === undefined ? undefined : kemFrom(kemStored);
    if (kem === undefined) {
      try {
        kem = generateKeyPairSync("ml-kem-768" as never).privateKey as KeyObject;
      } catch {
        kem = undefined;
      }
      if (kem) await vault.kvSet(KEY_NS, KEM_NAME, JSON.stringify(kem.export({ format: "jwk" })));
    }
    if (kem) redactor?.register(String((kem.export({ format: "jwk" }) as { priv?: string }).priv));
    return new TransportKey(priv, kem);
  }

  /** The public half, as the page needs it (no private part). */
  publicJwk(): TransportPublic {
    return { ...this.pub };
  }

  /**
   * Opens a value sealed to this key for the key slot `context`. Throws SealError: "malformed" for a body that is not an
   * envelope, "failed" when it does not open (another key, another slot, or altered).
   */
  open(sealed: unknown, context: string): string {
    if (!isObj(sealed) || (sealed.v !== 1 && sealed.v !== 2)) throw new SealError("malformed", "it is not a version 1 or 2 sealed value");
    let kemCt: Buffer | undefined;
    if (sealed.v === 2) {
      kemCt = decode(sealed.kem, "its kem");
      if (kemCt.length !== KEM_CT_BYTES) throw new SealError("malformed", `its kem is not ${KEM_CT_BYTES} bytes`);
      if (!this.kem) throw new SealError("failed", "this hub has no ML-KEM key to open a version 2 sealed value");
    }
    const epk = sealed.epk;
    if (!isObj(epk) || epk.kty !== "EC" || epk.crv !== "P-256" || typeof epk.x !== "string" || typeof epk.y !== "string" || "d" in epk) {
      throw new SealError("malformed", "its epk is not a P-256 public key");
    }
    const iv = decode(sealed.iv, "its iv");
    if (iv.length !== IV_BYTES) throw new SealError("malformed", `its iv is not ${IV_BYTES} bytes`);
    const ct = decode(sealed.ct, "its ct");
    if (ct.length < TAG_BYTES) throw new SealError("malformed", "its ct is shorter than the authentication tag");
    let peer: KeyObject;
    try {
      peer = createPublicKey({ key: { kty: "EC", crv: "P-256", x: epk.x, y: epk.y }, format: "jwk" });
    } catch (e) {
      throw new SealError("malformed", `its epk is not a usable P-256 point (${errorText(e)})`);
    }
    try {
      const ecdh = diffieHellman({ privateKey: this.priv, publicKey: peer });
      const shared = kemCt ? Buffer.concat([ecdh, decapsulate(this.kem!, kemCt)]) : ecdh;
      const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), kemCt ? SEAL_INFO_V2 : SEAL_INFO, 32));
      const d = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      d.setAAD(Buffer.from(context, "utf8"));
      d.setAuthTag(ct.subarray(ct.length - TAG_BYTES));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - TAG_BYTES)), d.final()]);
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    } catch {
      // No detail: the cause is one of "another key", "another slot", "altered", and none of it may echo the input.
      throw new SealError("failed", "it does not open with this hub's key for this key slot (sealed for another hub or field, or altered)");
    }
  }
}
