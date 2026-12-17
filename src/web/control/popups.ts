// Pop-up permission for the sites browser sessions work on (B1, design 5 6.5, J6). Chrome blocks a pop-up a page opens
// without a user gesture (a payment flow stops there); with `browser.popups: work_sites` each registrable domain a session
// navigates to may open pop-ups, with `all` every site may. The permission lives in a browser (a profile, through its
// extension), so the list of what Sonbal allowed is kept per browser in kv (`popups:<browser id>`): it survives a
// restart, and `browser popups reset` gives exactly those back to the browser's own setting; a setting the user made is
// never touched. Only committed top-level navigations the browser reports call `visited`: nothing a page says allows a site.
import type { Config } from "../../core/config.js";
import type { KvStore } from "../../core/kv.js";
import { sitePatterns } from "../extension/wire.js";
import { registrableDomain } from "../login-hosts.js";
import { KV_NS, type Backend } from "./types.js";

/** The kv key (in KV_NS) of one browser's list. */
export const popupsKey = (browserId: string): string => `popups:${browserId}`;
const KEY = /^popups:(.+)$/;
/** The entry (and the content-settings pattern) for every site, `browser.popups: all`. */
export const ALL_SITES = "<all_urls>";

/**
 * One browser's list: the sites Sonbal allowed pop-ups on, `pending` while the browser has not confirmed the allow (it
 * may hold it all the same: an answer can be lost), and `reset` while a reset waits for the browser to connect.
 */
interface Entry { site: string; pending?: true }
interface BrowserList { sites: Entry[]; reset?: true }

const LOOPBACK = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");
const IP = (host: string): boolean => host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

/**
 * The site of a web address for pop-ups and the page hook: its registrable domain ("shop.example.com" -> "example.com"),
 * or its origin for a loopback or IP host ("http://127.0.0.1:8731"). Anything that is no http(s) address has none.
 * The registrable domain is approximate: login-hosts' eTLD+1, which knows the two-label country suffixes and a short list
 * of others, not the full Public Suffix List. A host under a shared suffix it does not know (one customer's site on a
 * hosting domain) counts as that whole domain, so its pop-up permission (and the page hook) cover every site there.
 */
export function siteOf(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname === "") return undefined;
  const host = u.hostname.toLowerCase();
  if (IP(host) || LOOPBACK(host)) return u.origin;
  const site = registrableDomain(host);
  return site.includes(".") ? site : undefined;
}

/** The content-settings patterns of sites. */
const patternsOf = (sites: string[]): string[] => sites.flatMap((s) => (s === ALL_SITES ? [ALL_SITES] : sitePatterns([s])));

type Kv = Pick<KvStore, "get" | "set" | "delete" | "keys">;

/** Per kv store and per browser: one write chain (one browser's writes never wait on another's) and the list as last read. */
interface Shared { chain: Promise<unknown>; list?: BrowserList }
const shared = new WeakMap<object, Map<string, Shared>>();

function sharedOf(kv: Kv, browserId: string): Shared {
  let m = shared.get(kv);
  if (!m) { m = new Map(); shared.set(kv, m); }
  let s = m.get(browserId);
  if (!s) { s = { chain: Promise.resolve() }; m.set(browserId, s); }
  return s;
}

function serial<T>(kv: Kv, browserId: string, fn: () => Promise<T>): Promise<T> {
  const s = sharedOf(kv, browserId);
  const p = s.chain.then(fn, fn);
  s.chain = p.catch(() => undefined);
  return p;
}

function parse(text: string | undefined): BrowserList {
  if (text === undefined) return { sites: [] };
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { sites: [] }; }
  const o = typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const seen = new Set<string>();
  const sites: Entry[] = [];
  for (const e of Array.isArray(o.sites) ? o.sites : []) {
    const site = typeof e === "object" && e !== null ? (e as Record<string, unknown>).site : undefined;
    if (typeof site !== "string" || site === "" || seen.has(site)) continue;
    seen.add(site);
    sites.push({ site, ...((e as Record<string, unknown>).pending === true ? { pending: true as const } : {}) });
  }
  return { sites, ...(o.reset === true ? { reset: true as const } : {}) };
}

function read(kv: Kv, browserId: string): BrowserList {
  const s = sharedOf(kv, browserId);
  s.list ??= parse(kv.get(KV_NS, popupsKey(browserId)));
  return { sites: s.list.sites.map((e) => ({ ...e })), ...(s.list.reset ? { reset: true as const } : {}) };
}

async function write(kv: Kv, browserId: string, list: BrowserList): Promise<void> {
  if (list.sites.length === 0 && !list.reset) await kv.delete(KV_NS, popupsKey(browserId));
  else await kv.set(KV_NS, popupsKey(browserId), JSON.stringify(list));
  sharedOf(kv, browserId).list = list;
}

const perSite = (b: Backend | undefined): b is Backend => b !== undefined && b.caps.popups === "per_site";

/**
 * Applies a reset that waited for the browser: every pattern its extension set goes (named or not). Answers the list after
 * it; a failure leaves the reset waiting.
 */
async function applyReset(kv: Kv, b: Backend, list: BrowserList): Promise<BrowserList> {
  if (!list.reset) return list;
  await b.clearPopups(patternsOf(list.sites.map((e) => e.site)), { all: true });
  const after: BrowserList = { sites: [] };
  await write(kv, b.browserId, after);
  return after;
}

/** Allows the entries that match `which` in one request; they are confirmed (no longer pending) once the browser answered. */
async function allow(kv: Kv, b: Backend, list: BrowserList, which: (e: Entry) => boolean): Promise<void> {
  const sites = list.sites.filter(which).map((e) => e.site);
  if (sites.length === 0) return;
  await b.allowPopups(patternsOf(sites));
  const now = read(kv, b.browserId);
  await write(kv, b.browserId, { ...now, sites: now.sites.map((e) => (sites.includes(e.site) ? { site: e.site } : e)) });
}

/** Every browser's list of sites, by browser id (the browsers with none are left out). */
export function popupLists(kv: Kv): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const k of kv.keys(KV_NS)) {
    const m = KEY.exec(k);
    if (!m) continue;
    const sites = read(kv, m[1]!).sites.map((e) => e.site);
    if (sites.length > 0) out[m[1]!] = sites;
  }
  return out;
}

/** How a reset went: the sites given back, the browsers cleared at once and those that are cleared when they connect. */
export interface PopupReset { sites: number; now: number; pending: number }

/** Resets one browser's list: at once when `b` is that browser and connected, else marked to happen when it connects. */
function resetOne(kv: Kv, browserId: string, b: Backend | undefined): Promise<{ sites: number; state: "none" | "now" | "pending" }> {
  return serial(kv, browserId, async () => {
    const list = read(kv, browserId);
    const sites = list.sites.length;
    if (sites === 0 && !list.reset) return { sites, state: "none" as const };
    if (perSite(b) && b.browserId === browserId && b.connected()) {
      try {
        await b.clearPopups(patternsOf(list.sites.map((e) => e.site)), { all: true });
        await write(kv, browserId, { sites: [] });
        return { sites, state: "now" as const };
      } catch {
        // An unclear answer: the browser may or may not have cleared, so the reset waits for its next link up.
      }
    }
    await write(kv, browserId, { sites: [], reset: true });
    return { sites, state: "pending" as const };
  });
}

/**
 * `browser popups reset` (J6) for every browser with a list: a connected one (`backendOf` answers it) is cleared at once,
 * the others are marked and cleared when they next connect (ControlSessions applies it).
 */
export async function resetAllPopups(kv: Kv, backendOf: (browserId: string) => Backend | undefined): Promise<PopupReset> {
  const r: PopupReset = { sites: 0, now: 0, pending: 0 };
  for (const k of kv.keys(KV_NS)) {
    const m = KEY.exec(k);
    if (!m) continue;
    const one = await resetOne(kv, m[1]!, backendOf(m[1]!));
    r.sites += one.sites;
    if (one.state === "now") r.now++;
    else if (one.state === "pending") r.pending++;
  }
  return r;
}

export class PopupSites {
  /** `backend`: the browser a visit is in (or a sync goes to); none, or one that cannot set per-site pop-ups, gets nothing. */
  constructor(private readonly kv: Kv, private readonly backend: () => Backend | undefined, private readonly cfg: () => Config["browser"]) {}

  /** The sites Sonbal allowed pop-ups on in this browser (`ALL_SITES` for every site), in the order they were allowed. */
  list(): string[] {
    const b = this.backend();
    return b ? read(this.kv, b.browserId).sites.map((e) => e.site) : [];
  }

  /**
   * A session's tab committed a top-level navigation to `url` (the browser reported it). Under work_sites its site is
   * allowed once in this browser, under all every site once, under chrome_default nothing. The entry is kept (pending)
   * before the browser is asked, so a reset always knows it; one the browser did not confirm stays pending and is asked
   * again at the next visit. A browser with a launch flag for pop-ups (the dedicated window) is sent nothing.
   */
  visited(url: string): Promise<void> {
    const policy = this.cfg().popups;
    if (policy === "chrome_default") return Promise.resolve();
    const site = policy === "all" ? ALL_SITES : siteOf(url);
    const b = this.backend();
    if (site === undefined || !perSite(b)) return Promise.resolve();
    const id = b.browserId;
    return serial(this.kv, id, async () => {
      let list = await applyReset(this.kv, b, read(this.kv, id));
      if (!list.sites.some((e) => e.site === site)) {
        list = { ...list, sites: [...list.sites, { site, pending: true }] };
        await write(this.kv, id, list);
      }
      await allow(this.kv, b, list, (e) => e.pending === true);
    });
  }

  /**
   * The browser connected: a reset that waited is applied, then the pending entries (with `all`, every entry: once per
   * daemon run, since allowPopups is idempotent and an extension installed again has lost them) are allowed again.
   */
  sync(o: { all: boolean }): Promise<void> {
    const b = this.backend();
    if (!perSite(b)) return Promise.resolve();
    return serial(this.kv, b.browserId, async () => {
      const list = await applyReset(this.kv, b, read(this.kv, b.browserId));
      await allow(this.kv, b, list, (e) => o.all || e.pending === true);
    });
  }

  /** Resets this browser's list (at once when it is connected, else when it connects); answers how many sites. */
  async reset(): Promise<number> {
    const b = this.backend();
    if (!b) return 0;
    return (await resetOne(this.kv, b.browserId, b)).sites;
  }
}
