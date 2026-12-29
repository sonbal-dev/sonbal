// bybit_positions and bybit_open_orders: Bybit wants the settle coin of linear contracts named, one a call. With USDT filled
// in for everybody, positions in USDC contracts were missing and nothing said so.
import type { ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj } from "../src/connectors/helpers.js";
import { PART_OF, type Envelope } from "../src/core/types.js";

const LINEAR_COINS = ["USDT", "USDC"];
type Run = (args: Record<string, unknown>) => Promise<Envelope>;

async function everyCoin(run: Run, { settleCoin, ...args }: Record<string, unknown>): Promise<Envelope> {
  if (String(args.category ?? "linear") !== "linear") return run(args);   // the others give every coin without being asked
  if (settleCoin !== undefined || args.symbol !== undefined || args.cursor !== undefined) return run({ ...args, ...(args.symbol === undefined ? { settleCoin: settleCoin ?? "USDT" } : {}) });
  const [usdt, usdc] = await Promise.all(LINEAR_COINS.map((c) => run({ ...args, settleCoin: c }))) as [Envelope, Envelope];
  const failed = [usdt, usdc].find((e) => !e.ok);
  if (failed !== undefined) return failed;
  const list = (e: Envelope): unknown[] => { const l = obj(obj(e.data).result).list; return Array.isArray(l) ? l : []; };
  const cut = [usdt, usdc].flatMap((e, i) => (Object.getOwnPropertySymbols(e).includes(PART_OF) ? [LINEAR_COINS[i]!] : []));
  const { note: _n, ...env } = usdt, { nextPageCursor: _c, ...result } = obj(obj(usdt.data).result);
  return {
    ...env, data: { ...obj(usdt.data), result: { ...result, list: [...list(usdt), ...list(usdc)] } },
    note: `contracts paid in USDT (${list(usdt).length}) and in USDC (${list(usdc).length})${cut.length > 0 ? `; NOT all of ${cut.join(" and ")}: call again with settleCoin ${cut[0]!}, then with its result.nextPageCursor as cursor` : ""}`,
  } as Envelope;
}

export const bybit: ConnectorModule = { around: { positions: everyCoin, open_orders: everyCoin } };
