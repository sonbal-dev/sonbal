// The encrypted home link (design 2026-12-22-home-link), what both sides agree on: TLS 1.3 with a key of its own per PC
// (a pre-shared key, no certificate), on the hub's one port. The key exchange is hybrid post-quantum where the runtime has it.
import { createSecureContext } from "node:tls";

/** The key slot the PC's sealed home key is bound to: sealContext(HOME_SEAL_SLOT, <node id>). No connector id holds ":". */
export const HOME_SEAL_SLOT = ":home-link";
export const HOME_KEY_BYTES = 32;
export const HOME_CIPHERS = "TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:PSK";

/** X25519MLKEM768 first where this Node's OpenSSL has it (3.5), else X25519 (the pre-shared key still takes part). */
export const HOME_GROUPS: string = ((): string => {
  try { createSecureContext({ ecdhCurve: "X25519MLKEM768:X25519" }); return "X25519MLKEM768:X25519"; } catch { return "X25519"; }
})();

export const HOME_TLS = { minVersion: "TLSv1.3", ciphers: HOME_CIPHERS, ecdhCurve: HOME_GROUPS } as const;
