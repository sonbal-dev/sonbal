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
