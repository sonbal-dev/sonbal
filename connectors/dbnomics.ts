// dbnomics_series: the provider's answer has 45,000 characters for one series, 1,088 names of units before the first value. What was
// asked for are the values.
import type { ConnectorModule } from "../src/connectors/api.js";
import { toldIfEnded } from "../src/connectors/ended.js";
import { isRecord } from "../src/core/util.js";

const CYCLE: Record<string, string> = { annual: "A", "bi-annual": "S", quarterly: "Q", monthly: "M", weekly: "W", daily: "D" };

export const dbnomics: ConnectorModule = {
  around: {
    series: async (run, args, ctx) => {
      const env = await run(args), all = env.ok && isRecord(env.data) && isRecord(env.data.series) ? env.data.series : undefined;
      const docs = all !== undefined && Array.isArray(all.docs) ? all.docs.filter(isRecord) : [], first = docs[0];
      if (first === undefined || !docs.every((d) => Array.isArray(d.period) && Array.isArray(d.value))) return env;
      const shaped = docs.map((d) => ({
        series_code: d.series_code, series_name: d.series_name, frequency: d["@frequency"], dimensions: d.dimensions,
        observations: (d.period as unknown[]).map((period, i) => { const value = (d.value as unknown[])[i]; return { period, value: value === "NA" ? null : value ?? null }; }),
      }));
      const about = { provider: first.provider_code, dataset: first.dataset_code, dataset_name: first.dataset_name, indexed_at: first.indexed_at };
      return toldIfEnded({ ...env, data: shaped.length === 1 ? { ...about, ...shaped[0]! } : { ...about, num_found: all!.num_found, series: shaped } }, {
        periods: shaped.flatMap((s) => s.observations.filter((o) => o.value !== null).map((o) => o.period)), cycle: CYCLE[String(first["@frequency"])], now: ctx.now(),
        next: `DBnomics copies other bodies' data and may have stopped copying: take the figure from ${String(first.provider_code)} itself (find has its tool).`,
      });
    },
  },
};
