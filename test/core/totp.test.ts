import { describe, expect, it } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import { TOTP_FRESH_MS, parseTotp, totpCode, totpWait, type TotpSpec } from "../../src/core/totp.js";

const B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const sha1 = (digits: 6 | 7 | 8): TotpSpec => ({ key: Buffer.from("12345678901234567890"), digits, period: 30, algorithm: "SHA1" });

describe("totp", () => {
  it("RFC 6238 vectors", () => {
    const spec = sha1(8);
    for (const [t, code] of [[59, "94287082"], [1111111109, "07081804"], [1234567890, "89005924"], [2000000000, "69279037"]] as const) {
      expect(totpCode(spec, t * 1000).code).toBe(code);
    }
  });

  it("six digits", () => {
    expect(totpCode(sha1(6), 59_000).code).toBe("287082");
  });

  it("SHA256 and SHA512 vectors", () => {
    const s256: TotpSpec = { key: Buffer.from("12345678901234567890123456789012"), digits: 8, period: 30, algorithm: "SHA256" };
    const s512: TotpSpec = { key: Buffer.from("1234567890123456789012345678901234567890123456789012345678901234"), digits: 8, period: 30, algorithm: "SHA512" };
    expect(totpCode(s256, 59_000).code).toBe("46119246");
    expect(totpCode(s512, 59_000).code).toBe("90693936");
  });

  it("parses base32 seeds with spaces, padding and lower case", () => {
    const spec = parseTotp("gezd gnbv gy3t qojq gezd gnbv gy3t qojq====");
    expect(spec).toMatchObject({ digits: 6, period: 30, algorithm: "SHA1" });
    expect(spec.key.toString()).toBe("12345678901234567890");
  });

  it("otpauth URI", () => {
    const spec = parseTotp(`otpauth://totp/x?secret=${B32}&digits=8&period=30`);
    expect(totpCode(spec, 59_000).code).toBe("94287082");
    const other = parseTotp(`otpauth://totp/x?secret=${B32}&digits=7&period=60&algorithm=sha256`);
    expect(other).toMatchObject({ digits: 7, period: 60, algorithm: "SHA256" });
  });

  it("bad seed is not quoted", () => {
    // "=" is padding at the end only: one in the middle is a broken seed, not something to drop
    for (const bad of ["not*base32", "otpauth://hotp/x?secret=ABC", "otpauth://totp/x?digits=6", "", "GEZD=GNBVGY3TQOJQ"]) {
      let err: unknown;
      try { parseTotp(bad); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(SonbalError);
      expect((err as SonbalError).cause).toBe("bad_request");
      expect((err as SonbalError).message).toBe("the totp entry is not a base32 seed or an otpauth:// address");
    }
  });

  it("left time and boundary wait", () => {
    const spec = sha1(6);
    expect(totpCode(spec, 28_500).leftMs).toBe(1500);
    expect(totpWait(spec, 28_500)).toBe(1500);
    expect(totpWait(spec, 10_000)).toBe(0);
    expect(TOTP_FRESH_MS).toBe(3000);
  });
});
