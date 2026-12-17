// The browser extension's fixed identity. Chrome derives an extension's id from the public key in its manifest's `key`,
// so with this key the unpacked extension has the same id in every folder it is loaded from, and the daemon can allow
// exactly that id as the WebSocket Origin. Only the public key is kept: an unpacked install needs no private key.
//
// This file has no relative imports, so the build script (plain Node, which strips the types) can import it directly.
import { createHash } from "node:crypto";

/** The extension's RSA-2048 public key: base64 of its SubjectPublicKeyInfo DER, as manifest.json `key` takes it. */
export const EXTENSION_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsGdXlF8gHxhqlnuxYdKqUasnZfVhi3w2kOfSW8JPX5Hg2bUzngHMToMe9U3OwEOkFTDoRm/mk5zNfjOXoHo4aQqjb91DhpHnWgGBFpx84rxpAvHvM+J1uPwKEKoYzPCMHNqsNwbFB3s+9RjEe8EvcelKEyGDwydW/WzUD2TqR5NgzjxF+yYVAINBTjHL6mHk/PEZAKWUHbO/wR4x17quj9PUrAp2UYsA/wDGf9vFrklJtg0p51oJ//awWl9hirwzPgIJJOzzlFTvXMXHhbDt3Yjkn+LzzzZNxJpSjPAeKM0kT9ffohayCMCDo948JwPwDO1IRu8pnccoVZBUEBOpLwIDAQAB";

/**
 * The extension id Chrome gives the public key `keyB64` (base64 DER): the first 32 hex digits of the key's SHA-256,
 * each digit 0-f written as a letter a-p.
 */
export function extensionIdOf(keyB64: string): string {
  const hex = createHash("sha256").update(Buffer.from(keyB64, "base64")).digest("hex").slice(0, 32);
  return hex.replace(/[0-9a-f]/g, (d) => String.fromCharCode(97 + parseInt(d, 16)));
}
