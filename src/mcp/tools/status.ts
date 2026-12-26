// status: the daemon, vault, problems and connector counts; with a connector, its health check and limit usage.
import type { ConnectorDef } from "../../connectors/schema.js";
import type { Core } from "../../core/index.js";
import { keyExpiries } from "../../core/key-expiry.js";
import type { Envelope } from "../../core/types.js";
import { clientKey } from "../calls/tracker.js";
import type { ToolCtx, ToolSpec, Toolset } from "../toolset.js";
import { callOption, membersOf, profilesOf, requestOf, unknownConnector, usageOf, type DaemonInfo } from "./common.js";

const NOTICES = 10;
import { mcpSummary } from "../../mcp-ext/summary.js";

const ALL = "all";
const HEALTH_TIMEOUT_MS = 30_000;
/** Of a failed check of many: the reason, short. */
const ERROR_CHARS = 240;

export function statusTool(core: Core, daemon: DaemonInfo, toolset: Toolset): ToolSpec {
  return {
    name: "status",
    description: "Without arguments: daemon, vault, configuration problems, the last 7 days' notices, state files restored after damage "
      + "and how many connectors are usable. "
      + "With a connector: runs its health request and shows its limit usage and registered profiles. "
      + "With connector \"all\": runs the health request of every usable connector at once (30 s limit each).",
    input: { connector: { type: "string", description: "Connector id to check, or \"all\"." } },
    readOnly: true,
    view: true,
    auditArgs: ["connector"],
    async handler(a, t) {
      if (typeof a.connector !== "string") {
        const list = core.registry.list();
        return {
          ok: true,
          data: {
            daemon: {
              pid: daemon.pid, version: daemon.version, node: process.version,
              uptime_s: Math.max(0, Math.round((core.clock.now() - daemon.started) / 1000)),
              sessions: daemon.sessions().map((s) => ({
                client: s.info.client, route: s.info.route, capabilities: s.info.capabilities, ...(s.info.shim ? { shim: s.info.shim } : {}),
              })),
            },
            ...(core.updates ? { updates: core.updates.info() } : {}),
            vault: { state: core.vault.state, protection: core.vault.protection, locked_reason: core.vault.lockedReason },
            config_errors: core.config.errors(),
            locks: core.locks.get(),
            connector_errors: core.registry.errors(),
            notices: core.notices.recent(NOTICES),
            state_repairs: core.repairs.list(),
            connectors: { usable: list.filter((c) => core.registry.usable(c.def.id)).length, total: list.length },
            ...(mcpSummary(core).length ? { mcp_servers: mcpSummary(core) } : {}),
            calls: callsOf(core, toolset, t),
          },
        };
      }
      const id = a.connector;
      if (id === ALL) return checkAll(core, t);
      const c = core.registry.get(id);
      if (!c) return unknownConnector(id, core);
      if (c.def.kind === "bundle") {
        const members = membersOf(core, c.def);
        return {
          ok: true,
          data: {
            connector: id, kind: "bundle", usable: core.registry.usable(id), members,
            health: `A bundle has no health request: it sends nothing itself and calls its members. Check a member with status("<member>")`
              + (members.length ? `, e.g. status("${members[0]!.id}").` : "."),
          },
        };
      }
      const expiries = keyExpiries(core, id);
      const extra = { profiles: profilesOf(core, id), ...(expiries.length ? { key_expiry: expiries } : {}) };
      const h = c.def.health;
      if (!h) {
        return {
          ok: true,
          data: { connector: id, usable: core.registry.usable(id), health: "This connector declares no health request; try one of its tools or get." },
          ...extra, usage: usageOf(core, id, t.session.info.standalone !== undefined),
        };
      }
      const env = await healthCall(core, id, h, t);
      // usage is read after the call so the health request counts
      return { ...env, ...extra, usage: usageOf(core, id, t.session.info.standalone !== undefined) };
    },
  };
}

/** This client's calls: running ones (this status call left out), finished results it has not received, and the busy lines (labels only). */
function callsOf(core: Core, toolset: Toolset, t: ToolCtx): Record<string, unknown> {
  const key = clientKey(t.session.info);
  const now = Date.now();
  const secs = (from: number): number => Math.max(0, Math.round((now - from) / 1000));
  return {
    running: toolset.calls.running(key).filter((r) => r.call_id !== t.call?.id)
      .map((r) => ({ call_id: r.call_id, tool: r.tool, running_s: secs(r.started_at), ...(r.step !== undefined ? { step: r.step } : {}) })),
    unreceived: toolset.calls.unreceived(key).map((r) => ({ call_id: r.call_id, tool: r.tool, ended_s_ago: secs(r.ended_at) })),
    // The kind of line (local, extension, uia-pass) and the site host only: a pairing id in the key is not shown.
    lines: core.queue.busy().map((l) => ({
      kind: l.key.split("|")[0], waiting: l.waiting,
      ...(l.running ? { running_s: secs(l.running.since), ...(l.running.label !== undefined ? { host: l.running.label } : {}) } : {}),
    })),
  };
}

type Health = NonNullable<ConnectorDef["health"]>;

function healthCall(core: Core, id: string, h: Health, t: ToolCtx, signal?: AbortSignal): Promise<Envelope> {
  return core.pipeline.call(
    requestOf({ connector: id, path: h.path, params: h.params, body: h.json, headers: h.headers, account: h.account }, h.method ?? "GET"),
    { tool: "status", session: t.session.info, mode: "get", resent: t.resent, ...(t.via !== undefined ? { via: t.via } : {}), ...(signal ? { signal } : {}), ...callOption(t) },
  );
}

/** status("all"): the health request of every usable connector that has one, all at once. */
async function checkAll(core: Core, t: ToolCtx): Promise<Envelope> {
  const results: Record<string, Record<string, unknown>> = {};
  const unchecked: string[] = [];
  const notUsable: string[] = [];
  const jobs: Array<Promise<void>> = [];
  for (const { def } of core.registry.list()) {
    if (def.kind === "bundle") { unchecked.push(def.id); continue; }       // a bundle sends nothing itself
    if (!core.registry.usable(def.id)) { notUsable.push(def.id); continue; }
    if (!def.health) { unchecked.push(def.id); continue; }
    const id = def.id;
    const h = def.health;
    jobs.push((async () => {
      const started = core.clock.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ctrl = new AbortController();
      const timeout = new Promise<Envelope>((resolve) => {
        timer = setTimeout(() => {
          resolve({ ok: false, cause: "unreachable", error: `timed out after ${HEALTH_TIMEOUT_MS / 1000} s${(def.timeout_s ?? 0) * 1000 > HEALTH_TIMEOUT_MS ? `; this one is often slow, not down: an ordinary call waits up to ${def.timeout_s} s` : ""}` });
          ctrl.abort();         // the request in flight is cancelled, not left running
        }, HEALTH_TIMEOUT_MS);
      });
      let env: Envelope;
      try {
        env = await Promise.race([healthCall(core, id, h, t, ctrl.signal), timeout]);
      } catch (e) {
        env = { ok: false, cause: "plugin_error", error: e instanceof Error ? e.message : String(e) };
      } finally {
        clearTimeout(timer);
      }
      results[id] = {
        ok: env.ok,
        ...(typeof env.cause === "string" ? { cause: env.cause } : {}),
        ...(typeof env.http_status === "number" ? { http_status: env.http_status } : {}),
        ...(!env.ok && typeof env.error === "string" ? { error: env.error.replace(/\s+/g, " ").slice(0, ERROR_CHARS) } : {}),
        elapsed_ms: typeof env.elapsed_ms === "number" ? env.elapsed_ms : Math.max(0, core.clock.now() - started),
      };
    })());
  }
  await Promise.all(jobs);
  const sorted = Object.fromEntries(Object.entries(results).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return {
    ok: true,
    data: {
      // Nothing checked is not "all fine": ok needs at least one connector that answered its health request.
      ok: jobs.length > 0 && Object.values(sorted).every((r) => r.ok === true), checked: jobs.length, results: sorted, unchecked: unchecked.sort(),
      not_usable: notUsable.sort(),
    },
    ...(jobs.length === 0 ? { notes: ["No usable connector has a health check, so nothing was checked."] } : {}),
  };
}
