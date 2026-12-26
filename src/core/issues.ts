// The issues report: failures (sorted into who has to act), slow calls, repeats, and agents' feedback, grouped from
// audit records; with the owner's resolutions folded in.
import type { AuditRecord, AuditResolution } from "./audit.js";
import type { Cause } from "./types.js";
import { PHASES, type Phase, type Phases } from "./phases.js";

export const SLOW_MS = 20_000;
const EXAMPLE_CHARS = 300;
const MAX_GROUPS = 40;
const MAX_FEEDBACK = 50;
/** More failures than this in one group, in the period, is a repeating problem. */
const REPEAT_AT = 3;

/** Who has to act on a failure: Sonbal's code, the agent's use of it, the provider, or the setup (keys, browser, hub). */
export type IssueCategory = "sonbal" | "usage" | "provider" | "setup";

/** Answers that are not failures at all: a call still running, or one waiting for a person. */
const NORMAL: ReadonlySet<Cause> = new Set(["still_running", "needs_approval", "needs_decision", "needs_user"]);
const CATEGORY: Partial<Record<Cause, IssueCategory>> = {
  upstream_error: "provider", unreachable: "provider", rate_limited: "provider", interstitial: "provider",
  not_configured: "setup", vault_locked: "setup", secret_scope: "setup", secret_not_found: "setup", no_browser: "setup",
  extension_outdated: "setup", node_unavailable: "setup", paused_by_user: "setup", quiet_mode: "setup",
  bad_request: "usage", tab_not_owned: "usage", blocked_by_policy: "usage", local_file_blocked: "usage",
  origin_mismatch: "usage", blocked_by_dialog: "usage", unattachable: "usage", token_scope: "usage",
  plugin_error: "sonbal", outcome_unknown: "sonbal", not_executed: "sonbal", engine_failed: "sonbal",
  dialog_loop: "sonbal",
};

/** Errors thrown by the agent's own browser_run code (its locator waits, its JavaScript), not by the engine. */
const AGENT_CODE = /^(SyntaxError|ReferenceError|TypeError|RangeError|TimeoutError|Error: (frame|locator|page|elementHandle)\.[a-zA-Z]+: (?!Protocol error))|^browser_run timed out after \d+ s \(timeout_s\)/;
/** A provider's firewall or bot guard refusing the request behind an MCP server or plugin. */
const PROVIDER_REFUSAL = /blocked by [A-Za-z ]*(WAF|Bot)|Request blocked|Access denied|403 Forbidden|Too Many Requests|HTTP 5\d\d/;

/** Who has to act on one failed call: by its cause, then by what the tool and error say where the cause does not settle it. */
export function categoryOf(cause: Cause | undefined, httpStatus?: number, tool?: string, error?: string): IssueCategory {
  if (typeof httpStatus === "number" && httpStatus >= 500) return "provider";
  const e = error ?? "";
  if (cause === "engine_failed" && tool === "browser_run" && AGENT_CODE.test(e)) return "usage";
  // An agent-browser command the page did not let through (no such element, not visible, covered).
  if (cause === "upstream_error" && tool === "browser") return "usage";
  // The capture and the browser link are Sonbal's own, whatever the site.
  if (cause === "unreachable" && tool === "browser_shot") return "sonbal";
  // The agent sent a browser to a page no extension may drive (chrome://, the Web Store).
  if (cause === "engine_failed" && /navigating to "(chrome|edge|about|chrome-extension):/.test(e)) return "usage";
  // The agent's own browser_tabs reset stopped a call it still had running.
  if (cause === "engine_failed" && /^reset by browser_tabs reset/.test(e)) return "usage";
  if (cause === "plugin_error" && PROVIDER_REFUSAL.test(e)) return "provider";
  // A busy session: the agent sent a call before its last one on that session finished.
  if (cause === "not_executed" && /^browser session \S+ was busy/.test(e)) return "usage";
  if (cause === undefined) {
    if (tool === "admin_login") return "setup";
    if (/was not added: line \d+|is not valid YAML|Invalid connector definition|^Nothing to delete for |has no credential field /i.test(e)) return "usage";
  }
  return (cause !== undefined ? CATEGORY[cause] : undefined) ?? "sonbal";
}

export interface Resolved { status: AuditResolution["status"]; at: string; note?: string; id: string }

export interface IssueGroup {
  tool: string;
  connector?: string;
  cause?: string;
  category: IssueCategory;
  count: number;
  /** Distinct sessions that hit it. */
  sessions: number;
  repeating?: true;
  last: string;
  example_error?: string;
  example_id: string;
  clients: string[];
  resolved?: Resolved;
  /** Failures after the resolution (a fix that did not hold, or a new case). */
  after_resolution?: number;
}

export interface SlowGroup {
  tool: string; connector?: string; count: number; calls: number; p50_ms: number; p95_ms: number; max_ms: number; example_id: string;
  /** Per phase, the p95 over the group's calls that recorded phases (records from before phases were kept have none). */
  phases_p95_ms?: Phases;
  /** The phase the slow calls spent the most time in, and how many of them recorded phases. */
  main_phase?: Phase;
  slow_with_phases?: number;
}

export interface FeedbackItem { ts: string; id: string; kind: string; text: string; about_tool?: string; about_id?: string; client: string; resolved?: Resolved }

export interface IssueReport {
  since: string;
  until: string;
  calls: number;
  /** Failures, not counting the normal answers (still running, waiting for a person). */
  failed: number;
  by_category: Record<IssueCategory, number>;
  /** Open groups, Sonbal's first. */
  failures: IssueGroup[];
  /** Groups the owner resolved that have not failed since. */
  resolved: IssueGroup[];
  slow: SlowGroup[];
  late: number;
  repeated: number;
  feedback: FeedbackItem[];
  resolved_feedback: FeedbackItem[];
  truncated?: string;
  /** Where the records came from: this computer, or the hub (which also holds its PCs' records). */
  source?: string;
  note?: string;
}

function cut(text: string): string {
  const one = text.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim();
  return one.length > EXAMPLE_CHARS ? `${one.slice(0, EXAMPLE_CHARS)}…` : one;
}

function pct(sorted: readonly number[], p: number): number {
  return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** Phase p95s over a group's calls, and the phase its slow calls spent the most time in. */
function phaseSummary(all: readonly Phases[], slow: readonly Phases[]): Pick<SlowGroup, "phases_p95_ms" | "main_phase" | "slow_with_phases"> {
  if (all.length === 0) return {};
  const p95: Phases = {};
  for (const p of PHASES) {
    const v = all.map((x) => x[p]).filter((n): n is number => n !== undefined).sort((a, b) => a - b);
    if (v.length > 0) p95[p] = pct(v, 95);
  }
  let main: Phase | undefined, most = -1;
  for (const p of PHASES) {
    const sum = slow.reduce((n, x) => n + (x[p] ?? 0), 0);
    if (sum > most && sum > 0) { most = sum; main = p; }
  }
  return { phases_p95_ms: p95, ...(main ? { main_phase: main, slow_with_phases: slow.length } : {}) };
}

const ORDER: Record<IssueCategory, number> = { sonbal: 0, usage: 1, setup: 2, provider: 3 };
const groupKey = (tool: string, connector: string | undefined, cause: string | undefined, category: IssueCategory): string => `${tool}\u0000${connector ?? ""}\u0000${cause ?? ""}\u0000${category}`;

/** Groups records (any order) into the report; newest examples win; the latest resolution of a record counts. */
export function issueReport(records: readonly AuditRecord[], since: string, until: string): IssueReport {
  const sorted = [...records].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  // Resolutions first: by the record they name (newest wins), and the failure group of that record.
  const resolutionOf = new Map<string, Resolved>();
  for (const r of sorted) {
    if (r.resolution === undefined || resolutionOf.has(r.resolution.of)) continue;
    resolutionOf.set(r.resolution.of, { status: r.resolution.status, at: r.ts, id: r.id, ...(r.note ? { note: r.note } : {}) });
  }
  const groupResolution = new Map<string, Resolved>();
  for (const r of sorted) {
    const res = resolutionOf.get(r.id);
    if (res === undefined || r.result?.ok !== false) continue;
    const key = groupKey(r.tool ?? "(unknown)", r.connector, r.result.cause, categoryOf(r.result.cause, r.result.http_status, r.tool, r.result.error));
    const had = groupResolution.get(key);
    if (had === undefined || had.at < res.at) groupResolution.set(key, res);
  }
  const fails = new Map<string, IssueGroup & { sessionIds: Set<string> }>();
  const timings = new Map<string, { tool: string; connector?: string; ms: number[]; slow: number; max: number; example: string; phases: Phases[]; slowPhases: Phases[] }>();
  const feedback: FeedbackItem[] = [];
  const by_category: Record<IssueCategory, number> = { sonbal: 0, usage: 0, provider: 0, setup: 0 };
  let calls = 0, failed = 0, late = 0, repeated = 0;
  for (const r of sorted) {
    if (r.resolution !== undefined) continue;
    const tool = r.tool ?? "(unknown)";
    if (r.feedback !== undefined) {
      const resolved = resolutionOf.get(r.id);
      feedback.push({
        ts: r.ts, id: r.id, kind: r.feedback.kind, text: r.note ?? "", client: r.session.client,
        ...(r.feedback.about_tool !== undefined ? { about_tool: r.feedback.about_tool } : {}),
        ...(r.feedback.about_id !== undefined ? { about_id: r.feedback.about_id } : {}),
        ...(resolved ? { resolved } : {}),
      });
      continue;
    }
    calls++;
    if (r.late) late++;
    if (r.same_as !== undefined) repeated++;
    const res = r.result;
    // A batch whose every item failed: its items are recorded on their own, so the batch is not counted again.
    const batchSummary = tool === "batch" && res?.ok === false && /^Every call failed/.test(res.error ?? "");
    if (res?.ok === false && !batchSummary && !(res.cause !== undefined && NORMAL.has(res.cause))) {
      failed++;
      const category = categoryOf(res.cause, res.http_status, tool, res.error);
      by_category[category]++;
      const key = groupKey(tool, r.connector, res.cause, category);
      const g = fails.get(key);
      const resolved = groupResolution.get(key);
      if (g) {
        g.count++;
        g.sessionIds.add(r.session.id);
        if (!g.clients.includes(r.session.client)) g.clients.push(r.session.client);
        if (resolved && r.ts > resolved.at) g.after_resolution = (g.after_resolution ?? 0) + 1;
      } else {
        fails.set(key, {
          tool, ...(r.connector !== undefined ? { connector: r.connector } : {}), ...(res.cause !== undefined ? { cause: res.cause } : {}),
          category, count: 1, sessions: 0, sessionIds: new Set([r.session.id]), last: r.ts,
          ...(res.error !== undefined ? { example_error: cut(res.error) } : {}), example_id: r.id, clients: [r.session.client],
          ...(resolved ? { resolved, after_resolution: r.ts > resolved.at ? 1 : 0 } : {}),
        });
      }
    }
    // An API call's elapsed_ms is the provider's answer alone: the wait for its turn under a rate limit comes before it.
    const ph = res?.phases, wait = ph?.wait_limit ?? 0;
    const ms = typeof res?.elapsed_ms === "number" && wait > 0 && ph?.provider !== undefined && res.elapsed_ms <= ph.provider + 5 ? res.elapsed_ms + wait : res?.elapsed_ms;
    if (typeof ms === "number") {
      const key = `${tool}\u0000${r.connector ?? ""}`;
      const t = timings.get(key) ?? { tool, ...(r.connector !== undefined ? { connector: r.connector } : {}), ms: [], slow: 0, max: -1, example: r.id, phases: [], slowPhases: [] };
      t.ms.push(ms);
      if (res?.phases) t.phases.push(res.phases);
      if (ms >= SLOW_MS) { t.slow++; if (res?.phases) t.slowPhases.push(res.phases); }
      if (ms > t.max) { t.max = ms; t.example = r.id; }
      timings.set(key, t);
    }
  }
  const all = [...fails.values()].map(({ sessionIds, ...g }) => ({
    ...g, sessions: sessionIds.size, ...(g.count > REPEAT_AT ? { repeating: true as const } : {}),
  }));
  const open = all.filter((g) => !g.resolved || (g.after_resolution ?? 0) > 0)
    .sort((a, b) => ORDER[a.category] - ORDER[b.category] || b.count - a.count || (a.last < b.last ? 1 : -1));
  const done = all.filter((g) => g.resolved && (g.after_resolution ?? 0) === 0);
  const slowList: SlowGroup[] = [...timings.values()].filter((t) => t.slow > 0).map((t) => {
    const ms = [...t.ms].sort((a, b) => a - b);
    return {
      tool: t.tool, ...(t.connector !== undefined ? { connector: t.connector } : {}), count: t.slow, calls: ms.length,
      p50_ms: pct(ms, 50), p95_ms: pct(ms, 95), max_ms: t.max, example_id: t.example, ...phaseSummary(t.phases, t.slowPhases),
    };
  }).sort((a, b) => b.count - a.count || b.max_ms - a.max_ms);
  const dropped = Math.max(0, open.length - MAX_GROUPS) + Math.max(0, slowList.length - MAX_GROUPS);
  return {
    since, until, calls, failed, by_category,
    failures: open.slice(0, MAX_GROUPS),
    resolved: done.slice(0, MAX_GROUPS),
    slow: slowList.slice(0, MAX_GROUPS),
    late, repeated,
    feedback: feedback.filter((f) => !f.resolved).slice(0, MAX_FEEDBACK),
    resolved_feedback: feedback.filter((f) => f.resolved).slice(0, MAX_FEEDBACK),
    ...(dropped > 0 ? { truncated: `${dropped} smaller groups left out; narrow with since.` } : {}),
  };
}

const LABEL: Record<IssueCategory, string> = {
  sonbal: "Sonbal (its code)", usage: "agent's use of a tool", setup: "setup (keys, browser, hub)", provider: "provider",
};

/** Plain-text form of the report for the CLI. */
export function issueText(r: IssueReport): string {
  const c = r.by_category;
  const lines = [
    `Issues ${r.since} .. ${r.until}${r.source ? ` (from ${r.source})` : ""}: ${r.calls} calls, ${r.failed} failed `
      + `(Sonbal ${c.sonbal}, usage ${c.usage}, setup ${c.setup}, provider ${c.provider}), ${r.late} finished late, ${r.repeated} repeated.`,
  ];
  if (r.note) lines.push(r.note);
  let cat: IssueCategory | undefined;
  if (r.failures.length) lines.push("", "Open failures (count, tool, connector, cause), by who has to act:");
  for (const g of r.failures) {
    if (g.category !== cat) { cat = g.category; lines.push(`  -- ${LABEL[cat]}`); }
    const flags = [g.repeating ? `repeating, ${g.sessions} sessions` : "", g.resolved ? `${g.after_resolution} after ${g.resolved.status} ${g.resolved.at}` : ""].filter(Boolean).join("; ");
    lines.push(`  ${g.count}  ${g.tool}${g.connector ? ` ${g.connector}` : ""}${g.cause ? ` [${g.cause}]` : ""}  last ${g.last}  e.g. ${g.example_id}${flags ? `  (${flags})` : ""}`);
    if (g.example_error) lines.push(`      ${g.example_error}`);
  }
  if (r.slow.length) {
    lines.push("", `Slow calls (${SLOW_MS / 1000} s or more; calls, p50, p95, max):`);
    for (const g of r.slow) {
      lines.push(`  ${g.count} of ${g.calls}  ${g.tool}${g.connector ? ` ${g.connector}` : ""}  p50 ${(g.p50_ms / 1000).toFixed(1)} s  p95 ${(g.p95_ms / 1000).toFixed(1)} s  max ${(g.max_ms / 1000).toFixed(1)} s  e.g. ${g.example_id}`);
      if (g.main_phase !== undefined) {
        const parts = (Object.entries(g.phases_p95_ms ?? {}) as Array<[Phase, number]>).map(([p, ms]) => `${p} ${(ms / 1000).toFixed(1)} s`).join(", ");
        lines.push(`      mostly ${g.main_phase} (${g.slow_with_phases} slow calls with phases); p95 by phase: ${parts}`);
      }
    }
  }
  if (r.feedback.length) {
    lines.push("", "Open feedback:");
    for (const f of r.feedback) lines.push(`  ${f.ts} [${f.kind}]${f.about_tool ? ` ${f.about_tool}` : ""} ${f.text}  (${f.id})`);
  }
  const folded = r.resolved.length + r.resolved_feedback.length;
  if (folded) lines.push("", `Resolved and not seen since: ${r.resolved.length} failure groups, ${r.resolved_feedback.length} feedback (--json lists them).`);
  if (r.truncated) lines.push("", r.truncated);
  if (!r.failures.length && !r.slow.length && !r.feedback.length) lines.push("No open failures, slow calls or feedback in this period.");
  else lines.push("", "Mark one handled: sonbal issues resolve <id> --status fixed|wontfix|duplicate [--note \"...\"]");
  return lines.join("\n");
}
