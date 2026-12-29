// kakao_places: the API gives names and addresses. What people choose by (score, reviews, menu, hours) stands on each
// place's page, so the answer writes out the one call that reads several of them.
import type { ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj } from "../src/connectors/helpers.js";

const CHOSEN = /^(?:음식점|카페|병원|약국|숙박|문화시설|관광명소)$/, SHOWN = 5;

const DAY_MS = 86_400_000;
/** Kakao takes UTC with a Z only. A day is Korea's (its end when it is the last one), a time without a zone too. */
function utc(v: unknown, last: boolean): unknown {
  const s = String(v ?? "").trim(), day = /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (!day && (/Z$/.test(s) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s))) return v;
  const at = Date.parse(day ? `${s}T00:00:00+09:00` : /[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}+09:00`);
  return Number.isNaN(at) ? v : new Date(at + (day && last ? DAY_MS : 0)).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export const kakao: ConnectorModule = {
  around: {
    calendar_events: (run, args) => run({ ...args, from: utc(args.from, false), to: utc(args.to, true) }),
    places: async (run, args) => {
      const r = await run(args), docs = Array.isArray(r.data) ? r.data : obj(r.data).documents, rows = Array.isArray(docs) ? docs.map(obj) : [];
      const urls = rows.filter((x) => CHOSEN.test(String(x.category_group_name))).map((x) => String(x.place_url ?? "").replace(/^http:/, "https:")).filter((u) => /^https:\/\/place\.map\.kakao\.com\/\d+$/.test(u));
      if (!r.ok || urls.length === 0) return r;
      const calls = urls.slice(0, SHOWN).map((url) => ({ tool: "read_url", args: { url, max_chars: 900, images: "none", links: "none" } }));
      return { ...r, hints: [`No score or price is in this list, and its order is not one of quality. Score (별점), number of reviews and hours, some 4 seconds a place: batch(${JSON.stringify({ calls })}); a larger max_chars has the menu with prices too.`] };
    },
  },
};
