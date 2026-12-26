// rone_tables: the provider lists its 770 tables and cannot search them, so their names are searched here.
import type { ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj } from "../src/connectors/helpers.js";

const tight = (s: unknown): string => String(s ?? "").replace(/[\s·_()]/g, "").toLowerCase();

export const rone: ConnectorModule = {
  around: {
    tables: async (run, args) => {
      const { name, ...rest } = args, words = String(name ?? "").split(/\s+/).map(tight).filter((w) => w !== "");
      const r = await run(rest);
      if (words.length === 0 || !r.ok || !Array.isArray(r.data)) return r;
      const rows = r.data as unknown[], has = rows.map((x) => { const n = tight(obj(x).STATBL_NM); return words.filter((w) => n.includes(w)).length; });
      const best = Math.max(0, ...has);
      const { note: _n, ...env } = r;
      return best === 0
        ? { ...env, data: [], hints: [`No table's name has "${String(name)}". Use one shorter word of it (매매, 전세, 월세, 거래현황, 지가, 공실률), or leave name out for all ${rows.length}.`] }
        : { ...env, data: rows.filter((_, i) => has[i] === best), note: `${has.filter((n) => n === best).length} of ${rows.length} tables have ${best === words.length ? `"${String(name)}"` : `${best} of the ${words.length} words of "${String(name)}"`} in their names` };
    },
  },
};
