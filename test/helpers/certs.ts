// Test helper (ported from the W6 spike): X.509 v3 certificates built by hand in DER (no openssl, no dependency), for the local servers that
// show Chrome's certificate warnings. RSA-2048, sha256WithRSAEncryption.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

const length = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  const b: number[] = [];
  for (let x = n; x > 0; x >>= 8) b.unshift(x & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
};
type Part = Buffer | string | Uint8Array;
const tlv = (tag: number, ...parts: Part[]): Buffer => {
  const c = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  return Buffer.concat([Buffer.from([tag]), length(c.length), c]);
};
const seq = (...p: Part[]): Buffer => tlv(0x30, ...p);
const set = (...p: Part[]): Buffer => tlv(0x31, ...p);
const integer = (buf: Buffer): Buffer => tlv(0x02, (buf[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const bool = (v: boolean): Buffer => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const oid = (s: string): Buffer => {
  const a = s.split(".").map(Number);
  const out: number[] = [40 * a[0]! + a[1]!];
  for (const v of a.slice(2)) {
    const b: number[] = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) b.unshift((x & 0x7f) | 0x80);
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
};
const utf8 = (s: string): Buffer => tlv(0x0c, Buffer.from(s, "utf8"));
const two = (n: number): string => String(n).padStart(2, "0");
const time = (d: Date): Buffer => {
  const y = d.getUTCFullYear();
  const rest = `${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`;
  return y >= 1950 && y < 2050 ? tlv(0x17, Buffer.from(String(y).slice(2) + rest)) : tlv(0x18, Buffer.from(String(y) + rest));
};
const octets = (buf: Buffer): Buffer => tlv(0x04, buf);
const explicit = (n: number, ...p: Part[]): Buffer => tlv(0xa0 + n, ...p);
const name = (cn: string): Buffer => seq(set(seq(oid("2.5.4.3"), utf8(cn))));
const SHA256_RSA = seq(oid("1.2.840.113549.1.1.11"), Buffer.from([0x05, 0x00]));
const extension = (id: string, critical: boolean, value: Buffer): Buffer => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
const pem = (label: string, der: Buffer): string => `-----BEGIN ${label}-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;

/** subjectAltName: dNSName [2] or iPAddress [7]. */
function altNames(names: string[]): Buffer {
  return seq(...names.map((n) => (/^\d+\.\d+\.\d+\.\d+$/.test(n) ? tlv(0x87, Buffer.from(n.split(".").map(Number))) : tlv(0x82, Buffer.from(n, "ascii")))));
}

/** A signed certificate: `subjectKey` is certified by `issuerKey` under `issuer`'s name. */
interface Key { publicKey: KeyObject; privateKey: KeyObject }
interface CertSpec { subject: string; issuer: string; subjectKey: Key; issuerKey: Key; notBefore: Date; notAfter: Date; ca: boolean; names?: string[]; aia?: string }
function certificate({ subject, issuer, subjectKey, issuerKey, notBefore, notAfter, ca, names, aia }: CertSpec): Buffer {
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x3f) | 0x40;   // positive, and no leading zero byte (DER wants the shortest form)
  const spki = subjectKey.publicKey.export({ type: "spki", format: "der" });
  const exts = [
    extension("2.5.29.19", true, ca ? seq(bool(true)) : seq()),                                   // basicConstraints
    extension("2.5.29.15", true, ca ? tlv(0x03, Buffer.from([0x01, 0x86])) : tlv(0x03, Buffer.from([0x05, 0xa0]))),   // keyUsage
  ];
  if (!ca) exts.push(extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))));             // extKeyUsage serverAuth
  if (names?.length) exts.push(extension("2.5.29.17", false, altNames(names)));                 // subjectAltName
  if (aia) exts.push(extension("1.3.6.1.5.5.7.1.1", false, seq(seq(oid("1.3.6.1.5.5.7.48.2"), tlv(0x86, Buffer.from(aia, "ascii"))))));   // caIssuers
  const tbs = seq(explicit(0, integer(Buffer.from([2]))), integer(serial), SHA256_RSA, name(issuer), seq(time(notBefore), time(notAfter)),
    name(subject), spki, explicit(3, seq(...exts)));
  const signature = sign("sha256", tbs, issuerKey.privateKey);
  return seq(tbs, SHA256_RSA, tlv(0x03, Buffer.from([0]), signature));
}

const keyPair = (): Key => generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyPemOf = (k: Key): string => k.privateKey.export({ type: "pkcs8", format: "pem" }) as string;

/** A self-signed CA (CA:true). `key` is kept for signing; `der` is the certificate's DER. */
export interface Ca { name: string; key: Key; der: Buffer; certPem: string; keyPem: string }
export function makeCa(name: string, o: { parent?: Ca; aia?: string; notBefore?: Date; notAfter?: Date } = {}): Ca {
  const key = keyPair();
  const now = Date.now();
  const issuer = o.parent ?? { name, key };
  const der = certificate({
    subject: name, issuer: issuer.name, subjectKey: key, issuerKey: issuer.key, ca: true,
    notBefore: o.notBefore ?? new Date(now - 86_400_000), notAfter: o.notAfter ?? new Date(now + 365 * 86_400_000), ...(o.aia ? { aia: o.aia } : {}),
  });
  return { name, key, der, certPem: pem("CERTIFICATE", der), keyPem: keyPemOf(key) };
}

/** A server certificate for `names`, signed by `ca` (or by itself with selfSigned). */
export function makeLeaf(o: { names: string[]; ca?: Ca; selfSigned?: boolean; notBefore: Date; notAfter: Date; aia?: string }): { der: Buffer; certPem: string; keyPem: string } {
  const key = keyPair();
  const cn = o.names[0]!;
  const issuer = o.selfSigned ? { name: cn, key } : o.ca!;
  const der = certificate({
    subject: cn, issuer: issuer.name, subjectKey: key, issuerKey: issuer.key, ca: false,
    notBefore: o.notBefore, notAfter: o.notAfter, names: o.names, ...(o.aia ? { aia: o.aia } : {}),
  });
  return { der, certPem: pem("CERTIFICATE", der), keyPem: keyPemOf(key) };
}

