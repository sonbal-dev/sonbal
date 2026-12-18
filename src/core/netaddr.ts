// Address checks for requests the daemon makes to URLs it did not choose (hub mode: OAuth client metadata documents).
// Anything that is not a public unicast address counts as private: loopback, the LAN, link-local (cloud metadata
// services), carrier-grade NAT, benchmarking, multicast and reserved space. Input that cannot be read as an address
// counts as private too (fail closed).
import { promises as dns } from "node:dns";
import { isIPv4, isIPv6 } from "node:net";

/** The shape of `dns.promises.lookup` used here; tests pass a fake. */
export type LookupFn = (host: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string; family: number }>>;

/**
 * Answers are kept 30 s: with private addresses refused, every request checks its host first, and the HTTP client looks
 * the name up again anyway (see resolvesPrivate on what this check can and cannot stop). Failures are not kept.
 */
const LOOKUP_TTL_MS = 30_000;
const LOOKUP_MAX = 256;
const lookups = new Map<string, { at: number; addrs: Array<{ address: string; family: number }> }>();
const defaultLookup: LookupFn = async (host, options) => {
  const now = Date.now();
  const hit = lookups.get(host);
  if (hit && now - hit.at < LOOKUP_TTL_MS) return hit.addrs;
  const addrs = await dns.lookup(host, options);
  if (lookups.size >= LOOKUP_MAX) lookups.delete(lookups.keys().next().value!);
  lookups.set(host, { at: now, addrs });
  return addrs;
};

/** `[::1]` -> `::1`; other input unchanged. */
export const unbracket = (host: string): string => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);

function v4Octets(ip: string): number[] | undefined {
  if (!isIPv4(ip)) return undefined;
  return ip.split(".").map(Number);
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||                                   // 0.0.0.0/8 "this network"
    a === 10 ||                                  // 10.0.0.0/8
    a === 127 ||                                 // 127.0.0.0/8 loopback
    (a === 100 && b! >= 64 && b! <= 127) ||      // 100.64.0.0/10 carrier-grade NAT
    (a === 169 && b === 254) ||                  // 169.254.0.0/16 link-local, cloud metadata
    (a === 172 && b! >= 16 && b! <= 31) ||       // 172.16.0.0/12
    (a === 192 && b === 168) ||                  // 192.168.0.0/16
    (a === 192 && b === 0 && c === 0) ||         // 192.0.0.0/24 IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) ||     // 198.18.0.0/15 benchmarking
    a! >= 224                                    // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, broadcast
  );
}

/** Eight 16-bit groups, or undefined when `ip` is not an IPv6 address (a trailing dotted IPv4 part is allowed). */
function v6Groups(ip: string): number[] | undefined {
  if (!isIPv6(ip)) return undefined;
  let s = ip;
  const lastColon = s.lastIndexOf(":");
  const dotted = v4Octets(s.slice(lastColon + 1));
  if (dotted) {
    // Rewrite a trailing dotted IPv4 part as two hex groups: ::ffff:127.0.0.1 -> ::ffff:7f00:1.
    const hex = (a: number, b: number): string => ((a << 8) | b).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hex(dotted[0]!, dotted[1]!)}:${hex(dotted[2]!, dotted[3]!)}`;
  }
  const parse = (part: string): number[] => (part === "" ? [] : part.split(":").map((h) => parseInt(h, 16)));
  let groups: number[];
  const gap = s.indexOf("::");
  if (gap >= 0) {
    const head = parse(s.slice(0, gap));
    const rest = parse(s.slice(gap + 2));
    const fill = 8 - head.length - rest.length;
    if (fill < 0) return undefined;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = parse(s);
  }
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return undefined;
  return groups;
}

function privateV6(g: number[]): boolean {
  const embeddedV4 = (hi: number, lo: number): number[] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return privateV4(embeddedV4(g[6]!, g[7]!)); // ::ffff:0:0/96 IPv4-mapped
  if (g.slice(0, 6).every((x) => x === 0)) return true;            // ::/96: unspecified, loopback, deprecated IPv4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;               // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
  if (g[0] === 0x2002) return privateV4(embeddedV4(g[1]!, g[2]!)); // 2002::/16 6to4 carries an IPv4 address
  const first = g[0]!;
  return (
    (first & 0xfe00) === 0xfc00 ||  // fc00::/7 unique local
    (first & 0xff80) === 0xfe80 ||  // fe80::/10 link-local and fec0::/10 deprecated site-local
    (first & 0xff00) === 0xff00     // ff00::/8 multicast
  );
}

/**
 * Whether `ip` is anything other than a public unicast address. Brackets (`[::1]`) and an IPv6 zone (`fe80::1%eth0`)
 * are accepted. IPv4-mapped IPv6 is judged by its IPv4 address in both the dotted (`::ffff:127.0.0.1`) and the hex form
 * (`::ffff:7f00:1`, which is how the URL parser writes it). Text that is not an IP address is private (fail closed).
 */
export function isPrivateIp(ip: string): boolean {
  if (typeof ip !== "string") return true;
  const s = unbracket(ip.trim());
  const v4 = v4Octets(s);
  if (v4) return privateV4(v4);
  const zone = s.indexOf("%");
  const g = v6Groups(zone >= 0 ? s.slice(0, zone) : s);
  return g ? privateV6(g) : true;
}

/**
 * Whether `host` is, or resolves to, a private address: true when any of its addresses is private, when the lookup
 * fails, or when it returns nothing (fail closed; `onLookupFailure: "public"` lets a failed or empty lookup count as not
 * private, for a caller whose request then fails by itself). IP literals (bracketed or not) are judged without a lookup.
 *
 * This is a check before the request, not a guard on the connection: the HTTP client resolves the name again, so a
 * name whose DNS answer changes between the two lookups (DNS rebinding) can still reach a private address. Node's
 * built-in fetch offers no hook to pin the checked address without undici as a direct dependency; callers keep the
 * remaining exposure small (no redirects followed, short timeout, small body cap, nothing of the body echoed).
 */
export async function resolvesPrivate(host: string, lookup: LookupFn = defaultLookup, opts: { onLookupFailure?: "private" | "public" } = {}): Promise<boolean> {
  const h = unbracket(host.trim());
  if (h === "") return true;
  if (isIPv4(h) || isIPv6(h.split("%")[0]!)) return isPrivateIp(h);
  try {
    const addrs = await lookup(h, { all: true, verbatim: true });
    return addrs.length === 0 ? opts.onLookupFailure !== "public" : addrs.some((a) => isPrivateIp(a.address));
  } catch {
    return opts.onLookupFailure !== "public";
  }
}
