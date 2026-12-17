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
// seal() is one function body for both sides: Node (globalThis.crypto.subtle) and the admin page, which gets its
// source through sealScript(). It must therefore stay self-contained: no imports or module-level names inside it.
import { createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";
import { BRAND } from "../brand.js";
import type { Redactor } from "../core/redact.js";
import type { Vault } from "../core/vault.js";

/** HKDF info: the scheme's label and version. */
export const SEAL_INFO = `${BRAND.formatKey}-secret-v1`;
const KEY_NS = "_internal.server";
const KEY_NAME = "transport_key";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface Sealed { v: 1; epk: JsonWebKey; iv: string; ct: string }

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
export async function seal(publicJwk: JsonWebKey, plaintext: string, context: string, info: string = SEAL_INFO): Promise<Sealed> {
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
  const shared = await subtle.deriveBits({ name: "ECDH", public: hub }, eph.privateKey, 256);
  const hkdf = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const aes = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) }, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(context), tagLength: 128 }, aes, enc.encode(plaintext));
  const epk = await subtle.exportKey("jwk", eph.publicKey);
  return { v: 1, epk: { kty: "EC", crv: "P-256", x: epk.x, y: epk.y }, iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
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

export class TransportKey {
  private readonly pub: JsonWebKey;

  private constructor(private readonly priv: KeyObject) {
    const j = createPublicKey(priv).export({ format: "jwk" });
    this.pub = { kty: "EC", crv: "P-256", x: j.x, y: j.y };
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
    return new TransportKey(priv);
  }

  /** The public half, as the page needs it (no private part). */
  publicJwk(): JsonWebKey {
    return { ...this.pub };
  }

  /**
   * Opens a value sealed to this key for the key slot `context`. Throws SealError: "malformed" for a body that is not an
   * envelope, "failed" when it does not open (another key, another slot, or altered).
   */
  open(sealed: unknown, context: string): string {
    if (!isObj(sealed) || sealed.v !== 1) throw new SealError("malformed", "it is not a version 1 sealed value");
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
      const shared = diffieHellman({ privateKey: this.priv, publicKey: peer });
      const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), SEAL_INFO, 32));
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
