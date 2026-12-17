import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { parseConnector } from "../../src/connectors/schema.js";
import { parseEnvFile, planEnvImport } from "../../src/core/env-import.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

const def = (rel: string, id: string) => parseConnector(readFileSync(join(REPO_CONNECTORS, rel), "utf8"), id).def!;
const FRED_DEF = def("fred.yaml", "fred");
const KIS_DEF = def("kis/connector.yaml", "kis");
const BINANCE_DEF = def("binance/connector.yaml", "binance");
const ids = (plan: ReturnType<typeof planEnvImport>) => plan.set.map((s) => `${s.connector}.${s.profile}.${s.field}`);
const P = BRAND.envPrefix;

describe("planEnvImport", () => {
  it("maps env names to vault entries", () => {
    const plan = planEnvImport([FRED_DEF, KIS_DEF], [
      ["FRED_API_KEY", "fakeFredKey123456"], ["KIS_APP_KEY", "PSfakeKisAppKey1234"],
      ["KIS_ACCOUNT_STOCK", "12345678-01"], ["KIS_ACCOUNT_STOCK_APP_KEY", "PSfakeOther123456"],
      [`${P}_SECRET_FRED_API_KEY`, "fakeFred2_123456"], ["UNRELATED", "x"],
    ]);
    expect(ids(plan)).toEqual(expect.arrayContaining(["fred.default.api_key", "kis.default.app_key", "kis.stock.account_no", "kis.stock.app_key"]));
    expect(plan.skipped).toEqual(["FRED_API_KEY", "UNRELATED"]);   // FRED_API_KEY: replaced by the explicit name
  });

  it("never reads KIS_ACCOUNT_<P>_APP_KEY or _APP_SECRET as the account number", () => {
    const plan = planEnvImport([KIS_DEF], [
      ["KIS_ACCOUNT_STOCK_APP_SECRET", "fakeSecretValue123456"], ["KIS_ACCOUNT_STOCK_APP_KEY", "PSfakeOther123456"], ["KIS_ACCOUNT_STOCK", "12345678-01"],
    ]);
    const byId = Object.fromEntries(plan.set.map((s) => [`${s.profile}.${s.field}`, s]));
    expect(Object.keys(byId).sort()).toEqual(["stock.account_no", "stock.app_key", "stock.app_secret"]);
    expect(byId["stock.app_secret"]).toMatchObject({ value: "fakeSecretValue123456", secret: true });
    expect(byId["stock.account_no"]).toMatchObject({ value: "12345678-01", secret: false });
  });

  it("skips undeclared KIS_ACCOUNT_<P>_<X> names instead of storing them as an account number", () => {
    const plan = planEnvImport([KIS_DEF], [["KIS_ACCOUNT_STOCK_APPKEY", "PSfakeAppKeyValue1234"], ["KIS_ACCOUNT_STOCK_ACCESS_TOKEN", "fakeTokenValue123456"], ["KIS_ACCOUNT_STOCK", "12345678-01"]]);
    expect(ids(plan)).toEqual(["kis.stock.account_no"]);
    expect(plan.skipped).toEqual(["KIS_ACCOUNT_STOCK_APPKEY", "KIS_ACCOUNT_STOCK_ACCESS_TOKEN"]);
  });

  it("skips a name that two connectors claim equally", () => {
    const a = { ...FRED_DEF, id: "aa", credentials: { k: { label: "k", env: ["SHARED_KEY"] } } } as typeof FRED_DEF;
    const b = { ...FRED_DEF, id: "bb", credentials: { k: { label: "k", env: ["SHARED_KEY"] } } } as typeof FRED_DEF;
    const plan = planEnvImport([a, b], [["SHARED_KEY", "fakeSharedValue1234"]]);
    expect(plan.set).toEqual([]);
    expect(plan.skipped).toEqual(["SHARED_KEY"]);
  });

  it("lowercases the profile and gives plain names the default profile", () => {
    const plan = planEnvImport([KIS_DEF], [["KIS_ACCOUNT_Paper_APP_KEY", "PSfakeKey1234567"], ["KIS_APP_SECRET", "fakeSecretValue123456"]]);
    expect(ids(plan).sort()).toEqual(["kis.default.app_secret", "kis.paper.app_key"]);
  });

  it("picks the longest connector id for the explicit prefix, matches fields ignoring case, and skips unknown fields", () => {
    const long = { ...FRED_DEF, id: "fred_extra", credentials: { api_key: { label: "k" } } } as typeof FRED_DEF;
    const plan = planEnvImport([FRED_DEF, long, BINANCE_DEF], [
      [`${P}_SECRET_FRED_EXTRA_API_KEY`, "fakeExtraKey123456"], [`${P.toLowerCase()}_secret_binance_api_secret`, "fakeBinanceSecret123"],
      [`${P}_SECRET_FRED_NOPE`, "x1"], [`${P}_SECRET_UNKNOWN_FIELD`, "x2"],
    ]);
    expect(ids(plan).sort()).toEqual(["binance.default.api_secret", "fred_extra.default.api_key"]);
    expect(plan.skipped).toEqual([`${P}_SECRET_FRED_NOPE`, `${P}_SECRET_UNKNOWN_FIELD`]);
  });

  it("lets the explicit prefix win and skips empty values; skipped holds names only", () => {
    const plan = planEnvImport([FRED_DEF], [[`${P}_SECRET_FRED_API_KEY`, "fakeExplicit123456"], ["FRED_API_KEY", "fakePlain1234567"]]);
    expect(plan.set).toHaveLength(1);
    expect(plan.set[0]!.value).toBe("fakeExplicit123456");
    const empty = planEnvImport([FRED_DEF], [["FRED_API_KEY", ""], ["OTHER_SECRET", "fakeLeak123456"]]);
    expect(empty.set).toEqual([]);
    expect(JSON.stringify(empty.skipped)).not.toContain("fakeLeak");
    expect(empty.skipped).toEqual(["FRED_API_KEY", "OTHER_SECRET"]);
  });
});

describe("parseEnvFile", () => {
  it("parses env files", () => {
    expect(parseEnvFile("# c\nA=1\nB=\"two words\"\n\nC='x#y'\n")).toEqual([["A", "1"], ["B", "two words"], ["C", "x#y"]]);
  });
  it("ends a quoted value at its first closing quote", () => {
    expect(parseEnvFile("A='x' # it's\nB=\"y\" # \"z\"\n")).toEqual([["A", "x"], ["B", "y"]]);
  });
  it("handles export, CRLF, a BOM, trailing comments and spaces around =", () => {
    expect(parseEnvFile("\uFEFFexport A = 1\r\nB=two # note\r\nnot a line\r\n")).toEqual([["A", "1"], ["B", "two"]]);
  });
});

describe("env names with a decode step and a preference order", () => {
  const DATAGOKR_DEF = def("datagokr.yaml", "datagokr");
  it("an Encoding key (NAME|uri) is URL-decoded and wins over a Decoding key, in either file order", () => {
    for (const entries of [
      [["DATAGOKR_SERVICE_KEY_ENCODED", "fakeEnc%2BKey%2FPart%3D%3D"], ["DATAGOKR_SERVICE_KEY_DECODED", "fakeOtherDecodedKey1"]],
      [["DATAGOKR_SERVICE_KEY_DECODED", "fakeOtherDecodedKey1"], ["DATAGOKR_SERVICE_KEY_ENCODED", "fakeEnc%2BKey%2FPart%3D%3D"]],
    ] as Array<Array<[string, string]>>) {
      const plan = planEnvImport([DATAGOKR_DEF], entries);
      expect(plan.set).toEqual([{ connector: "datagokr", profile: "default", field: "service_key", secret: true, value: "fakeEnc+Key/Part==" }]);
      expect(plan.skipped).toEqual(["DATAGOKR_SERVICE_KEY_DECODED"]);
    }
  });
  it("a Decoding key alone is stored as it is; a value that is not valid URL encoding is skipped", () => {
    expect(planEnvImport([DATAGOKR_DEF], [["DATAGOKR_SERVICE_KEY_DECODED", "fakeDec+Key/Part=="]]).set[0]!.value).toBe("fakeDec+Key/Part==");
    const bad = planEnvImport([DATAGOKR_DEF], [["DATAGOKR_SERVICE_KEY_ENCODED", "fakeBad%E0%A4%A"]]);
    expect(bad.set).toEqual([]); expect(bad.skipped).toEqual(["DATAGOKR_SERVICE_KEY_ENCODED"]);
  });
});
