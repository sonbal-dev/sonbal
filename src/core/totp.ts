// TOTP codes (RFC 6238) from a stored seed. No dependency: an RFC 4648 base32 decoder and node:crypto HMAC.
import { createHmac } from "node:crypto";
import { SonbalError } from "./types.js";

export interface TotpSpec { key: Buffer; digits: 6 | 7 | 8; period: number; algorithm: "SHA1" | "SHA256" | "SHA512" }

/** With less than this left in the period, a caller waits for the next period before using a code. */
export const TOTP_FRESH_MS = 3_000;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const MESSAGE = "the totp entry is not a base32 seed or an otpauth:// address";
// The message never quotes the stored value.
const bad = (): SonbalError => new SonbalError("bad_request", MESSAGE);

function base32(text: string): Buffer {
  // Spaces anywhere (seeds are shown in groups), "=" only as padding at the end.
  const clean = text.replace(/\s/g, "").replace(/=+$/, "").toUpperCase();
  if (!clean) throw bad();
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw bad();
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  if (!out.length) throw bad();
  return Buffer.from(out);
}

export function parseTotp(stored: string): TotpSpec {
  const text = stored.trim();
  if (!/^otpauth:\/\//i.test(text)) return { key: base32(text), digits: 6, period: 30, algorithm: "SHA1" };
  let url: URL;
  try { url = new URL(text); } catch { throw bad(); }
  if (url.hostname.toLowerCase() !== "totp") throw bad();
  const secret = url.searchParams.get("secret");
  if (!secret) throw bad();
  const digits = Number(url.searchParams.get("digits") ?? 6);
  const period = Number(url.searchParams.get("period") ?? 30);
  const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toUpperCase();
  if (digits !== 6 && digits !== 7 && digits !== 8) throw bad();
  if (!Number.isInteger(period) || period < 1) throw bad();
  if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") throw bad();
  return { key: base32(secret), digits, period, algorithm };
}

export function totpCode(spec: TotpSpec, nowMs: number): { code: string; leftMs: number } {
  const periodMs = spec.period * 1000;
  const counter = Math.floor(nowMs / periodMs);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(spec.algorithm.toLowerCase(), spec.key).update(msg).digest();
  const off = mac[mac.length - 1]! & 0x0f;
  const bin = mac.readUInt32BE(off) & 0x7fffffff;
  return { code: String(bin % 10 ** spec.digits).padStart(spec.digits, "0"), leftMs: periodMs - (nowMs % periodMs) };
}

/** Milliseconds to wait for the next period when a code would have under TOTP_FRESH_MS left; otherwise 0. */
export function totpWait(spec: TotpSpec, nowMs: number): number {
  const { leftMs } = totpCode(spec, nowMs);
  return leftMs < TOTP_FRESH_MS ? leftMs : 0;
}
