import { describe, expect, it } from "vitest";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { Redactor } from "../../src/core/redact.js";
import { DETAIL_BODY_MAX, DETAIL_VALUE_MAX, DETAILS_MAX, defaultDescription, describeTrade } from "../../src/core/trade-describe.js";
import type { CallerRequest, PreparedRequest } from "../../src/core/types.js";
import { REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const req: CallerRequest = { connector: "demo", method: "POST", path: "/v1/orders" };
const prepared: PreparedRequest = {
  method: "POST", origin: "https://api.example.test", path: "/v1/orders", query: [], headers: {},
  shown: { symbol: "BTCUSDT", side: "BUY", qty: "2" }, meta: {},
};
const ctx = {} as ConnectorContext;
const identity = (s: string): string => s;

describe("defaultDescription", () => {
  it("is kind other with METHOD /path and the shown params as k=v", () => {
    expect(defaultDescription(req, prepared)).toEqual({ kind: "other", summary: "POST /v1/orders symbol=BTCUSDT, side=BUY, qty=2" });
  });
  it("is just METHOD /path when nothing is shown", () => {
    expect(defaultDescription(req, { ...prepared, shown: {} }).summary).toBe("POST /v1/orders");
  });
});

describe("describeTrade", () => {
  it("uses the default description when the module has no describeTrade", async () => {
    expect(await describeTrade({}, req, prepared, ctx, identity)).toEqual(defaultDescription(req, prepared));
  });

  it("uses the module's description and passes its arguments", async () => {
    let seen: unknown[] = [];
    const mod: ConnectorModule = {
      async describeTrade(...a) {
        seen = a;
        return { kind: "order", summary: "Buy 2 BTCUSDT", amount: { currency: "USDT", value: 120000.5, estimated: true } };
      },
    };
    const d = await describeTrade(mod, req, prepared, ctx, identity);
    expect(d).toEqual({ kind: "order", summary: "Buy 2 BTCUSDT", amount: { currency: "USDT", value: 120000.5, estimated: true } });
    expect(seen).toEqual([req, prepared, ctx]);
  });

  it("falls back to the default description when the module throws, and says so", async () => {
    const mod: ConnectorModule = { describeTrade: async () => { throw new Error("boom"); } };
    const d = await describeTrade(mod, req, prepared, ctx, identity);
    expect(d.kind).toBe("other");
    expect(d.summary).toBe(`${defaultDescription(req, prepared).summary} (connector description failed)`);
    expect(d.amount).toBeUndefined();
  });

  it("masks keys in the summary, whichever way it was produced", async () => {
    const r = new Redactor();
    r.register("fakeSecretValue123");
    const redact = (s: string): string => r.redact(s);
    const mod: ConnectorModule = { describeTrade: async () => ({ kind: "withdraw", summary: "Send to fakeSecretValue123" }) };
    const fromModule = await describeTrade(mod, req, prepared, ctx, redact);
    expect(fromModule.summary).toBe("Send to ***");
    const leaky = { ...prepared, shown: { memo: "fakeSecretValue123" } };
    const fromDefault = await describeTrade({}, req, leaky, ctx, redact);
    expect(fromDefault.summary).not.toContain("fakeSecretValue123");
    expect(fromDefault.summary).toContain("memo=***");
  });

  it.each([[-5], [0], [Number.NaN], [Infinity], ["12" as unknown as number]])("drops an amount whose value is %s", async (value) => {
    const mod: ConnectorModule = { describeTrade: async () => ({ kind: "order", summary: "x", amount: { currency: "KRW", value } }) };
    const d = await describeTrade(mod, req, prepared, ctx, identity);
    expect(d).toEqual({ kind: "order", summary: "x" });
  });

  it("keeps a positive finite amount without adding estimated", async () => {
    const mod: ConnectorModule = { describeTrade: async () => ({ kind: "order", summary: "x", amount: { currency: "KRW", value: 1000 } }) };
    expect((await describeTrade(mod, req, prepared, ctx, identity)).amount).toEqual({ currency: "KRW", value: 1000 });
  });

  it("masks a key that sits in the path of the default description", async () => {
    const r = new Redactor();
    r.register("fakePathKey9876543210");
    const inPath = { ...prepared, path: "/v1/accounts/fakePathKey9876543210/orders" };
    const d = await describeTrade({}, req, inPath, ctx, (s) => r.redact(s));
    expect(d.summary).not.toContain("fakePathKey9876543210");
    expect(d.summary).toMatch(/^POST \/v1\/accounts\/\*\*\*\/orders/);
  });

  it.each([
    ["null", null], ["a string", "Buy 2"], ["an array", []],
  ])("treats %s from the connector as a failure: default description, error logged", async (_name, value) => {
    const logged: string[] = [];
    const mod = { describeTrade: async () => value } as unknown as ConnectorModule;
    const d = await describeTrade(mod, req, prepared, ctx, identity, (m) => logged.push(m));
    expect(d).toEqual({ ...defaultDescription(req, prepared), summary: `${defaultDescription(req, prepared).summary} (connector description failed)` });
    expect(logged).toHaveLength(1);
  });

  it("an unknown kind becomes other; an amount without a currency is dropped", async () => {
    const mod = { describeTrade: async () => ({ kind: "buy", summary: "x", amount: { value: 5 } }) } as unknown as ConnectorModule;
    expect(await describeTrade(mod, req, prepared, ctx, identity)).toEqual({ kind: "other", summary: "x" });
    const blank = { describeTrade: async () => ({ kind: "order", summary: "x", amount: { currency: "  ", value: 5 } }) } as unknown as ConnectorModule;
    expect(await describeTrade(blank, req, prepared, ctx, identity)).toEqual({ kind: "order", summary: "x" });
  });

  it("logs the error of a throwing connector redacted", async () => {
    const r = new Redactor();
    r.register("fakeSecretInError12345");
    const logged: string[] = [];
    const mod: ConnectorModule = { describeTrade: async () => { throw new Error("quote failed for fakeSecretInError12345"); } };
    await describeTrade(mod, req, prepared, ctx, (s) => r.redact(s), (m) => logged.push(m));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("quote failed");
    expect(logged[0]).not.toContain("fakeSecretInError12345");
  });
});

describe("details: every field the summary does not state", () => {
  const order: PreparedRequest = {
    method: "POST", origin: "https://api.example.test", path: "/v1/orders", meta: {},
    query: [["symbol", "BTCUSDT"], ["timestamp", "1700000000000"], ["signature", "abcdef0123"]],
    rawQuery: "stopPrice=91000&positionSide=SHORT",
    headers: { "content-type": "application/json", authorization: "Bearer @@token@@" },
    body: JSON.stringify({ CANO: "12345678", ACNT_PRDT_CD: "01", side: "BUY", qty: 2, memo: "x".repeat(300), extra: { deep: true } }),
    shown: { symbol: "BTCUSDT" }, volatileParams: ["timestamp", "signature"],
  };
  const masking = { masked: ["cano", "ACNT_PRDT_CD"], accountValues: ["12345678-01"], hasSecret: (v: string) => v.includes("@@token@@") };

  it("a connector's description: fields it does not name in covered are listed sorted; covered and volatile ones are not", async () => {
    const mod: ConnectorModule = { describeTrade: async () => ({ kind: "order", summary: "BUY 2 BTCUSDT", covered: ["symbol", "side", "QTY"] }) };
    const d = await describeTrade(mod, req, order, ctx, identity, undefined, masking);
    expect(d.covered).toBeUndefined();                                   // used, then dropped
    expect(d.details!.map((x) => x.name)).toEqual(["ACNT_PRDT_CD", "CANO", "extra", "memo", "positionSide", "stopPrice"]);
    expect(d.details).toContainEqual({ name: "CANO", value: "***" });
    expect(d.details).toContainEqual({ name: "ACNT_PRDT_CD", value: "***" });
    expect(d.details).toContainEqual({ name: "extra", value: "{\"deep\":true}" });
    expect(d.details).toContainEqual({ name: "stopPrice", value: "91000" });
    const memo = d.details!.find((x) => x.name === "memo")!.value;
    expect(memo).toHaveLength(DETAIL_VALUE_MAX + 1);                     // cut, with an ellipsis
    expect(memo.endsWith("…")).toBe(true);
    const text = JSON.stringify(d);
    for (const hidden of ["12345678", "abcdef0123", "1700000000000", "@@token@@"]) expect(text).not.toContain(hidden);
  });

  it("an account value found under any name is masked; key-like names and values carrying secret tokens show the mask", async () => {
    const p: PreparedRequest = {
      ...order, rawQuery: undefined, volatileParams: [], body: undefined,
      query: [["account", "12345678"], ["note", "pay 12345678-01 now"], ["apiKey", "plain"], ["ref", "a@@token@@b"], ["sig_v2", "zz"], ["qty", "01"]],
    };
    const d = await describeTrade({ describeTrade: async () => ({ kind: "order", summary: "x" }) }, req, p, ctx, identity, undefined, masking);
    expect(d.details).toEqual([
      { name: "account", value: "***" }, { name: "apiKey", value: "***" }, { name: "note", value: "***" },
      { name: "qty", value: "01" },                                     // a short value is never taken for part of an account
      { name: "ref", value: "***" }, { name: "sig_v2", value: "***" },
    ]);
  });

  it("the default description shows the query fields it does not show yet and the body as text, masked and cut to 500 characters", async () => {
    const r = new Redactor();
    r.register("fakeBodySecret123456");
    const p: PreparedRequest = { ...order, body: JSON.stringify({ CANO: "12345678", ACNT_PRDT_CD: "01", key: "fakeBodySecret123456", pad: "y".repeat(800) }) };
    const d = await describeTrade({}, req, p, ctx, (s) => r.redact(s), undefined, masking);
    expect(d.summary).toBe("POST /v1/orders symbol=BTCUSDT");
    expect(d.details!.map((x) => x.name)).toEqual(["positionSide", "stopPrice", "body"]);
    const body = d.details!.find((x) => x.name === "body")!.value;
    expect(body.startsWith(`{"CANO":"***","ACNT_PRDT_CD":"***","key":"***",`)).toBe(true);
    expect(body).toHaveLength(DETAIL_BODY_MAX + 1);
    // a connector whose description fails falls back to the same view
    const failing: ConnectorModule = { describeTrade: async () => { throw new Error("no"); } };
    expect((await describeTrade(failing, req, p, ctx, (s) => r.redact(s), undefined, masking)).details).toEqual(d.details);
  });

  it("a body shown as text masks fields whose names mean a key or a signature, whatever their value", async () => {
    const p: PreparedRequest = { ...order, body: JSON.stringify({ symbol: "BTCUSDT", api_key: "unregisteredValue1", nested: { signature: "abc123" } }) };
    const body = (await describeTrade({}, req, p, ctx, identity)).details!.find((x) => x.name === "body")!.value;
    expect(body).toBe(`{"symbol":"BTCUSDT","api_key":"***","nested":{"signature":"***"}}`);
  });

  it("a form body is split into fields; a request without other fields has no details at all", async () => {
    const form: PreparedRequest = { ...prepared, headers: { "content-type": "application/x-www-form-urlencoded" }, body: "amount=5&coin=USDT" };
    const mod: ConnectorModule = { describeTrade: async () => ({ kind: "withdraw", summary: "Withdraw 5 USDT", covered: ["amount"] }) };
    expect((await describeTrade(mod, req, form, ctx, identity)).details).toEqual([{ name: "coin", value: "USDT" }]);
    expect(await describeTrade(mod, req, prepared, ctx, identity)).toEqual({ kind: "withdraw", summary: "Withdraw 5 USDT" });
  });

  it("more than DETAILS_MAX fields: the list ends with a count of the rest", async () => {
    const many: PreparedRequest = { ...prepared, query: Array.from({ length: DETAILS_MAX + 5 }, (_, i) => [`f${String(i).padStart(3, "0")}`, "1"] as [string, string]) };
    const d = await describeTrade({ describeTrade: async () => ({ kind: "order", summary: "x" }) }, req, many, ctx, identity);
    expect(d.details).toHaveLength(DETAILS_MAX);
    expect(d.details!.at(-1)).toEqual({ name: "…", value: "6 more field(s) not listed here" });
  });
});

describe("registry merge", () => {
  it("keeps describeTrade from a code module", async () => {
    const code: ConnectorModule = { describeTrade: async () => ({ kind: "cancel", summary: "Cancel order 1" }) };
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: { binance: code } });
    const m = core.registry.get("binance")!.module;
    expect(m.describeTrade).toBe(code.describeTrade);
  });
});
