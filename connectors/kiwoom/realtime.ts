// Kiwoom realtime (design 8 section 6.2): wss://api.kiwoom.com:10000/api/dostk/websocket (mock on mockapi). After the
// socket opens the client sends {"trnm":"LOGIN","token":<access token>} and waits for the LOGIN answer; registrations
// are REG / REMOVE packets of items per realtime type; the server's PING is echoed back. REAL messages carry values
// keyed by field id; the names below are Kiwoom's own (Kiwoom-Securities/Kiwoom-REST-API kiwoom_api_spec.json,
// checked 2026-12-12). A field id not in the list keeps its number.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { SonbalError } from "../../src/core/types.js";
import type { RealtimeAdapter, RtPair, RtParsed, RtParseResult } from "../../src/realtime/types.js";

const FIDS: Record<string, Record<string, string>> = {"0B": {"20": "체결시간", "10": "현재가", "11": "전일대비", "12": "등락율", "27": "(최우선)매도호가", "28": "(최우선)매수호가", "15": "거래량", "13": "누적거래량", "14": "누적거래대금", "16": "시가", "17": "고가", "18": "저가", "25": "전일대비기호", "26": "전일거래량대비(계약,주)", "29": "거래대금증감", "30": "전일거래량대비(비율)", "31": "거래회전율", "32": "거래비용", "228": "체결강도", "311": "시가총액(억)", "290": "장구분", "691": "K.O 접근도", "567": "상한가발생시간", "568": "하한가발생시간", "851": "전일 동시간 거래량 비율", "1890": "시가시간", "1891": "고가시간", "1892": "저가시간", "1030": "매도체결량", "1031": "매수체결량", "1032": "매수비율", "1071": "매도체결건수", "1072": "매수체결건수", "1313": "순간거래대금", "1315": "매도체결량_단건", "1316": "매수체결량_단건", "1314": "순매수체결량", "1497": "CFD증거금", "1498": "유지증거금", "620": "당일거래평균가", "732": "CFD거래비용", "852": "대주거래비용", "9081": "거래소구분"}, "0D": {"21": "호가시간", "41": "매도호가1", "61": "매도호가수량1", "81": "매도호가직전대비1", "51": "매수호가1", "71": "매수호가수량1", "91": "매수호가직전대비1", "42": "매도호가2", "62": "매도호가수량2", "82": "매도호가직전대비2", "52": "매수호가2", "72": "매수호가수량2", "92": "매수호가직전대비2", "43": "매도호가3", "63": "매도호가수량3", "83": "매도호가직전대비3", "53": "매수호가3", "73": "매수호가수량3", "93": "매수호가직전대비3", "44": "매도호가4", "64": "매도호가수량4", "84": "매도호가직전대비4", "54": "매수호가4", "74": "매수호가수량4", "94": "매수호가직전대비4", "45": "매도호가5", "65": "매도호가수량5", "85": "매도호가직전대비5", "55": "매수호가5", "75": "매수호가수량5", "95": "매수호가직전대비5", "46": "매도호가6", "66": "매도호가수량6", "86": "매도호가직전대비6", "56": "매수호가6", "76": "매수호가수량6", "96": "매수호가직전대비6", "47": "매도호가7", "67": "매도호가수량7", "87": "매도호가직전대비7", "57": "매수호가7", "77": "매수호가수량7", "97": "매수호가직전대비7", "48": "매도호가8", "68": "매도호가수량8", "88": "매도호가직전대비8", "58": "매수호가8", "78": "매수호가수량8", "98": "매수호가직전대비8", "49": "매도호가9", "69": "매도호가수량9", "89": "매도호가직전대비9", "59": "매수호가9", "79": "매수호가수량9", "99": "매수호가직전대비9", "50": "매도호가10", "70": "매도호가수량10", "90": "매도호가직전대비10", "60": "매수호가10", "80": "매수호가수량10", "100": "매수호가직전대비10", "121": "매도호가총잔량", "122": "매도호가총잔량직전대비", "125": "매수호가총잔량", "126": "매수호가총잔량직전대비", "23": "예상체결가", "24": "예상체결수량", "128": "순매수잔량", "129": "매수비율", "138": "순매도잔량", "139": "매도비율", "200": "예상체결가전일종가대비", "201": "예상체결가전일종가대비등락율", "238": "예상체결가전일종가대비기호", "291": "예상체결가", "292": "예상체결량", "293": "예상체결가전일대비기호", "294": "예상체결가전일대비", "295": "예상체결가전일대비등락율", "621": "LP매도호가수량1", "631": "LP매수호가수량1", "622": "LP매도호가수량2", "632": "LP매수호가수량2", "623": "LP매도호가수량3", "633": "LP매수호가수량3", "624": "LP매도호가수량4", "634": "LP매수호가수량4", "625": "LP매도호가수량5", "635": "LP매수호가수량5", "626": "LP매도호가수량6", "636": "LP매수호가수량6", "627": "LP매도호가수량7", "637": "LP매수호가수량7", "628": "LP매도호가수량8", "638": "LP매수호가수량8", "629": "LP매도호가수량9", "639": "LP매수호가수량9", "630": "LP매도호가수량10", "640": "LP매수호가수량10", "13": "누적거래량", "299": "전일거래량대비예상체결율", "215": "장운영구분", "216": "투자자별ticker", "6044": "KRX 매도호가잔량1", "6045": "KRX 매도호가잔량2", "6046": "KRX 매도호가잔량3", "6047": "KRX 매도호가잔량4", "6048": "KRX 매도호가잔량5", "6049": "KRX 매도호가잔량6", "6050": "KRX 매도호가잔량7", "6051": "KRX 매도호가잔량8", "6052": "KRX 매도호가잔량9", "6053": "KRX 매도호가잔량10", "6054": "KRX 매수호가잔량1", "6055": "KRX 매수호가잔량2", "6056": "KRX 매수호가잔량3", "6057": "KRX 매수호가잔량4", "6058": "KRX 매수호가잔량5", "6059": "KRX 매수호가잔량6", "6060": "KRX 매수호가잔량7", "6061": "KRX 매수호가잔량8", "6062": "KRX 매수호가잔량9", "6063": "KRX 매수호가잔량10", "6064": "KRX 매도호가총잔량", "6065": "KRX 매수호가총잔량", "6066": "NXT 매도호가잔량1", "6067": "NXT 매도호가잔량2", "6068": "NXT 매도호가잔량3", "6069": "NXT 매도호가잔량4", "6070": "NXT 매도호가잔량5", "6071": "NXT 매도호가잔량6", "6072": "NXT 매도호가잔량7", "6073": "NXT 매도호가잔량8", "6074": "NXT 매도호가잔량9", "6075": "NXT 매도호가잔량10", "6076": "NXT 매수호가잔량1", "6077": "NXT 매수호가잔량2", "6078": "NXT 매수호가잔량3", "6079": "NXT 매수호가잔량4", "6080": "NXT 매수호가잔량5", "6081": "NXT 매수호가잔량6", "6082": "NXT 매수호가잔량7", "6083": "NXT 매수호가잔량8", "6084": "NXT 매수호가잔량9", "6085": "NXT 매수호가잔량10", "6086": "NXT 매도호가총잔량", "6087": "NXT 매수호가총잔량", "6100": "KRX 중간가 매도 총잔량 증감", "6101": "KRX 중간가 매도 총잔량", "6102": "KRX 중간가", "6103": "KRX 중간가 매수 총잔량", "6104": "KRX 중간가 매수 총잔량 증감", "6105": "NXT중간가 매도 총잔량 증감", "6106": "NXT중간가 매도 총잔량", "6107": "NXT중간가", "6108": "NXT중간가 매수 총잔량", "6109": "NXT중간가 매수 총잔량 증감", "6110": "KRX중간가대비", "6111": "KRX중간가대비 기호", "6112": "KRX중간가대비등락율", "6113": "NXT중간가대비", "6114": "NXT중간가대비 기호", "6115": "NXT중간가대비등락율"}, "00": {"9201": "계좌번호", "9203": "주문번호", "9205": "관리자사번", "9001": "종목코드,업종코드", "912": "주문업무분류", "913": "주문상태", "302": "종목명", "900": "주문수량", "901": "주문가격", "902": "미체결수량", "903": "체결누계금액", "904": "원주문번호", "905": "주문구분", "906": "매매구분", "907": "매도수구분", "908": "주문/체결시간", "909": "체결번호", "910": "체결가", "911": "체결량", "10": "현재가", "27": "(최우선)매도호가", "28": "(최우선)매수호가", "914": "단위체결가", "915": "단위체결량", "938": "당일매매수수료", "939": "당일매매세금", "919": "거부사유", "920": "화면번호", "921": "터미널번호", "922": "신용구분", "923": "대출일", "10010": "시간외단일가_현재가", "2134": "거래소구분", "2135": "거래소구분명", "2136": "SOR여부"}, "04": {"9201": "계좌번호", "9001": "종목코드,업종코드", "917": "신용구분", "916": "대출일", "302": "종목명", "10": "현재가", "930": "보유수량", "931": "매입단가", "932": "총매입가(당일누적)", "933": "주문가능수량", "945": "당일순매수량", "946": "매도/매수구분", "950": "당일총매도손익", "951": "Extra Item", "27": "(최우선)매도호가", "28": "(최우선)매수호가", "307": "기준가", "8019": "손익률(실현손익)", "957": "신용금액", "958": "신용이자", "918": "만기일", "990": "당일실현손익(유가)", "991": "당일실현손익율(유가)", "992": "당일실현손익(신용)", "993": "당일실현손익율(신용)", "959": "담보대출수량", "924": "Extra Item"}};

const CHANNELS: Record<string, { type: string; description: string; account?: true }> = {
  trade: { type: "0B", description: "Stock trades (주식체결)." },
  quote: { type: "0D", description: "Stock order book, 10 levels (주식호가잔량)." },
  orders: { type: "00", description: "The account's own orders and fills (주문체결).", account: true },
  balance: { type: "04", description: "The account's balance changes (잔고).", account: true },
};
const BY_TYPE = new Map(Object.entries(CHANNELS).map(([name, c]) => [c.type, name]));

function packets(trnm: "REG" | "REMOVE", pairs: RtPair[]): string[] {
  if (pairs.length === 0) return [];
  const byType = new Map<string, string[]>();
  for (const p of pairs) {
    const t = CHANNELS[p.channel]!.type;
    const list = byType.get(t) ?? [];
    list.push(p.key === "*" ? "" : p.key);
    byType.set(t, list);
  }
  const data = [...byType.entries()].map(([type, items]) => ({ item: items, type: [type] }));
  return [JSON.stringify(trnm === "REG" ? { trnm, grp_no: "1", refresh: "1", data } : { trnm, grp_no: "1", data })];
}

function parse(text: string): RtParseResult {
  let m: { trnm?: string; return_code?: unknown; return_msg?: string; data?: Array<{ type?: string; item?: string; values?: Record<string, string> }> };
  try { m = JSON.parse(text) as typeof m; } catch { return text.trim().toUpperCase() === "PING" ? { reply: [text] } : {}; }
  const trnm = String(m.trnm ?? "").toUpperCase();
  if (trnm === "PING") return { reply: [text] };
  if (trnm === "REAL") {
    const events: RtParsed[] = [];
    for (const e of m.data ?? []) {
      const channel = BY_TYPE.get(String(e.type ?? ""));
      if (!channel) continue;
      const names = FIDS[String(e.type)] ?? {};
      const fields: Record<string, unknown> = {};
      for (const [fid, v] of Object.entries(e.values ?? {})) fields[names[fid] || fid] = v;
      events.push({ channel, ...(e.item ? { key: String(e.item) } : {}), fields });
    }
    return { events };
  }
  if ((trnm === "REG" || trnm === "REMOVE") && Number(m.return_code ?? 0) !== 0) {
    return { error: { message: `kiwoom ${String(m.return_code)}: ${m.return_msg ?? ""}`.trim() } };
  }
  return {};
}

export function kiwoomRealtime(token: (ctx: ConnectorContext) => Promise<string>): RealtimeAdapter {
  return {
    channels: Object.entries(CHANNELS).map(([name, c]) => ({
      name, description: c.description, keys: "6-digit stock code such as 005930", ...(c.account ? { account: true, keyless: true } : {}),
    })),
    limits: { sessions: 1 },
    notes: "Field names are Kiwoom's own Korean names; a field id missing from the list keeps its number.",
    group: () => "ws",
    endpoint: async (_channel, ctx) => ({
      url: ctx.profileHost === "mock" ? "wss://mockapi.kiwoom.com:10000/api/dostk/websocket" : "wss://api.kiwoom.com:10000/api/dostk/websocket",
    }),
    async open(link, ctx) {
      link.send(JSON.stringify({ trnm: "LOGIN", token: await token(ctx) }));
      const ack = JSON.parse(await link.waitFor((t) => /"trnm"\s*:\s*"LOGIN"/i.test(t), 15_000)) as { return_code?: unknown; return_msg?: string };
      if (Number(ack.return_code ?? 0) !== 0) {
        throw new SonbalError("not_configured", `kiwoom: the realtime login was refused (${String(ack.return_code)} ${ack.return_msg ?? ""}).`.trim());
      }
    },
    subscribe: (add) => packets("REG", add),
    unsubscribe: (remove) => packets("REMOVE", remove),
    parse,
  };
}
