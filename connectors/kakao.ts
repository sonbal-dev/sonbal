// kakao_places: the API gives names and addresses. What people choose by (score, reviews, menu, hours) stands on each
// place's page, so the answer writes out the one call that reads several of them.
import type { ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj } from "../src/connectors/helpers.js";

const CHOSEN = /^(?:음식점|카페|병원|약국|숙박|문화시설|관광명소)$/, SHOWN = 5;

export const kakao: ConnectorModule = {
  around: {
    places: async (run, args) => {
      const r = await run(args), docs = Array.isArray(r.data) ? r.data : obj(r.data).documents, rows = Array.isArray(docs) ? docs.map(obj) : [];
      const urls = rows.filter((x) => CHOSEN.test(String(x.category_group_name))).map((x) => String(x.place_url ?? "").replace(/^http:/, "https:")).filter((u) => /^https:\/\/place\.map\.kakao\.com\/\d+$/.test(u));
      if (!r.ok || urls.length === 0) return r;
      const calls = urls.slice(0, SHOWN).map((url) => ({ tool: "read_url", args: { url, max_chars: 900, images: "none", links: "none" } }));
      return { ...r, hints: [`No score or price is in this list, and its order is not one of quality. Score (별점), number of reviews and hours, some 4 seconds a place: batch(${JSON.stringify({ calls })}); a larger max_chars has the menu with prices too.`] };
    },
  },
};
