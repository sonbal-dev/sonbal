// A pipe table in the same shape turndown-gfm writes: header row, separator, body rows.
function cell(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, " ").replace(/\|/g, "\\|").trim();
}

/** Rows and columns with nothing in them are spacing and are left out; a table of nothing is "". */
export function markdownTable(rows: string[][]): string {
  const full = rows.map((r) => Array.from(r, (v) => cell(v ?? ""))).filter((r) => r.some((v) => v !== ""));
  if (full.length === 0) return "";
  const used = new Set<number>();
  for (const r of full) r.forEach((v, i) => { if (v !== "") used.add(i); });
  const columns = [...used].sort((a, b) => a - b);
  const line = (r: string[]): string => `| ${columns.map((i) => r[i] ?? "").join(" | ")} |`;
  return [line(full[0]!), `| ${columns.map(() => "---").join(" | ")} |`, ...full.slice(1).map(line)].join("\n");
}
