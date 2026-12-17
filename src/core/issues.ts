// The issues report: failures, slow and repeated calls, and agents' feedback, grouped from audit records.
import type { AuditRecord } from "./audit.js";

export const SLOW_MS = 20_000;
const EXAMPLE_CHARS = 300;
const MAX_GROUPS = 40;
const MAX_FEEDBACK = 50;

export interface IssueGroup {
  tool: string;
  connector?: string;
  cause?: string;
  count: number;
  last: string;
  example_error?: string;
  example_id: string;
  clients: string[];
}

export interface SlowGroup { tool: string; connector?: string; count: number; max_ms: number; example_id: string }

export interface FeedbackItem { ts: string; id: string; kind: string; text: string; about_tool?: string; about_id?: string; client: string }

export interface IssueReport {
  since: string;
  until: string;
  calls: number;
  failed: number;
  failures: IssueGroup[];
  slow: SlowGroup[];
  late: number;
  repeated: number;
  feedback: FeedbackItem[];
  truncated?: string;
}

function cut(text: string): string {
  const one = text.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim();
  return one.length > EXAMPLE_CHARS ? `${one.slice(0, EXAMPLE_CHARS)}…` : one;
}

/** Groups records (any order) into the report; newest examples win. */
export function issueReport(records: readonly AuditRecord[], since: string, until: string): IssueReport {
  const sorted = [...records].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  const fails = new Map<string, IssueGroup>();
  const slow = new Map<string, SlowGroup>();
  const feedback: FeedbackItem[] = [];
  let calls = 0, failed = 0, late = 0, repeated = 0;
  for (const r of sorted) {
    const tool = r.tool ?? "(unknown)";
    if (r.feedback !== undefined) {
      feedback.push({
        ts: r.ts, id: r.id, kind: r.feedback.kind, text: r.note ?? "", client: r.session.client,
        ...(r.feedback.about_tool !== undefined ? { about_tool: r.feedback.about_tool } : {}),
        ...(r.feedback.about_id !== undefined ? { about_id: r.feedback.about_id } : {}),
      });
      continue;
    }
    calls++;
    if (r.late) late++;
    if (r.same_as !== undefined) repeated++;
    const res = r.result;
    if (res?.ok === false) {
      failed++;
      const key = `${tool}\u0000${r.connector ?? ""}\u0000${res.cause ?? ""}`;
      const g = fails.get(key);
      if (g) {
        g.count++;
        if (!g.clients.includes(r.session.client)) g.clients.push(r.session.client);
      } else {
        fails.set(key, {
          tool, ...(r.connector !== undefined ? { connector: r.connector } : {}), ...(res.cause !== undefined ? { cause: res.cause } : {}),
          count: 1, last: r.ts, ...(res.error !== undefined ? { example_error: cut(res.error) } : {}), example_id: r.id, clients: [r.session.client],
        });
      }
    }
    const ms = res?.elapsed_ms;
    if (typeof ms === "number" && ms >= SLOW_MS) {
      const key = `${tool}\u0000${r.connector ?? ""}`;
      const g = slow.get(key);
      if (g) {
        g.count++;
        if (ms > g.max_ms) { g.max_ms = ms; g.example_id = r.id; }
      } else {
        slow.set(key, { tool, ...(r.connector !== undefined ? { connector: r.connector } : {}), count: 1, max_ms: ms, example_id: r.id });
      }
    }
  }
  const failures = [...fails.values()].sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1));
  const slowList = [...slow.values()].sort((a, b) => b.count - a.count || b.max_ms - a.max_ms);
  const dropped = Math.max(0, failures.length - MAX_GROUPS) + Math.max(0, slowList.length - MAX_GROUPS);
  return {
    since, until, calls, failed,
    failures: failures.slice(0, MAX_GROUPS),
    slow: slowList.slice(0, MAX_GROUPS),
    late, repeated,
    feedback: feedback.slice(0, MAX_FEEDBACK),
    ...(dropped > 0 ? { truncated: `${dropped} smaller groups left out; narrow with since.` } : {}),
  };
}

/** Plain-text form of the report for the CLI. */
export function issueText(r: IssueReport): string {
  const lines = [`Issues ${r.since} .. ${r.until}: ${r.calls} calls, ${r.failed} failed, ${r.late} finished late, ${r.repeated} repeated.`];
  if (r.failures.length) {
    lines.push("", "Failures (count, tool, connector, cause):");
    for (const g of r.failures) {
      lines.push(`  ${g.count}  ${g.tool}${g.connector ? ` ${g.connector}` : ""}${g.cause ? ` [${g.cause}]` : ""}  last ${g.last}  e.g. ${g.example_id}`);
      if (g.example_error) lines.push(`      ${g.example_error}`);
    }
  }
  if (r.slow.length) {
    lines.push("", `Slow calls (${SLOW_MS / 1000} s or more):`);
    for (const g of r.slow) lines.push(`  ${g.count}  ${g.tool}${g.connector ? ` ${g.connector}` : ""}  max ${(g.max_ms / 1000).toFixed(1)} s  e.g. ${g.example_id}`);
  }
  if (r.feedback.length) {
    lines.push("", "Feedback:");
    for (const f of r.feedback) lines.push(`  ${f.ts} [${f.kind}]${f.about_tool ? ` ${f.about_tool}` : ""} ${f.text}${f.about_id ? ` (${f.about_id})` : ""}`);
  }
  if (r.truncated) lines.push("", r.truncated);
  if (!r.failures.length && !r.slow.length && !r.feedback.length) lines.push("No failures, slow calls or feedback in this period.");
  return lines.join("\n");
}
