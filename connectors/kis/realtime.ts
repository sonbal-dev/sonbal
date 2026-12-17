// KIS realtime (design 8 section 6.2): the official WebSocket at ws://ops.koreainvestment.com:21000 (paper :31000),
// which is unencrypted: the approval key travels in plain text (a KIS rule this cannot change). The approval key is
// issued by POST /oauth2/Approval with the app key and secret on every (re)connect. A registration is one JSON message
// per (tr_id, tr_key); data comes as "0|tr_id|count|f1^f2^..." with the official column names below
// (koreainvestment/open-trading-api, examples_user/domestic_stock/domestic_stock_functions_ws.py, checked 2026-12-12).
// PINGPONG messages are echoed back. Fill notices (domestic H0STCNI0, overseas H0GSCNI0, futures and options H0IFCNI0;
// paper ...9 for the stock ones) register with the profile's HTS ID and arrive AES-256-CBC encrypted ("1|tr_id|n|base64")
// with the key and iv of the registration reply (kis_auth.py aes_cbc_base64_dec). Overseas trades (HDFSCNT0) and quotes
// (HDFSASP0) register by the KIS symbol, e.g. DNASAAPL (D + exchange NAS/NYS/AMS + symbol; R... for US day trading).
import { createDecipheriv } from "node:crypto";
import type { ConnectorContext } from "../../src/connectors/api.js";
import { SonbalError } from "../../src/core/types.js";
import type { RealtimeAdapter, RtPair, RtParsed, RtParseResult } from "../../src/realtime/types.js";

const TRADE_COLS = [
  "MKSC_SHRN_ISCD", "STCK_CNTG_HOUR", "STCK_PRPR", "PRDY_VRSS_SIGN", "PRDY_VRSS", "PRDY_CTRT", "WGHN_AVRG_STCK_PRC", "STCK_OPRC",
  "STCK_HGPR", "STCK_LWPR", "ASKP1", "BIDP1", "CNTG_VOL", "ACML_VOL", "ACML_TR_PBMN", "SELN_CNTG_CSNU", "SHNU_CNTG_CSNU", "NTBY_CNTG_CSNU",
  "CTTR", "SELN_CNTG_SMTN", "SHNU_CNTG_SMTN", "CCLD_DVSN", "SHNU_RATE", "PRDY_VOL_VRSS_ACML_VOL_RATE", "OPRC_HOUR", "OPRC_VRSS_PRPR_SIGN",
  "OPRC_VRSS_PRPR", "HGPR_HOUR", "HGPR_VRSS_PRPR_SIGN", "HGPR_VRSS_PRPR", "LWPR_HOUR", "LWPR_VRSS_PRPR_SIGN", "LWPR_VRSS_PRPR", "BSOP_DATE",
  "NEW_MKOP_CLS_CODE", "TRHT_YN", "ASKP_RSQN1", "BIDP_RSQN1", "TOTAL_ASKP_RSQN", "TOTAL_BIDP_RSQN", "VOL_TNRT",
  "PRDY_SMNS_HOUR_ACML_VOL", "PRDY_SMNS_HOUR_ACML_VOL_RATE", "HOUR_CLS_CODE", "MRKT_TRTM_CLS_CODE", "VI_STND_PRC", "MARKET_CLS_CODE",
];
const n10 = (p: string): string[] => Array.from({ length: 10 }, (_, i) => `${p}${i + 1}`);
const QUOTE_COLS = [
  "MKSC_SHRN_ISCD", "BSOP_HOUR", "HOUR_CLS_CODE", ...n10("ASKP"), ...n10("BIDP"), ...n10("ASKP_RSQN"), ...n10("BIDP_RSQN"),
  "TOTAL_ASKP_RSQN", "TOTAL_BIDP_RSQN", "OVTM_TOTAL_ASKP_RSQN", "OVTM_TOTAL_BIDP_RSQN", "ANTC_CNPR", "ANTC_CNQN", "ANTC_VOL",
  "ANTC_CNTG_VRSS", "ANTC_CNTG_VRSS_SIGN", "ANTC_CNTG_PRDY_CTRT", "ACML_VOL", "TOTAL_ASKP_RSQN_ICDC", "TOTAL_BIDP_RSQN_ICDC",
  "OVTM_TOTAL_ASKP_ICDC", "OVTM_TOTAL_BIDP_ICDC", "STCK_DEAL_CLS_CODE", "MID_PRC", "MIDP_TOTAL_RSQN", "MIDP_CLS_CODE", "MARKET_CLS_CODE",
];

const FILL_COLS = ["CUST_ID", "ACNT_NO", "ODER_NO", "OODER_NO", "SELN_BYOV_CLS", "RCTF_CLS", "ODER_KIND", "ODER_COND", "STCK_SHRN_ISCD", "CNTG_QTY", "CNTG_UNPR", "STCK_CNTG_HOUR", "RFUS_YN", "CNTG_YN", "ACPT_YN", "BRNC_NO", "ODER_QTY", "ACNT_NAME", "ORD_COND_PRC", "ORD_EXG_GB", "POPUP_YN", "FILLER", "CRDT_CLS", "CRDT_LOAN_DATE", "CNTG_ISNM40", "ODER_PRC"];
const OVERSEAS_FILL_COLS = ["CUST_ID", "ACNT_NO", "ODER_NO", "OODER_NO", "SELN_BYOV_CLS", "RCTF_CLS", "ODER_KIND2", "STCK_SHRN_ISCD", "CNTG_QTY", "CNTG_UNPR", "STCK_CNTG_HOUR", "RFUS_YN", "CNTG_YN", "ACPT_YN", "BRNC_NO", "ODER_QTY", "ACNT_NAME", "CNTG_ISNM", "ODER_COND", "DEBT_GB", "DEBT_DATE", "START_TM", "END_TM", "TM_DIV_TP", "CNTG_UNPR12"];
const FO_FILL_COLS = ["cust_id", "acnt_no", "oder_no", "ooder_no", "seln_byov_cls", "rctf_cls", "oder_kind2", "stck_shrn_iscd", "cntg_qty", "cntg_unpr", "stck_cntg_hour", "rfus_yn", "cntg_yn", "acpt_yn", "brnc_no", "oder_qty", "acnt_name", "cntg_isnm", "oder_cond", "ord_grp", "ord_grpseq", "order_prc"];
const OVERSEAS_TRADE_COLS = ["RSYM", "SYMB", "ZDIV", "TYMD", "XYMD", "XHMS", "KYMD", "KHMS", "OPEN", "HIGH", "LOW", "LAST", "SIGN", "DIFF", "RATE", "PBID", "PASK", "VBID", "VASK", "EVOL", "TVOL", "TAMT", "BIVL", "ASVL", "STRN", "MTYP"];
const OVERSEAS_QUOTE_COLS = ["RSYM", "SYMB", "ZDIV", "XYMD", "XHMS", "KYMD", "KHMS", "BVOL", "AVOL", "BDVL", "ADVL", "PBID1", "PASK1", "VBID1", "VASK1", "DBID1", "DASK1", "PBID2", "PASK2", "VBID2", "VASK2", "DBID2", "DASK2", "PBID3", "PASK3", "VBID3", "VASK3", "DBID3", "DASK3", "PBID4", "PASK4", "VBID4", "VASK4", "DBID4", "DASK4", "PBID5", "PASK5", "VBID5", "VASK5", "DBID5", "DASK5", "PBID6", "PASK6", "VBID6", "VASK6", "DBID6", "DASK6", "PBID7", "PASK7", "VBID7", "VASK7", "DBID7", "DASK7", "PBID8", "PASK8", "VBID8", "VASK8", "DBID8", "DASK8", "PBID9", "PASK9", "VBID9", "VASK9", "DBID9", "DASK9", "PBID10", "PASK10", "VBID10", "VASK10", "DBID10", "DASK10"];

interface Ch { trId: string; paperTrId?: string; cols: string[]; description: string; keys: string; fills?: boolean }
const CHANNELS: Record<string, Ch> = {
  trade: { trId: "H0STCNT0", cols: TRADE_COLS, keys: "6-digit stock code such as 005930", description: "Domestic stock trades (KRX), with the day's figures." },
  quote: { trId: "H0STASP0", cols: QUOTE_COLS, keys: "6-digit stock code such as 005930", description: "Domestic stock order book, 10 levels (KRX)." },
  overseas_trade: { trId: "HDFSCNT0", cols: OVERSEAS_TRADE_COLS, keys: "KIS symbol: D + exchange (NAS, NYS, AMS, HKS, TSE, ...) + symbol, e.g. DNASAAPL; US day trading R + BAQ/BAY/BAA", description: "Overseas stock trades (US free; other markets delayed unless subscribed at KIS)." },
  overseas_quote: { trId: "HDFSASP0", cols: OVERSEAS_QUOTE_COLS, keys: "KIS symbol such as DNASAAPL", description: "Overseas stock best bid and ask (US: level 1, free)." },
  fills: { trId: "H0STCNI0", paperTrId: "H0STCNI9", cols: FILL_COLS, fills: true, keys: "none: subscribe with [\"*\"]", description: "Your domestic stock orders and fills (CNTG_YN 2: a fill, 1: an order, amend, cancel or refusal accepted). Needs the profile's hts_id." },
  overseas_fills: { trId: "H0GSCNI0", paperTrId: "H0GSCNI9", cols: OVERSEAS_FILL_COLS, fills: true, keys: "none: subscribe with [\"*\"]", description: "Your overseas stock orders and fills. Needs the profile's hts_id." },
  fo_fills: { trId: "H0IFCNI0", cols: FO_FILL_COLS, fills: true, keys: "none: subscribe with [\"*\"]", description: "Your domestic futures and options orders and fills. Needs the profile's hts_id." },
};
const BY_TR = new Map<string, { name: string; cols: string[]; fills: boolean }>();
for (const [name, c] of Object.entries(CHANNELS)) for (const id of [c.trId, c.paperTrId]) if (id) BY_TR.set(id, { name, cols: c.cols, fills: c.fills === true });

/** AES-256-CBC with the registration's key and iv, base64 in, PKCS#7 padding (as kis_auth.py aes_cbc_base64_dec). */
function decrypt(key: string, iv: string, b64: string): string {
  const d = createDecipheriv("aes-256-cbc", Buffer.from(key, "utf8"), Buffer.from(iv, "utf8"));
  return Buffer.concat([d.update(Buffer.from(b64, "base64")), d.final()]).toString("utf8");
}

const approvalKeys = new WeakMap<ConnectorContext, string>();

async function approvalKey(ctx: ConnectorContext): Promise<string> {
  const host = ctx.profileHost === "paper" ? "paper" : "real";
  const env = await ctx.fetch({
    method: "POST", host, path: "/oauth2/Approval",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: `{"grant_type":"client_credentials","appkey":"${ctx.secret("app_key")}","secretkey":"${ctx.secret("app_secret")}"}`,
    register: ["approval_key"], cacheTtl: 0,
  });
  const key = (env.data as { approval_key?: unknown } | undefined)?.approval_key;
  if (!env.ok || typeof key !== "string" || key === "") {
    throw new SonbalError(env.cause === "not_configured" ? "not_configured" : "upstream_error", `kis: the realtime approval key was not issued (${String(env.error ?? "no approval_key")}).`);
  }
  return key;
}

function message(ctx: ConnectorContext, trType: "1" | "2", p: RtPair): string {
  const ch = CHANNELS[p.channel]!;
  const paper = ctx.profileHost === "paper";
  let key = p.key;
  if (ch.fills) {
    key = ctx.account.hts_id ?? "";
    if (key === "") {
      throw new SonbalError("not_configured", `kis: ${p.channel} registers with the HTS ID, and profile ${ctx.profile} has none. Enter it with secret_request("kis", fields=["hts_id"]).`, {
        next_steps: [`secret_request("kis", { fields: ["hts_id"] })`],
      });
    }
  }
  return JSON.stringify({
    header: { approval_key: approvalKeys.get(ctx) ?? "", custtype: "P", tr_type: trType, "content-type": "utf-8" },
    body: { input: { tr_id: paper && ch.paperTrId ? ch.paperTrId : ch.trId, tr_key: key } },
  });
}

function parse(text: string, memo: Record<string, unknown>): RtParseResult {
  if (text.startsWith("0|") || text.startsWith("1|")) {
    const [enc, trId, count, raw] = text.split("|", 4) as [string, string, string, string];
    const ch = BY_TR.get(trId);
    if (!ch || raw === undefined) return {};
    let data = raw;
    if (enc === "1") {
      const k = memo[`aes:${trId}`] as { key: string; iv: string } | undefined;
      if (!k) return { error: { message: `kis: an encrypted ${trId} message came before its key`, channel: ch.name } };
      try { data = decrypt(k.key, k.iv, raw); } catch { return { error: { message: `kis: a ${trId} message did not decrypt`, channel: ch.name } }; }
    }
    const vals = data.split("^");
    const n = Math.max(Number(count) || 1, 1);
    const per = Math.floor(vals.length / n);
    const events: RtParsed[] = [];
    for (let i = 0; i < n; i++) {
      const row = vals.slice(i * per, (i + 1) * per);
      const fields: Record<string, unknown> = {};
      ch.cols.forEach((c, j) => { if (row[j] !== undefined) fields[c] = row[j]; });
      events.push({ channel: ch.name, key: ch.fills ? "*" : String(row[0] ?? ""), fields });
    }
    return { events };
  }
  let m: { header?: { tr_id?: string; tr_key?: string }; body?: { rt_cd?: string; msg_cd?: string; msg1?: string; output?: { iv?: string; key?: string } } };
  try { m = JSON.parse(text) as typeof m; } catch { return {}; }
  if (m.header?.tr_id === "PINGPONG") return { reply: [text] };
  const out = m.body?.output;
  if (m.header?.tr_id && typeof out?.key === "string" && typeof out.iv === "string") memo[`aes:${m.header.tr_id}`] = { key: out.key, iv: out.iv };
  if (m.body?.rt_cd !== undefined && m.body.rt_cd !== "0") {
    const ch = BY_TR.get(String(m.header?.tr_id ?? ""));
    return { error: { message: `kis ${m.body.msg_cd ?? ""}: ${m.body.msg1 ?? ""}`.trim(), ...(ch ? { channel: ch.name } : {}), ...(m.header?.tr_key && !ch?.fills ? { key: m.header.tr_key } : {}) } };
  }
  return {};
}

export const kisRealtime: RealtimeAdapter = {
  channels: Object.entries(CHANNELS).map(([name, c]) => ({ name, description: c.description, keys: c.keys, ...(c.fills ? { account: true, keyless: true } : {}) })),
  limits: { sessions: 1, perSession: 41 },
  notes: "The official KIS realtime address is unencrypted ws://, so the approval key travels in plain text; this is the KIS rule. Registrations per app key: 41 in total.",
  group: () => "ws",
  async endpoint(_channel, ctx) {
    approvalKeys.set(ctx, await approvalKey(ctx));
    return { url: ctx.profileHost === "paper" ? "ws://ops.koreainvestment.com:31000" : "ws://ops.koreainvestment.com:21000" };
  },
  subscribe: (add, _all, ctx) => add.map((p) => message(ctx, "1", p)),
  unsubscribe: (remove, _rest, ctx) => remove.map((p) => message(ctx, "2", p)),
  parse,
};
