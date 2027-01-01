import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const NOW = Date.UTC(2027, 0, 1, 2), DAY = 86_400;

it("gateio_funding_rate gets past the 90 rates of a bare call by naming both ends of the period, 180 days at most", async () => {
  const now = NOW / 1000, all = Array.from({ length: 800 }, (_, i) => ({ t: Math.floor(now / 28_800) * 28_800 - i * 28_800, r: "0.0001" }));
  const core = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, clock: fakeClock(NOW),
    respond: (r) => {
      const q = r.url.searchParams, from = q.get("from"), to = q.get("to"), limit = Number(q.get("limit"));
      if (from !== null && Number(from) < now - 180 * DAY) return { status: 400, json: { label: "INVALID_PARAM_VALUE", message: "from time exceeds 180-day limit" } };
      if (from === null || to === null) return { status: 200, json: all.slice(0, Math.min(limit, 90)) };
      return { status: 200, json: all.filter((x) => x.t >= Number(from) && x.t <= Number(to)).slice(0, limit) };
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rate = async (args: Record<string, unknown>): Promise<any> => core.registry.get("gateio")!.module.tools!.funding_rate!.handler({ contract: "btc_usdt", ...args }, core.pipeline.context("gateio", undefined, GET));
  const few = await rate({});
  expect(few.data).toEqual(all.slice(0, 90));
  expect(core.requests.at(-1)!.url.searchParams.has("from")).toBe(false);
  expect((await rate({ limit: 300 })).data).toEqual(all.slice(0, 300));
  const most = await rate({ limit: 1000 });
  expect(most.data.length).toBe(540);
  expect(most.note).toMatch(/1000 rows were asked for; these 540 are all of the 180 days/);
  const days = await rate({ from: "2026-12-01", to: "2026-12-05" });
  expect([days.data.length, days.data.at(-1).t, days.data[0].t]).toEqual([15, Date.UTC(2026, 11, 1) / 1000, Date.UTC(2026, 11, 5, 16) / 1000]);
  expect(await rate({ from: "last week" })).toMatchObject({ ok: false, cause: "bad_request" });
  const week = await rate({ from: now - 7 * DAY });
  expect(week.data.length).toBe(21);
  expect(week.note).toBeUndefined();
  const old = await rate({ from: now - 400 * DAY });
  expect(old.ok).toBe(true);
  expect(old.note).toMatch(/keeps 180 days/);
});
