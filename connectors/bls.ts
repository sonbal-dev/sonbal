// bls_series over more than 20 years: BLS answers the first 20 of them and leaves out the newest, so "since 2000"
// ended in 2019. The years are asked for in pieces and put together.
import type { ConnectorModule } from "../src/connectors/api.js";

const YEARS = 20;
export const bls: ConnectorModule = {
  around: {
    series: async (run, args, ctx) => {
      const start = Number(args.start_year), end = args.end_year === undefined ? new Date(ctx.now()).getUTCFullYear() : Number(args.end_year);
      if (args.start_year === undefined || !Number.isInteger(start) || !Number.isInteger(end) || end - start < YEARS || start < 1900) return run(args);
      const pieces: Array<[number, number]> = [];
      for (let last = end; last >= start; last -= YEARS) pieces.push([Math.max(start, last - YEARS + 1), last]);
      const answers = await Promise.all(pieces.map(([a, b]) => run({ ...args, start_year: a, end_year: b })));
      const failed = answers.findIndex((r) => !r.ok);
      if (failed >= 0) return answers[failed]!;
      const notes = [...new Set(answers.map((r) => r.note).filter((n): n is string => typeof n === "string" && !/No Data Available|no rows/i.test(n)))];
      const { note: _of, ...first } = answers[0]!;
      return { ...first, data: answers.flatMap((r) => Array.isArray(r.data) ? r.data : []), note: [`BLS gives ${YEARS} years a request: ${pieces.length} requests are put together here`, ...notes].join("; ") };
    },
  },
};
