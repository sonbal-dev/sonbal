// A pipe table in the same shape turndown-gfm writes: header row, separator, body rows.
function cell(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, " ").replace(/\|/g, "\\|").trim();
}

export function markdownTable(rows: string[][]): string {
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i] ?? "")).join(" | ")} |`;
  return [line(rows[0]!), `| ${Array(width).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}
