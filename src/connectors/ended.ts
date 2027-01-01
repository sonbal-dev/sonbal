// A statistic that stopped answers like one that goes on: KOSIS gave 2024 Q4 for "the latest" of a household table on
// 2027-01-01, and FRED the TED spread of January 2022. An AI told such a figure as today's.
import type { Envelope } from "../core/types.js";

/** Days from the start of the newest period to today above which a series has stopped, not only come late. By days between two periods. */
const LATE: ReadonlyArray<readonly [step: number, days: number]> = [[4, 60], [16, 120], [35, 300], [100, 550], [200, 750], [400, 1300]];
const STEP: Record<string, number> = { D: 1, WK: 7, W: 7, SM: 15, M: 30, MM: 30, Q: 91, QY: 91, S: 182, H: 182, HY: 182, A: 365, Y: 365, YY: 365 };
const DAY = 864e5;

/** 2024, 202404 (a month, or the quarter or half of that number), 2024Q4, 2024S1, 202450 (week), 20241231, 2024-12-31: its first day. */
export function startOf(period: unknown, cycle?: string): number | undefined {
  const s = String(period ?? "").trim(), step = STEP[cycle ?? ""];
  let m = /^(\d{4})-?(\d\d)-?(\d\d)$/.exec(s); if (m) return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  m = /^(\d{4})[- ]?([QSH])(\d)$/i.exec(s); if (m) return Date.UTC(+m[1]!, (+m[3]! - 1) * (m[2]!.toUpperCase() === "Q" ? 3 : 6), 1);
  m = /^(\d{4})-?(\d\d)(?:S\d)?$/.exec(s);
  if (m) return step === 7 ? Date.UTC(+m[1]!, 0, 1 + (+m[2]! - 1) * 7) : Date.UTC(+m[1]!, (+m[2]! - 1) * (step === 91 ? 3 : step === 182 ? 6 : 1), 1);
  return /^\d{4}$/.test(s) ? Date.UTC(+s, 0, 1) : undefined;
}

/** The answer with a hint when its newest period is long past. Nothing when an older end was asked for: then an old period is what was wanted. */
export function toldIfEnded(env: Envelope, o: { periods: readonly unknown[]; cycle?: unknown; end?: unknown; now: number; next: string }): Envelope {
  if (!env.ok) return env;
  const cycle = o.cycle === undefined ? undefined : String(o.cycle), at = o.periods.map((p) => [startOf(p, cycle), String(p)] as const).filter((x): x is readonly [number, string] => x[0] !== undefined).sort((a, b) => b[0] - a[0]);
  const newest = at[0]; if (newest === undefined) return env;
  const before = at.find(([t]) => t < newest[0])?.[0], step = STEP[cycle ?? ""] ?? (before === undefined ? 400 : (newest[0] - before) / DAY);
  const late = LATE.find(([s]) => step <= s)?.[1]; if (late === undefined) return env;
  const end = startOf(o.end, cycle); if (end !== undefined && o.now - end > late * DAY) return env;
  const days = (o.now - newest[0]) / DAY; if (days <= late) return env;
  const said = `The newest period here is ${newest[1]}, ${days >= 700 ? `about ${Math.round(days / 365)} years` : `about ${Math.round(days / 30)} months`} ago: this series has most likely ended or been replaced. Never give it as the present figure. ${o.next}`;
  return { ...env, hints: [said, ...(Array.isArray(env.hints) ? env.hints : [])] };
}
