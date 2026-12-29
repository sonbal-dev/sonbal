// SEIBro answers in XML with every value in an attribute: the rows are given as rows.
import type { ConnectorModule } from "../src/connectors/api.js";

const plain = (v: string): string => v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&(?:apos|#39);/g, "'").replace(/&amp;/g, "&").trim();

export const seibro: ConnectorModule = {
  around: {
    call: async (run, args) => {
      const r = await run(args);
      if (!r.ok || typeof r.data !== "string" || !/<vector\b/.test(r.data)) return r;
      const rows = [...r.data.matchAll(/<result>([\s\S]*?)<\/result>/g)].map((m) => Object.fromEntries([...m[1]!.matchAll(/<(\w+)\s+value="([^"]*)"\s*\/>/g)].map((v) => [v[1]!, plain(v[2]!)])));
      const said = Number(/<vector\b[^>]*\bresult="(\d+)"/.exec(r.data)?.[1] ?? rows.length);
      // A layout this does not know stays as it came rather than losing rows.
      return rows.length !== said ? r : { ...r, data: { count: rows.length, rows } };
    },
  },
};
