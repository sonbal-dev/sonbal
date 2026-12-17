import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { seal, sealContext, sealScript, SEAL_INFO, SealError, TransportKey, type Sealed } from "../../src/server/transport-key.js";
import { fakeClock } from "../helpers/clock.js";
import { readAll } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";

const mk = (k: Buffer) => ({ kind: "env" as const, load: async () => k, create: async () => k });
const VALUE = "fakeKeyValue-1234567890 \u{1F511} 한글";

async function vaultAt(p = tmpHome(), key = randomBytes(32)) {
  const redactor = new Redactor();
  return { p, key, redactor, vault: await Vault.open(p, mk(key), redactor, fakeClock()) };
}

/** Flips one bit of a base64url field's bytes. */
function flip(b64: string, at = 0): string {
  const b = Buffer.from(b64, "base64url");
  b[at] = b[at]! ^ 1;
  return b.toString("base64url");
}

describe("transport key (design 6.11)", () => {
  it("seal (WebCrypto) and open (node:crypto) round-trip; a changed byte fails", async () => {
    const { vault, redactor } = await vaultAt();
    const tk = await TransportKey.open(vault, redactor);
    const jwk = tk.publicJwk();
    expect(jwk).toEqual({ kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String), mlkem: expect.any(String) });
    const ctx = sealContext("echo", "token");
    // a key without the ML-KEM half (an older hub) gets the classical envelope
    const { mlkem: _drop, ...classical } = jwk;
    const s = await seal(classical, VALUE, ctx);
    expect(s.v).toBe(1);
    expect(Buffer.from(s.iv, "base64url").length).toBe(12);
    expect(Buffer.from(s.ct, "base64url").length).toBe(Buffer.byteLength(VALUE) + 16);
    expect(JSON.stringify(s)).not.toContain("fakeKeyValue");
    expect(tk.open(s, ctx)).toBe(VALUE);
    // a fresh ephemeral key and IV every time
    expect((await seal(jwk, VALUE, ctx)).ct).not.toBe(s.ct);

    const refused = (x: unknown, c = ctx): SealError => {
      try { tk.open(x, c); } catch (e) { return e as SealError; }
      throw new Error("opened");
    };
    for (const i of [0, Buffer.from(s.ct, "base64url").length - 1]) expect(refused({ ...s, ct: flip(s.ct, i) }).code).toBe("failed");
    expect(refused({ ...s, iv: flip(s.iv) }).code).toBe("failed");
    // bound to its key slot: the same envelope does not open for another field or connector
    expect(refused(s, sealContext("echo", "other")).code).toBe("failed");
    expect(refused(s, sealContext("evil", "token")).code).toBe("failed");
    // sealed to another hub
    const other = await TransportKey.open((await vaultAt()).vault);
    expect(refused(await seal(other.publicJwk(), VALUE, ctx)).code).toBe("failed");
    // malformed envelopes
    expect(refused({ ...s, v: 2 }).code).toBe("malformed");
    expect(refused({ ...s, iv: Buffer.alloc(8).toString("base64url") }).code).toBe("malformed");
    expect(refused({ ...s, ct: "a+b/" }).code).toBe("malformed");
    expect(refused({ ...s, epk: { ...s.epk, x: s.epk.y } }).code).toBe("malformed");
    expect(refused("plain value").code).toBe("malformed");
    // no message carries the ciphertext
    for (const e of [refused({ ...s, ct: flip(s.ct) }), refused({ ...s, v: 2 })]) expect(e.message).not.toContain(s.ct.slice(0, 12));
  });

  it("a hub with an ML-KEM-768 key gets a hybrid envelope (v2) that needs both halves", async () => {
    const { vault, redactor } = await vaultAt();
    const tk = await TransportKey.open(vault, redactor);
    const jwk = tk.publicJwk() as JsonWebKey & { mlkem: string };
    expect(Buffer.from(jwk.mlkem, "base64url").length).toBe(1184);
    const ctx = sealContext("echo", "token");
    const s = await seal(jwk, VALUE, ctx) as Sealed & { kem: string };
    expect(s.v).toBe(2);
    expect(Buffer.from(s.kem, "base64url").length).toBe(1088);
    expect(JSON.stringify(s)).not.toContain("fakeKeyValue");
    expect(tk.open(s, ctx)).toBe(VALUE);
    const refused = (x: unknown): SealError => {
      try { tk.open(x, ctx); } catch (e) { return e as SealError; }
      throw new Error("opened");
    };
    // a changed KEM ciphertext, a missing one, or a downgrade to v1 does not open
    expect(refused({ ...s, kem: flip(s.kem, 5) }).code).toBe("failed");
    const { kem: _k, ...noKem } = s;
    expect(refused(noKem).code).toBe("malformed");
    expect(refused({ ...noKem, v: 1 }).code).toBe("failed");
    // the ML-KEM private key is in the vault, registered for masking, and survives a reopen
    const again = await TransportKey.open(vault, redactor);
    expect((again.publicJwk() as { mlkem: string }).mlkem).toBe(jwk.mlkem);
    expect(again.open(await seal(jwk, VALUE, ctx), ctx)).toBe(VALUE);
    const stored = vault.kvGet("_internal.server", "transport_key_mlkem")?.value ?? "";
    const priv = (JSON.parse(stored) as { priv: string }).priv;
    expect(redactor.redact(`x ${priv} y`)).not.toContain(priv);
  });

  it("a key slot cannot be built from a connector holding a line break", () => {
    expect(sealContext("echo", "token")).toBe("echo\ntoken");
    expect(() => sealContext("echo\ntoken", "x")).toThrow(/line break/);
  });

  it("the page script is seal's own source and works without any module scope", async () => {
    const { vault } = await vaultAt();
    const tk = await TransportKey.open(vault);
    const script = sealScript();
    expect(script).toContain(seal.toString());
    expect(SEAL_INFO).toBe(`${BRAND.formatKey}-secret-v1`);
    // Evaluated as the page does: a plain script with only the platform globals (crypto, TextEncoder, btoa).
    const sealValue = new Function(`${script}\nreturn sealValue;`)() as (k: JsonWebKey, p: string, c: string) => Promise<Sealed>;
    const ctx = sealContext("echo", "token");
    expect(tk.open(await sealValue(tk.publicJwk(), VALUE, ctx), ctx)).toBe(VALUE);
  });

  it("the key pair persists in the vault and is not in any file in plain form", async () => {
    const first = await vaultAt();
    const tk = await TransportKey.open(first.vault, first.redactor);
    const sealed = await seal(tk.publicJwk(), VALUE, "c\nf");
    const again = await TransportKey.open(first.vault);
    expect(again.publicJwk()).toEqual(tk.publicJwk());
    // after a restart (the vault reopened from disk) the same key opens what was sealed before
    const reopened = await vaultAt(first.p, first.key);
    const restarted = await TransportKey.open(reopened.vault, reopened.redactor);
    expect(restarted.publicJwk()).toEqual(tk.publicJwk());
    expect(restarted.open(sealed, "c\nf")).toBe(VALUE);

    const stored = JSON.parse(first.vault.kvGet("_internal.server", "transport_key")!.value) as JsonWebKey;
    expect(stored).toMatchObject({ kty: "EC", crv: "P-256", x: tk.publicJwk().x });
    expect(typeof stored.d).toBe("string");
    expect(readAll(first.p.home)).not.toContain(stored.d);
    expect(first.redactor.redact(`d=${stored.d}`)).not.toContain(stored.d);
    expect(JSON.stringify(tk.publicJwk())).not.toContain(stored.d);
  });

  it("a locked vault refuses to make a key; an unreadable stored key is replaced with a warning", async () => {
    const p = tmpHome();
    await (await vaultAt(p)).vault.kvSet("x", "y", "fakeValue123456");   // a vault file this other key cannot open
    const locked = await vaultAt(p);
    expect(locked.vault.state).toBe("locked");
    await expect(TransportKey.open(locked.vault)).rejects.toThrow(/locked/);

    const { vault } = await vaultAt();
    await vault.kvSet("_internal.server", "transport_key", "{not json");
    const warned: string[] = [];
    const tk = await TransportKey.open(vault, undefined, (m) => warned.push(m));
    expect(warned.join()).toMatch(/unreadable/);
    expect((await TransportKey.open(vault)).publicJwk()).toEqual(tk.publicJwk());
  });
});
