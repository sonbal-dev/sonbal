// Request path and parameter helpers for connectors.
import { SonbalError } from "../core/types.js";
import type { QueryPairs } from "../core/types.js";

/** Flattens caller parameters into query pairs; null and undefined are skipped, arrays repeat the key. */
export function toParams(params: Record<string, unknown> | undefined): QueryPairs {
  const out: QueryPairs = [];
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v]) {
      out.push([k, typeof item === "object" && item !== null ? JSON.stringify(item) : String(item)]);
    }
  }
  return out;
}

const BAD_PATH = "path must be a path on the connector's host: only the part after the host, e.g. /v1/ticker (no scheme, host, '\\', '#', user@host or dot segments). An address on another host is read with read_url; one on a second host of this connector needs the account or the path that leads to it (describe shows them)";

function isDotSegment(seg: string): boolean {
  let s = seg;
  try { s = decodeURIComponent(seg); } catch { /* keep raw */ }
  s = s.split(";", 1)[0]!;   // "..;x": some servers drop ";" parameters before resolving dot segments
  return s === ".." || s === ".";
}

/** Normalises a caller path, moves an inline query string into pairs, and refuses anything that could leave the host. */
export function splitPath(path: string, params?: Record<string, unknown>): { path: string; params: QueryPairs } {
  let p = (path ?? "").trim();
  if (!p) throw new SonbalError("bad_request", "path is required");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p) || p.includes("://") || p.startsWith("//") || p.includes("\\") || p.includes("#") || (!p.startsWith("/") && p.split("?", 1)[0]!.includes("@"))) {
    throw new SonbalError("bad_request", BAD_PATH);
  }
  if (!p.startsWith("/")) p = "/" + p;
  let query: QueryPairs = [];
  const q = p.indexOf("?");
  if (q >= 0) {
    query = [...new URLSearchParams(p.slice(q + 1)).entries()];
    p = p.slice(0, q);
  }
  // OECD writes its tables DSD_STES@DF_CLI. After the first "/" an @ names no user of a host; it is sent as %40.
  p = p.replaceAll("@", "%40");
  if (p.split("/").some(isDotSegment)) throw new SonbalError("bad_request", BAD_PATH);
  return { path: p, params: [...query, ...toParams(params)] };
}
