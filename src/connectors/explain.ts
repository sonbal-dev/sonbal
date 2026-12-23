// Every input of a tool is explained: an AI fills in what it is told, and an input without a word is guessed at.
// What means the same everywhere is said here once; an id explained in one tool of a connector is explained in all.
import type { InputField } from "./schema.js";

const ROWS = "How many rows to answer at most.";
const COMMON: Readonly<Record<string, string>> = {
  page: "Page number, starting at 1. Ask for the next one while the answer says there are more rows.",
  limit: ROWS, rows: ROWS, size: ROWS, per_page: ROWS, page_size: ROWS, count: ROWS,
  side: "buy or sell.",
  order_type: "limit: only at the given price or better. market: at once, at whatever the price is.",
  interval: "Length of one candle.",
  uuid: "The order's uuid, from the order's answer or the order status tool.",
  identifier: "The order's own id you gave when placing it, instead of uuid.",
  latitude: "Decimal degrees north, e.g. 37.57 for Seoul.",
  longitude: "Decimal degrees east, e.g. 126.98 for Seoul.",
  south: "Southern edge of the map box: latitude, e.g. 37.49.",
  north: "Northern edge of the map box: latitude, e.g. 37.52.",
  west: "Western edge of the map box: longitude, e.g. 127.02.",
  east: "Eastern edge of the map box: longitude, e.g. 127.06.",
  year: "Four digits, e.g. 2026.",
};

/** The tools with every undescribed input explained: by the common words, else as another tool of the connector does. */
export function explained<T extends { input?: Record<string, InputField> }>(tools: Record<string, T>): Record<string, T> {
  const said = new Map<string, string>();
  for (const t of Object.values(tools)) for (const [k, f] of Object.entries(t.input ?? {})) if (f.description && !said.has(k)) said.set(k, f.description);
  const words = (k: string): string | undefined => (Object.hasOwn(COMMON, k) ? COMMON[k] : said.get(k));
  return Object.fromEntries(Object.entries(tools).map(([name, t]) => {
    if (!Object.entries(t.input ?? {}).some(([k, f]) => !f.description && words(k) !== undefined)) return [name, t];
    const input = Object.fromEntries(Object.entries(t.input ?? {}).map(([k, f]) => {
      const description = f.description ?? words(k);
      return [k, description === undefined ? f : { ...f, description }];
    }));
    return [name, { ...t, input }];
  }));
}
