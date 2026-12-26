import { describe, expect, it } from "vitest";
import { tickerOf } from "../../src/connectors/broker/tickers.js";
import type { Envelope } from "../../src/core/types.js";

const HAS = ["KRW-BTC", "KRW-ETH"];
const ask = async (markets: string) => {
  const asked: string[] = [];
  const run = async (a: Record<string, unknown>): Promise<Envelope> => {
    const l = String(a.markets).split(","); asked.push(String(a.markets));
    return (l.every((m) => HAS.includes(m)) ? { ok: true, data: l.map((market) => ({ market })) } : { ok: false, http_status: 404, error: "Code not found" }) as unknown as Envelope;
  };
  return { r: await tickerOf("upbit")(run, { markets }) as unknown as Record<string, any>, asked };
};

describe("the prices of several markets", () => {
  it("come for those there are, and the others are named", async () => {
    const { r, asked } = await ask("KRW-BTC,krw-lwp, KRW-ETH,KRW-APENFT");
    expect(r.data).toEqual([{ market: "KRW-BTC" }, { market: "KRW-ETH" }]);
    expect(r.note).toMatch(/no price: KRW-LWP, KRW-APENFT are no markets/);
    expect(asked).toHaveLength(5);
  });
  it("one call when all are known; one unknown market says where the list is", async () => {
    expect((await ask("KRW-BTC,KRW-ETH")).asked).toHaveLength(1);
    const { r, asked } = await ask("KRW-LWP");
    expect(asked).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, next_steps: [expect.stringContaining("/v1/market/all")] });
  });
});
