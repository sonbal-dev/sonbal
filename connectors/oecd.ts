// oecd_data: the OECD gives a series' observations in no order: the composite leading indicator of Korea ended with 1994-02 while its
// newest was 2026-11 (2027-01-01), and the last row is what tells a reader the newest value.
import type { ConnectorModule } from "../src/connectors/api.js";

const cells = (line: string): string[] => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map((m) => m[1]!);

/** The CSV with each series in order of time, the series in the order they first appear. The text itself where it is no such table. */
export function inOrderOfTime(csv: string): string {
  const eol = csv.includes("\r\n") ? "\r\n" : "\n", lines = csv.split(eol), end = lines.at(-1) === "" ? lines.pop() : undefined;
  const at = cells(lines[0] ?? "").findIndex((c) => c.replace(/^\uFEFF/, "") === "TIME_PERIOD");
  if (at < 0 || lines.length < 3 || lines.some((l) => (l.match(/"/g)?.length ?? 0) % 2 === 1)) return csv;   // a cell with a line break: not taken apart
  const series = new Map<string, Array<{ time: string; line: string }>>();
  for (const line of lines.slice(1)) {
    const c = cells(line), key = c.slice(0, at).join(","), rows = series.get(key) ?? [];
    rows.push({ time: c[at] ?? "", line });
    series.set(key, rows);
  }
  const rows = [...series.values()].flatMap((l) => l.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)).map((r) => r.line));
  return [lines[0]!, ...rows, ...(end === undefined ? [] : [end])].join(eol);
}

export const oecd: ConnectorModule = {
  around: {
    data: async (run, args) => {
      const env = await run(args);
      return env.ok && typeof env.data === "string" ? { ...env, data: inOrderOfTime(env.data) } : env;
    },
  },
};
