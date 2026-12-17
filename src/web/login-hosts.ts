// Signed-in sites (design 6.3): the registrable domains (eTLD+1) of the cookies a browser_open window created, with the
// machine whose profile holds them ("local": this computer in W3). A login host's address that answers a sign-in page
// directly goes to that browser. Kept in core.kv (a daemon restart keeps them); `sonbal browser reset` clears them.
import type { KvStore } from "../core/kv.js";
import { systemClock, type Clock } from "../core/types.js";

/**
 * The registrable domain is a public suffix plus one label. Not the full Public Suffix List, but:
 * - under a two-letter country TLD, these second-level names are suffixes (co.kr, go.kr, co.uk, com.au, co.jp, ...);
 * - the suffixes below of more than one label (other Korean second levels and the 17 regional ones, a few British
 *   ones, and hosting platforms whose customers each have their own sites);
 * - any other name: the last two labels (right for every single-label TLD: com, net, org, kr, jp, io ...).
 * A name under a suffix not known here counts as that suffix's site, which only widens which pages read as a login
 * host's (a sign-in page still renders either way).
 */
const COUNTRY_SECOND_LEVELS = new Set(["co", "com", "net", "org", "ac", "go", "gov", "edu", "or", "ne", "mil"]);
const MULTI_LABEL_SUFFIXES = new Set([
  // Korea: other second levels, and the 17 metropolitan and provincial ones
  "re.kr", "pe.kr", "ms.kr", "hs.kr", "es.kr", "sc.kr", "kg.kr",
  "seoul.kr", "busan.kr", "daegu.kr", "incheon.kr", "gwangju.kr", "daejeon.kr", "ulsan.kr", "sejong.kr", "gyeonggi.kr",
  "gangwon.kr", "chungbuk.kr", "chungnam.kr", "jeonbuk.kr", "jeonnam.kr", "gyeongbuk.kr", "gyeongnam.kr", "jeju.kr",
  // United Kingdom
  "me.uk", "ltd.uk", "plc.uk",
  // Hosting platforms
  "github.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app", "web.app", "firebaseapp.com", "azurewebsites.net",
  "cloudfront.net", "onrender.com", "herokuapp.com", "blogspot.com",
]);

/** Whether the last two labels of a name are a public suffix this file knows. */
function twoLabelSuffix(labels: string[]): boolean {
  const [second, tld] = labels.slice(-2) as [string, string];
  return (tld.length === 2 && COUNTRY_SECOND_LEVELS.has(second)) || MULTI_LABEL_SUFFIXES.has(`${second}.${tld}`);
}

const normal = (host: string): string => host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/^\.+|\.+$/g, "");
const isIp = (h: string): boolean => h.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h);

/** The registrable domain (eTLD+1) of a host or cookie domain; an IP address or a single name is its own. */
export function registrableDomain(host: string): string {
  const h = normal(host);
  if (isIp(h)) return h;
  const labels = h.split(".");
  if (labels.length <= 2) return h;
  const n = twoLabelSuffix(labels) ? 3 : 2;
  return labels.slice(-n).join(".");
}

export interface LoginHost { domain: string; where: string; at: string }
type Table = Record<string, { where: string; at: string }>;

/** The kv namespace (a dot keeps it apart from connector namespaces, which are [a-z0-9_]+). */
const NS = "web.login_hosts";
const KEY = "all";
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class LoginHosts {
  /**
   * The list, read from the kv once and kept here (every read of a page asks has()); changed only through add and
   * clear. An entry the kv refused to store (the vault is locked) stays here until the daemon stops.
   */
  private cache?: Table;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly kv: Pick<KvStore, "get" | "set" | "delete">,
    private readonly clock: Clock = systemClock,
    /** Told when the store fails (the list then holds in memory). */
    private readonly onError: (message: string) => void = () => {},
    /** Told the new domains after a local add (an attached PC passes them on to its hub). */
    private readonly onAdded: (domains: string[]) => void = () => {},
  ) {}

  /** Records the registrable domains of `domains`; returns those not listed before. */
  add(domains: string[], where: "local" | `node:${string}`): Promise<string[]> {
    return this.serial(async () => {
      const table = this.table();
      const at = new Date(this.clock.now()).toISOString();
      const added: string[] = [];
      for (const d of domains) {
        const domain = registrableDomain(d);
        if (domain === "" || Object.hasOwn(table, domain)) continue;
        added.push(domain);
        table[domain] = { where, at };
      }
      if (added.length === 0) return added;
      try {
        await this.kv.set(NS, KEY, JSON.stringify(table));
      } catch (e) {
        this.onError(`could not record the signed-in sites (${errorText(e)}); they hold in memory until the daemon stops`);
      }
      if (where === "local") {
        try { this.onAdded(added); } catch (e) { this.onError(`could not pass on the signed-in sites (${errorText(e)})`); }
      }
      return added;
    });
  }

  /** The `where` of the entry that matches the host (same rule as has), or undefined. */
  whereOf(host: string): string | undefined {
    const table = this.table();
    const labels = normal(host).split(".");
    for (let i = 0; i < labels.length; i++) {
      const e = table[labels.slice(i).join(".")];
      if (e && Object.hasOwn(table, labels.slice(i).join("."))) return e.where;
    }
    return undefined;
  }

  /** Whether the host is one of the listed domains or under one. */
  has(host: string): boolean {
    const table = this.table();
    const labels = normal(host).split(".");
    for (let i = 0; i < labels.length; i++) if (Object.hasOwn(table, labels.slice(i).join("."))) return true;
    return false;
  }

  list(): LoginHost[] {
    return Object.entries(this.table()).map(([domain, v]) => ({ domain, ...v })).sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /** Forgets every listed domain; returns how many there were. */
  clear(): Promise<number> {
    return this.serial(async () => {
      const n = Object.keys(this.table()).length;
      this.cache = Object.create(null) as Table;
      await this.kv.delete(NS, KEY);
      return n;
    });
  }

  /** One change at a time: each one starts from the table the one before left. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private table(): Table {
    if (this.cache) return this.cache;
    const out: Table = Object.create(null) as Table;
    let v: string | undefined;
    try { v = this.kv.get(NS, KEY); } catch (e) {
      this.onError(`could not read the signed-in sites (${errorText(e)})`);
      return out;   // not kept: read again next time
    }
    if (v !== undefined) {
      try {
        const t: unknown = JSON.parse(v);
        if (t && typeof t === "object" && !Array.isArray(t)) {
          for (const [d, e] of Object.entries(t as Record<string, unknown>)) {
            const x = e as { where?: unknown; at?: unknown } | null;
            if (x && typeof x.where === "string" && typeof x.at === "string") out[d] = { where: x.where, at: x.at };
          }
        }
      } catch { /* unreadable: treated as empty */ }
    }
    this.cache = out;
    return out;
  }
}
