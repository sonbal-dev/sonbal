// datagokr_apt_trades: a contract cancelled afterwards is no sale.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const row = (aptNm: string, dealAmount: string, cdealType = " ", cdealDay = " ") => ({ aptNm, dealAmount, cdealType, cdealDay });
async function trades(item: unknown) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" },
    respond: () => ({ status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: 3 } } } }) });
  return async (args: Record<string, unknown> = {}) => {
    const env = await core.registry.get("datagokr")!.module.tools!.apt_trades!.handler({ region: "11440", month: "202310", ...args }, core.pipeline.context("datagokr", undefined, GET));
    return { env, names: ((env.data as any)?.response?.body?.items?.item as Array<{ aptNm: string }> | undefined)?.map?.((r) => r.aptNm) };
  };
}

describe("datagokr_apt_trades", () => {
  it("leaves cancelled contracts out, says how many, and shows them when asked, also from the cache", async () => {
    const ask = await trades([row("A", "340,000", "O", "23.11.02"), row("B", "330,000"), row("C", "285,000")]);
    const sales = await ask();
    expect(sales.env.error).toBeUndefined();
    expect(sales.names).toEqual(["B", "C"]); expect(sales.env.note).toContain('home: "presale_right"');
    expect(sales.env.note).toMatch(/1 of the 3 contracts were cancelled afterwards and are left out/);
    const all = await ask({ cancelled: true });
    expect(all.names).toEqual(["A", "B", "C"]);
    expect(all.env.note ?? "").not.toContain("cancelled");
    expect((await ask()).names).toEqual(["B", "C"]);
  });
  it("a month of more than one page is read to its end with all or where, and a cancelled one does not end it early", async () => {
    const asked: string[] = [], rows = [row("A", "340,000", "O", "23.11.02"), row("B", "330,000"), row("C", "285,000")];
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" },
      respond: (r: any) => { const q = new URL(r.url).searchParams, n = Number(q.get("numOfRows")), p = Number(q.get("pageNo")); asked.push(String(p));
        return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item: rows.slice((p - 1) * n, p * n) }, totalCount: 3 } } } }; } });
    const env = await core.registry.get("datagokr")!.module.tools!.apt_trades!.handler({ region: "11440", month: "202310", rows: 2, page: 1 }, core.pipeline.context("datagokr", undefined, { ...GET, pages: { max: 50 } }));
    expect(asked).toEqual(["1", "2"]);
    expect((env.data as any).response.body.items.item.map((x: any) => x.aptNm)).toEqual(["B", "C"]);
    expect(env.pages).toMatchObject({ complete: true, items: 3, total: 3 });
  });
  it("says nothing when none was cancelled or there was no sale", async () => {
    const none = await (await trades([row("B", "330,000")]))();
    expect(none.names).toEqual(["B"]);
    expect(none.env.note ?? "").not.toContain("cancelled");
    expect((await (await trades(undefined))()).env.ok).toBe(true);
  });
});
