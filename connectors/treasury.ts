// treasury_dataset: the provider lists every dataset from its first day. Asked for the national debt it gave 1993, a hundred rows of it.
import type { ConnectorModule } from "../src/connectors/api.js";

const NEWEST = "-record_date", DAY = 86_400_000;
/** The list of auctions stood still for more than two months, its last rows without a yield, while auctions were held every week. */
const AUCTIONS = /auctions?_(?:query|results?)|upcoming_auctions/, STILL_DAYS = 21, STILL_FILTERED = 45;
const auctionsStill = (args: Record<string, unknown>, data: unknown, now: number): string | undefined => {
  // An end in the past was asked for: old rows are what was wanted.
  if (!AUCTIONS.test(String(args.endpoint)) || /:(?:lte|lt|eq):\d{4}-\d{2}/.test(String(args.filter ?? "")) || !Array.isArray(data)) return undefined;
  const latest = 'The latest results: get({connector: "treasury", path: "/TA_WS/securities/auctioned", params: {format: "json", type: "Note", days: "60"}, fields: ["competitiveAuctionCloseDate", "securityTerm", "originalSecurityTerm", "highYield", "bidToCoverRatio", "offeringAmount"]}), type Bill, Note, Bond, FRN or TIPS';
  if (data.length === 0) return `this dataset stood still at October 2026 when last looked at, so an empty answer is no sign that no auction was held. ${latest}`;
  const newest = data.map((r) => String((r as { auction_date?: unknown } | null)?.auction_date ?? "")).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().at(-1);
  // One term is sold once a month, all together several times a week.
  if (newest === undefined || now - Date.parse(newest) < (args.filter === undefined ? STILL_DAYS : STILL_FILTERED) * DAY) return undefined;
  return `the newest auction here is of ${newest}, though the Treasury holds some every week: this dataset stands still, never give it as the latest. ${latest}`;
};

export const treasury: ConnectorModule = {
  around: {
    dataset: async (run, args, ctx) => {
      const columns = typeof args.columns === "string" ? args.columns.split(",").map((c) => c.trim()).filter(Boolean) : [];
      // The column of sort has to be among the columns asked for, or the provider answers 404.
      if ((typeof args.sort === "string" && args.sort.trim() !== "") || (columns.length > 0 && !columns.includes("record_date"))) { const r = await run(args), still = r.ok && String(args.sort ?? "").startsWith("-") ? auctionsStill(args, r.data, ctx.now()) : undefined; return still === undefined ? r : { ...r, note: [r.note, still].filter(Boolean).join("; ") }; }
      const env = await run({ ...args, sort: NEWEST });
      if (!env.ok) return /^(?:400|404)$/.test(String(env.http_status)) ? run(args) : env;   // a dataset without that column
      return { ...env, note: [env.note, auctionsStill(args, env.data, ctx.now()), "newest first (sort: record_date gives the oldest first)"].filter(Boolean).join("; ") };
    },
  },
};
