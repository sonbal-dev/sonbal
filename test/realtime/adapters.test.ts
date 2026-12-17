import { createCipheriv, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { RealtimeHub } from "../../src/realtime/hub.js";
import type { RtSocket } from "../../src/realtime/types.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

class FakeSocket implements RtSocket {
  sent: string[] = [];
  private h: Record<string, Array<(x: never) => void>> = {};
  constructor(public url: string, public headers: Record<string, string>) {}
  send(t: string) { this.sent.push(t); }
  close() {}
  on(e: string, f: (x: never) => void) { (this.h[e] ??= []).push(f); }
  emit(e: string, x?: unknown) { for (const f of [...(this.h[e] ?? [])]) f(x as never); }
}

async function hubWith(secrets: Record<string, string> = {}) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets });
  const sockets: FakeSocket[] = [];
  const hub = new RealtimeHub(core, { connect: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); queueMicrotask(() => s.emit("open")); return s; } });
  return { hub, sockets };
}

describe.each([
  ["upbit", "wss://api.upbit.com/websocket/v1", "wss://api.upbit.com/websocket/v1/private", "HS512"],
  ["bithumb", "wss://ws-api.bithumb.com/websocket/v1", "wss://ws-api.bithumb.com/websocket/v2/private", "HS256"],
] as const)("%s realtime", (id, pub, priv, alg) => {
  it("sends the whole set as one array request and parses events by type and code", async () => {
    const { hub, sockets } = await hubWith();
    const a = await hub.subscribe({ connector: id, channel: "trade", keys: ["krw-btc"], session: TEST_SESSION });
    await hub.subscribe({ connector: id, channel: "ticker", keys: ["KRW-ETH"], session: TEST_SESSION });
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe(pub);
    const last = JSON.parse(sockets[0]!.sent.at(-1)!) as Array<Record<string, unknown>>;
    expect(last.slice(1)).toEqual([{ type: "trade", codes: ["KRW-BTC"] }, { type: "ticker", codes: ["KRW-ETH"] }, { format: "DEFAULT" }]);
    sockets[0]!.emit("message", JSON.stringify({ type: "trade", code: "KRW-BTC", trade_price: 100 }));
    sockets[0]!.emit("message", JSON.stringify({ status: "UP" }));
    const r = await hub.read(a.id);
    expect(r.events).toEqual([expect.objectContaining({ key: "KRW-BTC", trade_price: 100 })]);
  });

  it("connects the private streams to the private address with a signed JWT", async () => {
    const { hub, sockets } = await hubWith({ [`${id}.default.access_key`]: "fakeAccess0123456789", [`${id}.default.secret_key`]: "fakeSecret0123456789abcd" });
    await expect(hub.subscribe({ connector: id, channel: "myOrder", keys: [], session: TEST_SESSION })).rejects.toThrow(/account=<profile>/);
    await hub.subscribe({ connector: id, channel: "myOrder", keys: [], account: "default", session: TEST_SESSION });
    const s = sockets.at(-1)!;
    expect(s.url).toBe(priv);
    const [h, p, sig] = s.headers.authorization!.replace(/^Bearer /, "").split(".") as [string, string, string];
    expect(sig).toBe(createHmac(alg === "HS512" ? "sha512" : "sha256", "fakeSecret0123456789abcd").update(`${h}.${p}`).digest("base64url"));
    expect(JSON.parse(s.sent.at(-1)!)[1]).toEqual({ type: "myOrder" });
  });
});

describe("binance realtime", () => {
  it("subscribes by stream name on the spot and futures endpoints and parses the combined stream", async () => {
    const { hub, sockets } = await hubWith();
    const spot = await hub.subscribe({ connector: "binance", channel: "spot_ticker", keys: ["BTCUSDT"], session: TEST_SESSION });
    const fut = await hub.subscribe({ connector: "binance", channel: "futures_ticker", keys: ["btcusdt"], session: TEST_SESSION });
    expect(sockets.map((s) => s.url)).toEqual(["wss://stream.binance.com:9443/stream", "wss://fstream.binance.com/market/stream"]);
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({ method: "SUBSCRIBE", params: ["btcusdt@ticker"] });
    sockets[1]!.emit("message", JSON.stringify({ result: null, id: 1 }));
    sockets[1]!.emit("message", JSON.stringify({ stream: "btcusdt@ticker", data: { s: "BTCUSDT", c: "50000" } }));
    expect((await hub.read(fut.id)).events).toEqual([expect.objectContaining({ key: "BTCUSDT", c: "50000" })]);
    expect((await hub.read(spot.id)).events).toEqual([]);
    hub.stop(fut.id);
  });
});

describe("binance portfolio margin user stream", () => {
  it("gets a listenKey with the API key only, connects to /pm/ws/<key>, renews it with PUT and parses account events", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const core = await testCore({
        builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
        secrets: { "binance.default.api_key": "fakeBinanceKey0123456789", "binance.default.api_secret": "fakeBinanceSecret0123456789" },
        respond: (r) => (r.url.pathname === "/papi/v1/listenKey" ? { status: 200, json: r.method === "POST" ? { listenKey: "listenKeyFake0123456789" } : {} } : { status: 404, json: {} }),
      });
      const sockets: FakeSocket[] = [];
      const hub = new RealtimeHub(core, { connect: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); queueMicrotask(() => s.emit("open")); return s; } });
      await expect(hub.subscribe({ connector: "binance", channel: "pm_account", keys: ["*"], session: TEST_SESSION })).rejects.toThrow(/account=<profile>/);
      const sub = await hub.subscribe({ connector: "binance", channel: "pm_account", keys: ["*"], account: "default", session: TEST_SESSION });
      const post = core.requests.find((r) => r.method === "POST")!;
      expect(post.url.host).toBe("papi.binance.com");
      expect(post.url.search).toBe("");                     // USER_STREAM: no timestamp, no signature
      expect(post.headers["X-MBX-APIKEY"]).toBe("fakeBinanceKey0123456789");
      expect(sockets[0]!.url).toBe("wss://fstream.binance.com/pm/ws/listenKeyFake0123456789");
      expect(sockets[0]!.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(core.requests.some((r) => r.method === "PUT" && r.url.pathname === "/papi/v1/listenKey")).toBe(true);
      sockets[0]!.emit("message", JSON.stringify({ e: "ORDER_TRADE_UPDATE", E: 1, o: { s: "BTCUSDT", X: "FILLED" } }));
      sockets[0]!.emit("message", JSON.stringify({ e: "balanceUpdate", E: 2, a: "USDT", d: "1.5" }));
      const r = await hub.read(sub.id);
      expect(r.events).toEqual([expect.objectContaining({ e: "ORDER_TRADE_UPDATE" }), expect.objectContaining({ e: "balanceUpdate", a: "USDT" })]);
      hub.stop(sub.id);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("kis fill notices and overseas quotes", () => {
  const KEY = "0123456789abcdef0123456789abcdef", IV = "fedcba9876543210";
  const enc = (text: string): string => {
    const c = createCipheriv("aes-256-cbc", Buffer.from(KEY, "utf8"), Buffer.from(IV, "utf8"));
    return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("base64");
  };
  async function kisHub(extra: Record<string, string> = {}) {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
      secrets: { "kis.default.app_key": "fakeKisAppKey0123456789", "kis.default.app_secret": "fakeKisAppSecret0123456789", ...extra },
      respond: (r) => (r.url.pathname === "/oauth2/Approval" ? { status: 200, json: { approval_key: "approval-0123456789abcdef" } } : { status: 404, json: {} }),
    });
    const sockets: FakeSocket[] = [];
    const hub = new RealtimeHub(core, { connect: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); queueMicrotask(() => s.emit("open")); return s; } });
    return { hub, sockets };
  }

  it("registers fills with the HTS id and decrypts them with the key and iv from the registration reply", async () => {
    const { hub, sockets } = await kisHub({ "kis.default.hts_id": "myhts01" });
    await expect(hub.subscribe({ connector: "kis", channel: "fills", keys: ["*"], session: TEST_SESSION })).rejects.toThrow(/account=<profile>/);
    const sub = await hub.subscribe({ connector: "kis", channel: "fills", keys: ["*"], account: "default", session: TEST_SESSION });
    expect(JSON.parse(sockets[0]!.sent[0]!).body.input).toEqual({ tr_id: "H0STCNI0", tr_key: "myhts01" });
    sockets[0]!.emit("message", JSON.stringify({ header: { tr_id: "H0STCNI0", tr_key: "myhts01", encrypt: "N" }, body: { rt_cd: "0", msg_cd: "OPSP0000", msg1: "SUBSCRIBE SUCCESS", output: { iv: IV, key: KEY } } }));
    const row = ["cust", "12345678", "0001", "", "02", "0", "00", "0", "005930", "10", "70000", "090001", "0", "2", "1", "001", "10", "name", "0", "1", "N", "", "", "", "SAMSUNG", "70000"].join("^");
    sockets[0]!.emit("message", `1|H0STCNI0|001|${enc(row)}`);
    const r = await hub.read(sub.id);
    expect(r.events).toEqual([expect.objectContaining({ STCK_SHRN_ISCD: "005930", CNTG_YN: "2", CNTG_QTY: "10" })]);
    hub.stop(sub.id);
  });

  it("a profile without an HTS id is refused with what to enter", async () => {
    const { hub } = await kisHub();
    await expect(hub.subscribe({ connector: "kis", channel: "fills", keys: ["*"], account: "default", session: TEST_SESSION })).rejects.toThrow(/hts_id/);
  });

  it("overseas trades register by the KIS symbol (DNASAAPL) and name the official columns", async () => {
    const { hub, sockets } = await kisHub();
    const sub = await hub.subscribe({ connector: "kis", channel: "overseas_trade", keys: ["DNASAAPL"], session: TEST_SESSION });
    expect(JSON.parse(sockets[0]!.sent[0]!).body.input).toEqual({ tr_id: "HDFSCNT0", tr_key: "DNASAAPL" });
    sockets[0]!.emit("message", "0|HDFSCNT0|001|DNASAAPL^AAPL^4^20261211^20261211^093000^20261211^233000^190^192^189^191^2^1^0.5");
    expect((await hub.read(sub.id)).events).toEqual([expect.objectContaining({ key: "DNASAAPL", SYMB: "AAPL", LAST: "191" })]);
    hub.stop(sub.id);
  });
});

describe("kis realtime", () => {
  it("issues the approval key once per connect, registers per key, names the official columns and echoes PINGPONG", async () => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
      secrets: { "kis.default.app_key": "fakeKisAppKey0123456789", "kis.default.app_secret": "fakeKisAppSecret0123456789" },
      respond: (r) => (r.url.pathname === "/oauth2/Approval" ? { status: 200, json: { approval_key: "approval-0123456789abcdef" } } : { status: 404, json: {} }),
    });
    const sockets: FakeSocket[] = [];
    const hub = new RealtimeHub(core, { connect: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); queueMicrotask(() => s.emit("open")); return s; } });
    const a = await hub.subscribe({ connector: "kis", channel: "trade", keys: ["005930"], session: TEST_SESSION });
    await hub.subscribe({ connector: "kis", channel: "quote", keys: ["005930"], session: TEST_SESSION });
    expect(core.requests.filter((r) => r.url.pathname === "/oauth2/Approval")).toHaveLength(1);
    expect(JSON.parse(core.requests[0]!.body!)).toMatchObject({ grant_type: "client_credentials", appkey: "fakeKisAppKey0123456789" });
    expect(sockets[0]!.url).toBe("ws://ops.koreainvestment.com:21000");
    expect(sockets[0]!.sent.map((m) => JSON.parse(m).body.input)).toEqual([{ tr_id: "H0STCNT0", tr_key: "005930" }, { tr_id: "H0STASP0", tr_key: "005930" }]);
    expect(JSON.parse(sockets[0]!.sent[0]!).header).toMatchObject({ approval_key: "approval-0123456789abcdef", tr_type: "1", custtype: "P" });
    const ping = JSON.stringify({ header: { tr_id: "PINGPONG", datetime: "20261212090000" } });
    sockets[0]!.emit("message", ping);
    expect(sockets[0]!.sent.at(-1)).toBe(ping);
    sockets[0]!.emit("message", "0|H0STCNT0|002|005930^090001^70000^2^100^0.14|005930^090002^70100^2^200^0.29".replace("|005930^090002", "^005930^090002"));
    const r = await hub.read(a.id);
    expect(r.events).toEqual([
      expect.objectContaining({ key: "005930", STCK_CNTG_HOUR: "090001", STCK_PRPR: "70000" }),
      expect.objectContaining({ key: "005930", STCK_CNTG_HOUR: "090002", STCK_PRPR: "70100" }),
    ]);
    expect(JSON.stringify(r)).not.toContain("approval-0123456789abcdef");
  });
});

describe("broker realtime: login, registration packets and pushes", () => {
  const brokers = async (respond: (path: string) => Record<string, unknown>) => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
      secrets: {
        "kiwoom.default.app_key": "fakeKwAppKey012345678", "kiwoom.default.secret_key": "fakeKwSecret0123456789",
        "nhplug.default.app_key": "fakeNhAppKey012345678", "nhplug.default.app_secret": "fakeNhSecret0123456789",
        "dbsec.default.app_key": "fakeDbAppKey012345678", "dbsec.default.app_secret": "fakeDbSecret0123456789",
      },
      respond: (r) => ({ status: 200, json: respond(r.url.pathname) }),
    });
    const sockets: FakeSocket[] = [];
    const hub = new RealtimeHub(core, { connect: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); queueMicrotask(() => s.emit("open")); return s; } });
    return { core, hub, sockets };
  };

  it("kiwoom logs in with the access token, registers REG packets and names fields", async () => {
    const { hub, sockets } = await brokers(() => ({ token: "kw-token-0123456789abcdef", expires_dt: "20991231235959", return_code: 0 }));
    const pending = hub.subscribe({ connector: "kiwoom", channel: "trade", keys: ["005930"], session: TEST_SESSION });
    await vi.waitFor(() => expect(sockets[0]?.sent[0]).toBeDefined());
    expect(sockets[0]!.url).toBe("wss://api.kiwoom.com:10000/api/dostk/websocket");
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({ trnm: "LOGIN", token: "kw-token-0123456789abcdef" });
    sockets[0]!.emit("message", JSON.stringify({ trnm: "PING" }));
    sockets[0]!.emit("message", JSON.stringify({ trnm: "LOGIN", return_code: 0, return_msg: "ok" }));
    const a = await pending;
    expect(sockets[0]!.sent).toContain(JSON.stringify({ trnm: "PING" }));
    expect(JSON.parse(sockets[0]!.sent.at(-1)!)).toEqual({ trnm: "REG", grp_no: "1", refresh: "1", data: [{ item: ["005930"], type: ["0B"] }] });
    sockets[0]!.emit("message", JSON.stringify({ trnm: "REAL", data: [{ type: "0B", name: "주식체결", item: "005930", values: { "10": "-70000", "20": "090001", "99999": "x" } }] }));
    expect((await hub.read(a.id)).events).toEqual([expect.objectContaining({ key: "005930", 현재가: "-70000", 체결시간: "090001", "99999": "x" })]);
  });

  it("nhplug and dbsec register with the token in the header and read JSON pushes", async () => {
    const { hub, sockets } = await brokers((p) => (p === "/oauth2/token" ? { access_token: "tok-0123456789abcdefgh", expires_in: 86400 } : {}));
    const nh = await hub.subscribe({ connector: "nhplug", channel: "trade", keys: ["005930"], session: TEST_SESSION });
    const db = await hub.subscribe({ connector: "dbsec", channel: "fills", keys: [], account: "default", session: TEST_SESSION });
    expect(sockets.map((s) => s.url)).toEqual(["wss://api.nhplug.com:7070/websocket", "wss://openapi.dbsec.co.kr:7070/websocket"]);
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({ header: { token: "tok-0123456789abcdefgh", tr_type: "1" }, body: { tr_cd: "mc", tr_key: "005930" } });
    expect(JSON.parse(sockets[1]!.sent[0]!)).toEqual({ header: { token: "tok-0123456789abcdefgh", tr_type: "3" }, body: { tr_cd: "IS1", tr_key: "" } });
    sockets[0]!.emit("message", JSON.stringify({ header: { tr_type: "1", tr_cd: "mc", rsp_cd: "00000", rsp_msg: "ok" }, body: { tr_key: ["005930"] } }));
    sockets[0]!.emit("message", JSON.stringify({ header: { tr_cd: "mc", tr_key: "005930" }, body: { cur_pr: "70000" } }));
    sockets[1]!.emit("message", JSON.stringify({ header: { tr_cd: "IS1" }, body: { OrdNo: "1" } }));
    sockets[1]!.emit("message", JSON.stringify({ header: { rsp_cd: "10011", rsp_msg: "too many sessions" }, body: null }));
    expect((await hub.read(nh.id)).events).toEqual([expect.objectContaining({ key: "005930", cur_pr: "70000" })]);
    const r = await hub.read(db.id);
    expect(r.events).toEqual([expect.objectContaining({ OrdNo: "1" }), expect.objectContaining({ kind: "error" })]);
    expect(JSON.stringify(r)).not.toContain("tok-0123456789abcdefgh");
  });

  it("nhplug overseas quotes go to port 7080 by GIC code; overseas fills stay on the notice port", async () => {
    const { hub, sockets } = await brokers((p) => (p === "/oauth2/token" ? { access_token: "tok-0123456789abcdefgh", expires_in: 86400 } : {}));
    const ov = await hub.subscribe({ connector: "nhplug", channel: "overseas_trade", keys: ["123456789012345"], session: TEST_SESSION });
    await hub.subscribe({ connector: "nhplug", channel: "overseas_fills", keys: ["*"], account: "default", session: TEST_SESSION });
    expect(sockets.map((s) => s.url)).toEqual(["wss://api.nhplug.com:7080/websocket", "wss://api.nhplug.com:7070/websocket"]);
    expect(JSON.parse(sockets[0]!.sent[0]!).body).toEqual({ tr_cd: "RC", tr_key: "123456789012345" });
    expect(JSON.parse(sockets[1]!.sent[0]!).body).toEqual({ tr_cd: "d0", tr_key: "" });
    sockets[0]!.emit("message", JSON.stringify({ header: { tr_cd: "RC", tr_key: "123456789012345" }, body: { last: "191" } }));
    expect((await hub.read(ov.id)).events).toEqual([expect.objectContaining({ key: "123456789012345", last: "191" })]);
  });

  it("dbsec overseas trades take DB's symbol as is; overseas fills register for the account", async () => {
    const { hub, sockets } = await brokers((p) => (p === "/oauth2/token" ? { access_token: "tok-0123456789abcdefgh", expires_in: 86400 } : {}));
    await hub.subscribe({ connector: "dbsec", channel: "overseas_trade_delayed", keys: ["FNTSLA"], session: TEST_SESSION });
    await hub.subscribe({ connector: "dbsec", channel: "overseas_fills", keys: ["*"], account: "default", session: TEST_SESSION });
    expect(sockets[0]!.sent.map((m) => JSON.parse(m).body)).toEqual([{ tr_cd: "V10", tr_key: "FNTSLA" }, { tr_cd: "IS2", tr_key: "" }]);
  });

  it("dbsec sends a plain stock code with DB's KRX prefix and reads the push back under the plain code", async () => {
    const { hub, sockets } = await brokers((p) => (p === "/oauth2/token" ? { access_token: "tok-0123456789abcdefgh", expires_in: 86400 } : {}));
    const a = await hub.subscribe({ connector: "dbsec", channel: "trade", keys: ["005930", "UJ000660"], session: TEST_SESSION });
    expect(sockets[0]!.sent.map((m) => JSON.parse(m).body.tr_key)).toEqual(["J 005930", "UJ000660"]);
    sockets[0]!.emit("message", JSON.stringify({ header: { tr_cd: "S00", tr_key: "J 005930" }, body: { Prpr: "70000" } }));
    sockets[0]!.emit("message", JSON.stringify({ header: { tr_cd: "S00", tr_key: "UJ000660" }, body: { Prpr: "1" } }));
    expect((await hub.read(a.id)).events).toEqual([expect.objectContaining({ key: "005930" }), expect.objectContaining({ key: "UJ000660" })]);
  });
});
