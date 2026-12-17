# Changelog

## 0.1.1 (2026-12-17)

- **Post-quantum key sealing.** Keys sent to a hub, from the admin page or from an attached PC, are now sealed with
  hybrid ECDH P-256 + ML-KEM-768 (envelope v2): the AES key comes from both shared secrets, so a value stays sealed
  while either holds. This follows the NSA advisory "Immediate Actions to Push Toward Post-Quantum" (2026-12-02),
  which lists P-256 ECDH among the algorithms to replace.
  - The hub makes an ML-KEM-768 key pair beside its P-256 one, keeps it in the vault, and publishes it as `mlkem`.
  - The hub still opens v1 envelopes, so PCs and hubs on 0.1.0 keep working. A sender without ML-KEM (Node 22, an
    older browser) seals v1.
  - A PC paired before this takes the hub's ML-KEM key on its next send and pins it; a changed ML-KEM key is refused
    like a changed P-256 key.
  - Keys already stored do not need to be replaced: the vault itself uses AES-256-GCM.

## 0.1.0 (2026-12-17)

First public release.
