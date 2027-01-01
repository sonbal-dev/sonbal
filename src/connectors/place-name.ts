// A place by its Korean name, as the Korean Wikipedia has it. The geocoder of Open-Meteo knew no 제주도, 교토 or 괌 and gave, without
// a word, a hill in 충남 for 강남구, an islet off 전남 for 독도 and a town of North Korea for 판교 (2027-01-01).
import type { ConnectorContext } from "./api.js";
import { isRecord } from "../core/util.js";

export interface NamedPlace { title: string; latitude: number; longitude: number; english?: string }
const DAYS_30 = 30 * 86_400, HOST = "openmeteo";
/** What stands behind a name that means several things: 후쿠오카시, 발리섬, 판교신도시, 평창군. */
const ENDINGS = ["", "시", "섬", "신도시", "현", "군"];

/**
 * Undefined when the name is not Korean, means several things or is no place; "unanswered" when the source refused, which the caller has to
 * tell: what it finds without it may be another place. Wikimedia takes about ten calls a minute, so one call brings all that is needed.
 */
export async function koreanPlace(ctx: ConnectorContext, name: string): Promise<NamedPlace | "unanswered" | undefined> {
  const said = name.trim().replace(/\s+/g, " ");
  if (!/^[가-힣0-9 ]{1,30}$/.test(said)) return undefined;
  const titles = ENDINGS.map((e) => said + e);
  const env = await ctx.get(HOST, "/w/api.php", { params: { action: "query", format: "json", formatversion: "2", redirects: "1", prop: "pageprops|coordinates|langlinks", ppprop: "wikibase_item|disambiguation", colimit: "max", lllang: "en", lllimit: "max", titles: titles.join("|") }, cacheTtl: DAYS_30 }).catch(() => undefined);
  const q = env?.ok && isRecord(env.data) && isRecord(env.data.query) ? env.data.query : undefined; if (q === undefined) return "unanswered";
  const moved = [q.normalized, q.redirects].flatMap((l) => (Array.isArray(l) ? l.filter(isRecord) : [])), pages = Array.isArray(q.pages) ? q.pages.filter(isRecord) : [];
  const firstOf = (v: unknown): Record<string, unknown> | undefined => (Array.isArray(v) && isRecord(v[0]) ? v[0] : undefined);
  for (const t of titles) {
    let title = t; for (const m of moved) if (m.from === title) title = String(m.to);
    const page = pages.find((p) => p.title === title), props = page?.pageprops;
    if (page === undefined || !isRecord(props) || "disambiguation" in props || !/^Q\d+$/.test(String(props.wikibase_item))) continue;
    const here = firstOf(page.coordinates), english = firstOf(page.langlinks)?.title;
    let latitude = here?.lat, longitude = here?.lon;
    if (typeof latitude !== "number") {   // an article without coordinates of its own: its Wikidata entry may have them
      const at = await ctx.get(HOST, `/w/rest.php/wikibase/v1/entities/items/${String(props.wikibase_item)}/statements`, { params: { property: "P625" }, cacheTtl: DAYS_30 }).catch(() => undefined);
      if (!at?.ok) return "unanswered";
      const value = isRecord(at.data) ? firstOf(at.data.P625)?.value : undefined, point = isRecord(value) ? value.content : undefined;
      if (isRecord(point)) { latitude = point.latitude; longitude = point.longitude; }
    }
    if (typeof latitude !== "number" || typeof longitude !== "number") continue;   // 홍길동 has no place
    return { title, latitude, longitude, ...(typeof english === "string" ? { english } : {}) };
  }
  return undefined;
}

/** Kilometres between two points, near enough to tell one place from another. */
export function kmBetween(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = Math.PI / 180, x = (b.longitude - a.longitude) * rad * Math.cos(((a.latitude + b.latitude) / 2) * rad), y = (b.latitude - a.latitude) * rad;
  return Math.sqrt(x * x + y * y) * 6371;
}
/** South Korea and its islands, 독도 with them and 쓰시마 not. */
export const inKorea = (p: { latitude: number; longitude: number }): boolean => p.latitude >= 33 && p.latitude <= 38.65 && p.longitude >= 124.5 && p.longitude <= 131.95 && !(p.latitude < 34.95 && p.longitude > 129.1);
