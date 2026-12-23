import { describe, expect, it } from "vitest";
import { homeSource } from "../../src/mcp/home-source.js";

const core = (...usable: string[]) => ({ registry: { usable: (id: string) => usable.includes(id) } }) as never;

describe("an international series about Korea names Korea's own source", () => {
  it("without keys: says both need one and what to offer", () => {
    const s = homeSource(core(), "worldbank_indicator", { indicator: "SP.DYN.TFRT.IN", country: "KOR" }) ?? "";
    expect(s).toContain('secret_request("kosis")');
    expect(s).toContain("tell the user");
  });
  it("with keys: names the tool to call", () => {
    const s = homeSource(core("kosis", "ecos"), "worldbank_indicator", { country: "US;KR" }) ?? "";
    expect(s).toContain("call kosis_search");
    expect(s).not.toContain("secret_request");
  });
  it("a series id that names Korea counts; another country, all countries and other tools do not", () => {
    expect(homeSource(core(), "dbnomics_series", { series_id: "BIS/WS_CBPOL/M.KR" })).toBeDefined();
    expect(homeSource(core(), "worldbank_indicator", { country: "US" })).toBeUndefined();
    expect(homeSource(core(), "worldbank_indicator", {})).toBeUndefined();
    expect(homeSource(core(), "upbit_ticker", { markets: "KRW-BTC" })).toBeUndefined();
    expect(homeSource(core(), "dbnomics_series", { series_id: "X/KRW.USD" })).toBeUndefined();
  });
});
