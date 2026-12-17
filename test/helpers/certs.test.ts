import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeCa, makeLeaf } from "./certs.js";

describe("test certificates", () => {
  const day = 86_400_000;
  it("a leaf has its SAN, AIA and validity, and verifies against its CA", () => {
    const ca = makeCa("Test Root");
    const nb = new Date(Date.now() - day); const na = new Date(Date.now() + day);
    const leaf = makeLeaf({ names: ["localhost", "127.0.0.1"], ca, notBefore: nb, notAfter: na, aia: "http://127.0.0.1:1/ca.der" });
    const x = new X509Certificate(leaf.certPem);
    expect(x.subjectAltName).toContain("DNS:localhost");
    expect(x.subjectAltName).toContain("IP Address:127.0.0.1");
    expect(x.infoAccess).toContain("http://127.0.0.1:1/ca.der");
    expect(Math.abs(new Date(x.validTo).getTime() - na.getTime())).toBeLessThan(2000);
    expect(x.checkIssued(new X509Certificate(ca.certPem))).toBe(true);
    expect(x.verify(new X509Certificate(ca.certPem).publicKey)).toBe(true);
    expect(new X509Certificate(ca.certPem).ca).toBe(true);
  });
  it("a self-signed leaf is issued by itself", () => {
    const leaf = makeLeaf({ names: ["localhost"], selfSigned: true, notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + day) });
    const x = new X509Certificate(leaf.certPem);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(x.issuer).toBe(x.subject);
  });
});
