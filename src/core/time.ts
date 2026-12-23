// Time stamps: every instant is shown as UTC plus local time with an explicit offset.

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function parts(ms: number, timeZone: string, extra: Intl.DateTimeFormatOptions = {}): Record<string, string> {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", ...extra,
  });
  const out: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(ms))) out[p.type] = p.value;
  return out;
}

export function localDate(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

export function stamp(ms: number, timeZone: string): { utc: string; local: string } {
  const utc = new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const p = parts(ms, timeZone, { timeZoneName: "longOffset" });
  const raw = p.timeZoneName ?? "GMT";
  const offset = raw === "GMT" ? "+00:00" : raw.replace("GMT", "").replace("−", "-");
  return { utc, local: `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offset}` };
}

/** The epoch ms of an ISO date/time or of a span back from now (30m, 2h, 7d); undefined when `v` is neither. */
export function timeOrSpan(v: string, now: number): number | undefined {
  const span = /^(\d+)\s?([mhd])$/.exec(v.trim());
  const t = span ? now - Number(span[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[span[2] as "m" | "h" | "d"] : new Date(v).getTime();
  return Number.isFinite(t) && Math.abs(t) <= 8.64e15 ? t : undefined;
}
