// rone_tables: the provider lists its 770 tables and cannot search them, so their names are searched here.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { toldIfEnded } from "../src/connectors/ended.js";
import type { Envelope } from "../src/core/types.js";
import { asObject as obj } from "../src/connectors/helpers.js";

const tight = (s: unknown): string => String(s ?? "").replace(/[\s·_()]/g, "").toLowerCase();

/** Read on 2026-12-30: 수원시 is the sum of its four 구, and 화성시 fell from 57 % to 44 % in the month it got 구 (2026-02). */
const OWN = "관할시군구내 is a buyer living in the same 구 where the 시 has 구 (수원, 성남, 용인, 고양, 화성 since 2026-02...): one from another 구 of that 시 counts as 관할시도내, also in the row of the whole 시. So the share from outside is not to be compared with a 시 without 구, nor 화성시 with its months before 2026-02; 관할시도외 can be";

const PROVINCE: Record<string, string> = { 충청북도: "충북", 충청남도: "충남", 전라북도: "전북", 전라남도: "전남", 경상북도: "경북", 경상남도: "경남" };
const short = (w: string): string => PROVINCE[w] ?? w.replace(/(?:특별시|광역시|특별자치시|특별자치도)$/, "").replace(/^(경기|강원|제주)도$/, "$1");
/**
 * A region of a table by its name. Tables of prices have regions as 분류 (class), those of buyers and trades by kind as 그룹 (group), and their
 * numbers differ from table to table: Sonnet needed eight calls for 흥덕구, as a group's number given as class answers "no data".
 */
async function regionIn(ctx: ConnectorContext, table: string, said: string): Promise<{ group?: string; class?: string } | Envelope> {
  const env = await ctx.get("rone", "/r-one/openapi/SttsApiTblItm.do", { params: { Type: "json", STATBL_ID: table, pIndex: "1", pSize: "1000" } });
  const list = obj(env.data).SttsApiTblItm, rows = env.ok && Array.isArray(list) ? obj(list[1]).row : undefined;
  if (!Array.isArray(rows)) return env.ok ? { ...env, ok: false, cause: "bad_request", data: undefined, error: `R-ONE has no table ${table}.`, next_steps: ["rone_tables({\"name\": \"<words of its name>\"}) gives the id."] } as Envelope : env;
  const words = said.trim().split(/[\s>]+/).map(short), places = rows.map(obj).filter((x) => x.ITM_TAG === "그룹" || x.ITM_TAG === "분류").map((x) => ({ tag: String(x.ITM_TAG), id: String(x.ITM_ID), full: String(x.ITM_FULLNM ?? x.ITM_NM ?? ""), at: String(x.ITM_FULLNM ?? x.ITM_NM ?? "").split(">") }));
  const fits = (same: (part: string, word: string) => boolean): typeof places => places.filter((p) => { let i = 0; for (const part of p.at) if (i < words.length && same(part, words[i]!)) i++; return i === words.length && same(p.at.at(-1)!, words.at(-1)!); });
  const exact = fits((part, word) => part === word || (part === "전남광주" && (word === "광주" || word === "전남"))), near = exact.length > 0 ? exact : fits((part, word) => part.startsWith(word) && part.length <= word.length + 1);
  // 광주 is one with 전남 since 2026-07: its 서구 is "전남광주>서구", and the city before "전남광주>(구)광주".
  // 상권 carry two names, "홍대/합정": one of them is enough.
  const old = near.length > 0 ? near : fits((part, word) => part.replace(/^\(구\)/, "") === word), found = old.length > 0 ? old : fits((part, word) => part === word || part.split(/[/·,]/).includes(word)), alike = places.filter((p) => p.at.at(-1)!.includes(words.at(-1)!));
  if (found.length === 1) return found[0]!.tag === "그룹" ? { group: found[0]!.id } : { class: found[0]!.id };
  return { ok: false, cause: "bad_request", error: found.length === 0 ? `the table ${table} has no region "${said}".` : `"${said}" is ${found.length} regions of the table ${table}.`,
    next_steps: [found.length === 0 ? `Its regions: rone_items({"table": "${table}"}); ${(alike.length > 0 ? alike : places.filter((p) => p.at.length === 1)).slice(0, 20).map((p) => p.full).join(", ")}` : `Say which: ${found.slice(0, 12).map((p) => `region: "${p.at.join(" ")}"`).join(" or ")}.`] } as Envelope;
}

export const rone: ConnectorModule = {
  around: {
    data: async (run, given, ctx) => {
      const { region, ...rest } = given; let args = rest;
      if (typeof region === "string" && region.trim() !== "") { const at = await regionIn(ctx, String(given.table ?? ""), region); if ("ok" in at) return at; args = { ...rest, ...at }; }
      const all = await run(args), rows = Array.isArray(all.data) ? all.data.map(obj) : [];
      const r = given.start === undefined || rows.length === 0 || rows.length >= Number(given.rows ?? 1000) ? all
        : toldIfEnded(all, { periods: rows.map((x) => x.WRTTIME_IDTFR_ID), cycle: given.cycle, end: given.end, now: ctx.now(), next: "The table that goes on has another id: rone_tables({name: \"<a word of its name>\"})." });
      return r.ok && Array.isArray(r.data) && r.data.some((x) => /^관할시군구\s*내/.test(String(obj(x).CLS_NM ?? ""))) ? { ...r, note: [r.note, OWN].filter(Boolean).join("; ") } : r;
    },
    tables: async (run, args) => {
      const { name, ...rest } = args, words = String(name ?? "").split(/\s+/).map(tight).filter((w) => w !== "");
      const r = await run(rest);
      if (words.length === 0 || !r.ok || !Array.isArray(r.data)) return r;
      const rows = r.data as unknown[], has = rows.map((x) => { const n = tight(obj(x).STATBL_NM); return words.filter((w) => n.includes(w)).length; });
      const best = Math.max(0, ...has);
      const { note: _n, ...env } = r;
      return best === 0
        ? { ...env, data: [], hints: [`No table's name has "${String(name)}". Use one shorter word of it (매매, 전세, 월세, 거래현황, 지가, 공실률), or leave name out for all ${rows.length}.`] }
        : { ...env, data: rows.filter((_, i) => has[i] === best), note: `${has.filter((n) => n === best).length} of ${rows.length} tables have ${best === words.length ? `"${String(name)}"` : `${best} of the ${words.length} words of "${String(name)}"`} in their names` };
    },
  },
};
