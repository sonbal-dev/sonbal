// Which browser a hub session drives (B5, design 10.1). A session on the hub (claude.ai, a remote app, a PC's relayed
// client) gets one backend when it first calls a browser tool and keeps it (J10): until `browser_tabs end`, `use_node`
// or 30 minutes without a call. A bound PC that goes away is never swapped for another one silently; the call says so.
//
// The order, verbatim from 10.1: an attached PC with the extension (several: the one this person used last), then an
// attached PC with only a browser, then the hub's own browser. A PC's relayed client uses its own PC only.
import { EventEmitter } from "node:events";
import { BRAND } from "../brand.js";
import { onThisComputer } from "../core/screen.js";
import { SonbalError, type Clock, type SessionInfo } from "../core/types.js";
import { BROWSER_CONTROL, OWN_BROWSER_CAPABILITY } from "../node-link.js";
import { SESSION_IDLE_MS, sessionId, type SessionKey } from "../web/control/session.js";
import type { JobHub } from "./jobs.js";

/** What a hub session's browser calls go to: an attached PC (a `browser.control` job) or the hub's own browser. */
export type BackendRef = { kind: "node"; nodeId: string; name: string } | { kind: "hub" };

/** The name `use_node` gives the hub's own browser. */
export const HUB_BROWSER_NAME = "server";

const nodeRef = (n: { id: string; name: string }): BackendRef => ({ kind: "node", nodeId: n.id, name: n.name });

/**
 * The backend a new hub session gets. An attached session (a PC's relayed client) is a local session on its own PC
 * (10.1): that PC if it lists `browser.control`, else none (no fallback to another PC or the hub). Any other session:
 * a PC with the extension first, then one with a browser, then the hub's own browser when it has one.
 */
export function pickBackend(session: SessionInfo, jobs: Pick<JobHub, "pick" | "node">, hubBrowser: boolean): BackendRef | undefined {
  if (session.route === "attached") {
    if (session.node === undefined) return undefined;
    const own = jobs.pick(BROWSER_CONTROL, session.node);
    return own !== undefined && own.id === session.node ? nodeRef(own) : undefined;
  }
  if (hubBrowser && onThisComputer(session.route)) return { kind: "hub" };   // a client on this machine: the browser in front of it
  const n = jobs.pick(BROWSER_CONTROL, undefined, { favor: OWN_BROWSER_CAPABILITY });
  if (n !== undefined) return nodeRef(n);
  return hubBrowser ? { kind: "hub" } : undefined;
}

export interface HubBrowsersOptions {
  /** Whether `session` may use a browser of this machine now (none given: an app of the hub). */
  hubBrowser(session?: SessionInfo): boolean;
  clock: Clock;
  /** How long a binding stands without a call (30 min, as a PC's browser session). */
  idleMs?: number;
  /**
   * Where the bindings are kept (core.kv), so a restarted hub sends a session to the PC that still holds its tabs
   * instead of answering that it has none or picking another PC. Without it they live in memory only.
   */
  store?: BindingStore;
}

/** The part of core.kv the bindings use. */
export interface BindingStore {
  get(ns: string, key: string): string | undefined;
  keys(ns: string): string[];
  set(ns: string, key: string, value: string): Promise<void>;
  delete(ns: string, key: string): Promise<void>;
}

const KV_NS = "hub-browsers";
/** A binding's last-use time is written again when it is at least this old, not on every call. */
const TOUCH_WRITE_MS = 60_000;

interface Binding { ref: BackendRef; at: number; key: SessionKey; written?: number }

/** A live binding as the admin page shows it: the session's id (sessionId), its name and client, the browser, idle seconds. */
export interface HubBinding { id: string; session: string; client: string; backend: BackendRef; idle_s: number }

/**
 * The hub's browser sessions' bindings. It emits `changed` when the PCs that can drive a browser change (a stream opened
 * or closed, a capability push), so the tool list follows (tools/list_changed).
 */
export class HubBrowsers extends EventEmitter {
  private readonly bindings = new Map<string, Binding>();
  private readonly idleMs: number;

  constructor(private readonly jobs: JobHub, private readonly o: HubBrowsersOptions) {
    super();
    this.setMaxListeners(0);
    this.idleMs = o.idleMs ?? SESSION_IDLE_MS;
    jobs.onChange(() => { this.emit("changed"); });
    this.load();
  }

  /** The bindings an earlier hub kept; a damaged or idle one is dropped. */
  private load(): void {
    const store = this.o.store;
    if (store === undefined) return;
    const now = this.o.clock.now();
    for (const id of store.keys(KV_NS)) {
      try {
        const b = JSON.parse(store.get(KV_NS, id) ?? "") as Binding;
        const ok = typeof b.at === "number" && typeof b.key?.client === "string" && typeof b.key?.name === "string" && sessionId(b.key) === id
          && (b.ref?.kind === "hub" || (b.ref?.kind === "node" && typeof b.ref.nodeId === "string" && typeof b.ref.name === "string"));
        if (ok && now - b.at <= this.idleMs) { this.bindings.set(id, { ref: b.ref, at: b.at, key: b.key, written: b.at }); continue; }
      } catch { /* dropped below */ }
      this.forget(id);
    }
  }

  private keep(id: string, b: Binding): void {
    this.bindings.set(id, b);
    this.write(id, b);
  }

  private write(id: string, b: Binding): void {
    if (this.o.store === undefined) return;
    b.written = b.at;
    void this.o.store.set(KV_NS, id, JSON.stringify({ ref: b.ref, at: b.at, key: b.key })).catch(() => undefined);
  }

  private forget(id: string): void {
    this.bindings.delete(id);
    void this.o.store?.delete(KV_NS, id).catch(() => undefined);
  }

  /** The session's backend, picked on first use and kept while it is used within the idle time. */
  bind(key: SessionKey, session: SessionInfo): BackendRef {
    const id = sessionId(key);
    const now = this.o.clock.now();
    let held = this.live(id, now);
    // This machine's browser, bound before the user switched it off for apps: picked anew.
    if (held?.ref.kind === "hub" && !this.o.hubBrowser(session)) { this.forget(id); held = undefined; }
    if (held !== undefined) {
      held.at = now;
      if (now - (held.written ?? 0) >= TOUCH_WRITE_MS) this.write(id, held);
      return held.ref;
    }
    const ref = pickBackend(session, this.jobs, this.o.hubBrowser(session));
    if (ref === undefined) throw this.noBrowser(session);
    this.keep(id, { ref, at: now, key });
    return ref;
  }

  /** The session's backend, when one is bound (and not idle); a look does not renew it. */
  bound(key: SessionKey): BackendRef | undefined {
    return this.live(sessionId(key), this.o.clock.now())?.ref;
  }

  release(key: SessionKey): void {
    this.forget(sessionId(key));
  }

  /** The live bindings (an idle one is dropped, as bound() does). */
  list(): HubBinding[] {
    const now = this.o.clock.now();
    const out: HubBinding[] = [];
    for (const id of [...this.bindings.keys()]) {
      const b = this.live(id, now);
      if (b !== undefined) out.push({ id, session: b.key.name, client: b.key.client, backend: b.ref, idle_s: Math.floor((now - b.at) / 1000) });
    }
    return out;
  }

  /** Drops the binding of the session `id` (sessionId); answers what it was bound to, undefined when none. */
  releaseId(id: string): { ref: BackendRef; key: SessionKey } | undefined {
    const b = this.live(id, this.o.clock.now());
    if (b === undefined) return undefined;
    this.forget(id);
    return { ref: b.ref, key: b.key };
  }

  /** Binds the session to the PC called `name`, or to the hub's own browser (`server`). */
  useNode(key: SessionKey, session: SessionInfo, name: string): BackendRef {
    if (session.route === "attached") {
      throw new SonbalError("bad_request", "this session uses its own PC's browser; use_node works for sessions that run on the hub", {
        next_steps: ["Use a client of the hub (an app) to choose another PC's browser."],
      });
    }
    const usable = this.usableNames(session);
    let ref: BackendRef | undefined;
    if (name === HUB_BROWSER_NAME) ref = this.o.hubBrowser(session) ? { kind: "hub" } : undefined;
    else {
      const n = this.jobs.online().find((x) => x.name === name && x.capabilities.includes(BROWSER_CONTROL));
      if (n !== undefined) ref = nodeRef(n);
    }
    if (ref === undefined) {
      throw new SonbalError("bad_request", `"${name}" is not a browser this hub can use now; nothing was changed. Usable: ${usable.length > 0 ? usable.join(", ") : "none"}.`, {
        next_steps: usable.length > 0 ? [`browser_tabs use_node with one of: ${usable.join(", ")}.`] : ["Turn on a PC with your browser (attached to this hub), or use the hub's :browser image."],
      });
    }
    this.keep(sessionId(key), { ref, at: this.o.clock.now(), key });
    return ref;
  }

  /** Whether the browser tools are listed for this session: it has a browser to reach. */
  listed(session: SessionInfo): boolean {
    if (session.route === "attached") {
      return session.node !== undefined && this.jobs.pick(BROWSER_CONTROL, session.node)?.id === session.node;
    }
    return this.jobs.pick(BROWSER_CONTROL) !== undefined || this.o.hubBrowser(session);
  }

  /** Whether the PC `nodeId` is connected and heard from lately. */
  online(nodeId: string): boolean {
    return this.jobs.online().some((n) => n.id === nodeId);
  }

  /** The names `use_node` accepts now. */
  usableNames(session?: SessionInfo): string[] {
    const names = this.jobs.online().filter((n) => n.capabilities.includes(BROWSER_CONTROL)).map((n) => n.name);
    if (this.o.hubBrowser(session)) names.push(HUB_BROWSER_NAME);
    return names;
  }

  private live(id: string, now: number): Binding | undefined {
    const b = this.bindings.get(id);
    if (b === undefined) return undefined;
    if (now - b.at > this.idleMs) { this.forget(id); return undefined; }
    return b;
  }

  private noBrowser(session: SessionInfo): SonbalError {
    if (session.route === "attached") {
      return new SonbalError("no_browser", "your PC has no browser the hub can drive: it has no paired extension and no Chrome or Edge it can start", {
        next_steps: [
          `Pair the ${BRAND.product} extension in Chrome or Edge on that PC, or install one of them there.`,
          "Check that the PC is attached and its daemon runs (`status`).",
        ],
      });
    }
    return new SonbalError("no_browser", "no attached PC with a browser is online, and this hub has no browser", {
      next_steps: [
        `Pair the ${BRAND.product} extension in your browser on an attached PC, and keep that PC on.`,
        "Attach a PC that has Chrome or Edge installed.",
        `Or run the hub from the ${BRAND.product} :browser image, which has its own browser (no sign-ins).`,
      ],
    });
  }
}
