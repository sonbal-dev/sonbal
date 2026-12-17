// The calls that answered still_running, kept in core.kv so a daemon restart does not lose track of them (RV5).
// A call that ended inside its budget is never written. The kv layer does the durable write, the .bak and the repair notice.
import type { KvStore } from "../../core/kv.js";
import type { Logger } from "../../core/log.js";

/** What is kept of an open call: no arguments and no result, only enough to say what became of it. */
export interface PersistedCall {
  id: string; tool: string; clientKey: string; readOnly: boolean; startedAt: number;
  /** Set on load: the daemon restarted while the call ran. */
  interrupted?: true;
}

/** How long an entry is kept (the stored list expires this long after its newest entry). */
export const PERSIST_MS = 24 * 60 * 60_000;
const NS = "calls";
const KEY = "open";

type Kv = Pick<KvStore, "get" | "set">;

const valid = (x: unknown): x is PersistedCall => {
  if (x === null || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.tool === "string" && typeof o.clientKey === "string"
    && typeof o.readOnly === "boolean" && typeof o.startedAt === "number" && Number.isFinite(o.startedAt);
};

export class CallStore {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly kv: Kv, private readonly log: Logger) {}

  /** The stored list; damaged or missing storage reads as empty (the kv layer already reported a repair). */
  load(): PersistedCall[] {
    let text: string | undefined;
    try { text = this.kv.get(NS, KEY); } catch (e) {
      this.log.warn(`calls: the open-call list could not be read: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
    if (text === undefined) return [];
    try {
      const v: unknown = JSON.parse(text);
      if (!Array.isArray(v)) throw new Error("not a list");
      return v.filter(valid).map((c) => ({
        id: c.id, tool: c.tool, clientKey: c.clientKey, readOnly: c.readOnly, startedAt: c.startedAt, ...(c.interrupted ? { interrupted: true as const } : {}),
      }));
    } catch (e) {
      this.log.warn(`calls: the stored open-call list is unusable and was ignored: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }

  /** Saves are chained, one at a time; a failed save is logged and never throws. */
  save(list: PersistedCall[]): Promise<void> {
    const p = this.chain.then(async () => {
      const newest = list.length === 0 ? Date.now() : list.reduce((m, c) => Math.max(m, c.startedAt), -Infinity);
      try { await this.kv.set(NS, KEY, JSON.stringify(list), { expiresAt: newest + PERSIST_MS }); } catch (e) {
        this.log.warn(`calls: the open-call list could not be saved: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    this.chain = p;
    return p;
  }
}
