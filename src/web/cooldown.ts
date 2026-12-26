// Bot-check cooldowns (design 6.5): a renderer that met a bot check it could not wait out rests 15 minutes on that host,
// so the next reads skip it at once instead of waiting 30 s again. Kept in core.kv (a daemon restart keeps them) and
// cleared by a successful read of that host through that renderer.
import type { Clock } from "../core/types.js";
import type { KvStore } from "../core/kv.js";
import { errorText } from "../core/util.js";

export const COOLDOWN_MS = 15 * 60_000;
/**
 * The kv namespace. Connector ids are [a-z0-9_]+ (connectors use theirs as namespaces), so a name with a dot is never
 * a connector's.
 */
const NS = "web.cooldown";
/**
 * Hosts read in the browser first (ruling R38): a site whose bot protection refused the direct read while a browser then
 * read it. Its direct reads are skipped for this long, because a non-browser request can get this network blocked on
 * the site for a while (the user's own browser included). Same table shape, another namespace.
 */
export const BROWSER_FIRST_NS = "web.browser_first";
export const BROWSER_FIRST_MS = 7 * 24 * 60 * 60_000;
/**
 * Hosts whose pages asked this machine's own browser to sign in while the user's browser then read them: for this long
 * their reads go straight to the user's (survey forms read one after another each cost ten seconds at the sign-in page).
 */
export const NEEDS_SIGN_IN_NS = "web.needs_sign_in";
export const NEEDS_SIGN_IN_MS = 60 * 60_000;
/** All cooldowns in one value ({"renderer|host": until}), so each write can drop the ones that ended. */
const KEY = "all";

const keyOf = (renderer: string, host: string): string => `${renderer}|${host.toLowerCase().replace(/\.+$/, "")}`;
type Table = Record<string, number>;

export class Cooldowns {
  private static readonly perStore = new WeakMap<object, Map<string, Cooldowns>>();

  /** One instance per kv store and namespace, so the in-memory copy (below) is shared by every read of that core. */
  static shared(kv: Pick<KvStore, "get" | "set">, clock: Clock, onError?: (message: string) => void, o: { ns?: string; durationMs?: number } = {}): Cooldowns {
    let byNs = Cooldowns.perStore.get(kv);
    if (!byNs) { byNs = new Map(); Cooldowns.perStore.set(kv, byNs); }
    const ns = o.ns ?? NS;
    let c = byNs.get(ns);
    if (!c) { c = new Cooldowns(kv, clock, onError, o); byNs.set(ns, c); }
    return c;
  }

  /**
   * What this process knows, kv or not. The kv refuses writes while the vault is locked (and a disk can fail): the
   * cooldown then still holds in memory until the daemon stops, which is what keeps a locked vault from sending every
   * read into the same 30-second bot-check wait.
   */
  private readonly memory = new Map<string, number>();

  constructor(
    private readonly kv: Pick<KvStore, "get" | "set">,
    private readonly clock: Clock,
    /** Told when the store fails; the read goes on with the in-memory copy. */
    private readonly onError: (message: string) => void = () => {},
    o: { ns?: string; durationMs?: number } = {},
  ) {
    this.ns = o.ns ?? NS;
    this.durationMs = o.durationMs ?? COOLDOWN_MS;
  }

  private readonly ns: string;
  private readonly durationMs: number;

  /** Milliseconds left of this renderer's cooldown on this host, or undefined when there is none. */
  active(renderer: string, host: string): number | undefined {
    const k = keyOf(renderer, host);
    const until = Math.max(this.memory.get(k) ?? 0, this.read()[k] ?? 0);
    const left = until - this.clock.now();
    return left > 0 ? left : undefined;
  }

  /**
   * Starts (or lengthens) the cooldown of `renderer` on `host`, for `ms` (default: the instance's duration). The
   * in-memory copy holds before the first await, so a caller may go on before the store is written.
   */
  async start(renderer: string, host: string, ms = this.durationMs): Promise<void> {
    const k = keyOf(renderer, host);
    const until = Math.max(this.clock.now() + ms, this.memory.get(k) ?? 0);
    this.memory.set(k, until);
    await this.write((t) => { t[k] = until; }, `record the bot-check cooldown of ${renderer} on ${host}`);
  }

  /** Every cooldown still running: its renderer (or network), host and end. */
  entries(): Array<{ renderer: string; host: string; until: number }> {
    const now = this.clock.now();
    const all = new Map<string, number>(Object.entries(this.read()));
    for (const [k, until] of this.memory) all.set(k, Math.max(until, all.get(k) ?? 0));
    const out: Array<{ renderer: string; host: string; until: number }> = [];
    for (const [k, until] of all) {
      if (until <= now) continue;
      const at = k.lastIndexOf("|");
      out.push({ renderer: k.slice(0, at), host: k.slice(at + 1), until });
    }
    return out.sort((a, b) => a.host.localeCompare(b.host) || a.renderer.localeCompare(b.renderer));
  }

  async clear(renderer: string, host: string): Promise<void> {
    const k = keyOf(renderer, host);
    this.memory.delete(k);
    if (this.read()[k] === undefined) return;   // nothing stored: no file write
    await this.write((t) => { delete t[k]; }, `clear the bot-check cooldown of ${renderer} on ${host}`);
  }

  private read(): Table {
    let v: string | undefined;
    try { v = this.kv.get(this.ns, KEY); } catch (e) {
      this.onError(`could not read the bot-check cooldowns (${errorText(e)})`);
      return {};
    }
    if (v === undefined) return {};
    try {
      const t: unknown = JSON.parse(v);
      if (!t || typeof t !== "object" || Array.isArray(t)) return {};
      const out: Table = Object.create(null) as Table;
      for (const [k, n] of Object.entries(t)) if (typeof n === "number" && Number.isFinite(n)) out[k] = n;
      return out;
    } catch { return {}; }
  }

  /** Changes the stored table, dropping the cooldowns that ended; the value expires with the last one. */
  private async write(change: (t: Table) => void, what: string): Promise<void> {
    const now = this.clock.now();
    const t = this.read();
    change(t);
    for (const [k, until] of Object.entries(t)) if (until <= now) delete t[k];
    for (const [k, until] of this.memory) if (until <= now) this.memory.delete(k);
    const last = Math.max(now + 1, ...Object.values(t));
    try {
      await this.kv.set(this.ns, KEY, JSON.stringify(t), { expiresAt: last });
    } catch (e) {
      this.onError(`could not ${what} (${errorText(e)}); it holds in memory until the daemon stops`);
    }
  }
}
