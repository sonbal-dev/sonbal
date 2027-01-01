// law_search looks for the words in the names of laws: a question put to it finds nothing, and the provider only says 0.
// law_articles: the provider's search by meaning is some two months behind, so an article of a law changed since then is
// read again as it is in force today. law_get: target law gives the newest text, in force or not; eflaw by ID gives today's.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj, bad, tool } from "../src/connectors/helpers.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { ownTools } from "../src/connectors/topics.js";

type Rec = Record<string, unknown>;
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).map(obj);
const day = (v: unknown): string => String(v ?? "").slice(0, 8);
const isDay = (v: string): boolean => /^\d{8}$/.test(v);
const koreaToday = (): string => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10).replace(/-/g, "");
const REREAD_MAX = 10;
/** The law of that very name or short name: the provider sorts by the alphabet, and 상법 stands behind every 보상법 and 배상법. */
const called = (laws: Rec[], name: string): Rec | undefined => laws.find((x) => tight(x.법령명한글) === tight(name)) ?? laws.find((x) => tight(x.법령약칭명) === tight(name));
/** Where a law speaks of filing something, the papers, the office and the fee stand in a guide, not in the article. */
const inPractice = (r: Envelope): string[] => (/신청|신고|제출|첨부|청구/.test(JSON.stringify(r.data ?? ""))
  ? ["The article says what the law asks for, not how it is done. Which papers to attach, where to file and what it costs: read_url({url: \"https://www.easylaw.go.kr/CSP/csp4/search/getSearchDetail.do?category=lifeLaw&keyword=<one word, e.g. 임차권등기명령>\", images: \"none\"}) lists the government's guides; read the one that fits. Do not fill the papers in from memory."] : []);
const byName = (name: string, ctx: ConnectorContext): Promise<Envelope> => ctx.get("law", "/DRF/lawSearch.do", { params: { target: "law", query: name, display: "100" } });
const tight = (v: unknown): string => String(v ?? "").replace(/[\s·ㆍ]/g, "");
const said = (r: Envelope): unknown[] => (Array.isArray(r.hints) ? r.hints : []);

/**
 * What belongs to one article and is not in it: what find says of its subject, and the supplementary rules. The pension's
 * ages were told as the article has them (60, early 55); a supplementary rule adds five years for anyone born since 1969.
 */
function besideArticle(r: Envelope, ctx: ConnectorContext): string[] {
  const text = obj(obj(r.data).법령), units = [obj(text.조문).조문단위].flat().map(obj), title = plain(units.find((x) => x.조문여부 === "조문")?.조문제목), name = plain(obj(text.기본정보).법령명_한글);
  if (name === "" || title === "") return [];
  return [
    ...ownTools(`${name} ${title}`, (id) => ctx.usable(id)).slice(0, 1),
    `Only this article. For whom and since when it holds, and ages or amounts that differ by birth year or date, stand in the supplementary rules (부칙): read_url({url: "https://www.law.go.kr/법령/${name.replace(/\s/g, "")}", search: "적용례"}).`,
  ];
}

/** An article's own words: the provider splits it into 항 (paragraphs), 호 (items) and 목 (sub-items). */
export function articleText(a: Rec): string {
  const parts: string[] = [], say = (v: unknown): void => { const t = [v].flat(3).join("\n").trim(); if (t !== "") parts.push(t); };
  say(a.조문내용);
  for (const p of list(a.항)) {
    say(p.항내용);
    for (const i of list(p.호)) { say(i.호내용); for (const m of list(i.목)) say(m.목내용); }
  }
  return parts.join("\n");
}

/** Puts today's text into the rows whose law has changed since the search last read it; what to tell about it. */
async function inForce(rows: Rec[], ctx: ConnectorContext): Promise<string[]> {
  const ids = [...new Set(rows.map((r) => String(r.법령ID ?? "")).filter((x) => x !== ""))];
  const gone = new Set<string>();
  const since = new Map(await Promise.all(ids.map(async (id): Promise<[string, string]> => {
    const r = await ctx.get("law", "/DRF/lawSearch.do", { params: { target: "eflaw", nw: "3", LID: id, display: "3" } });
    if (r.ok && String(obj(obj(r.data).LawSearch).totalCnt ?? "") === "0") gone.add(id);
    return [id, r.ok ? day(list(obj(obj(r.data).LawSearch).law).find((x) => String(x.법령ID) === id)?.시행일자) : ""];
  })));
  const old = rows.filter((r) => { const now = since.get(String(r.법령ID ?? "")) ?? ""; return isDay(now) && isDay(day(r.시행일자)) && now > day(r.시행일자); });
  const left = new Set(old.slice(REREAD_MAX));
  let changed = 0;
  await Promise.all(old.slice(0, REREAD_MAX).map(async (row) => {
    const no = Number(row.조문번호), sub = Number(row.조문가지번호 ?? 0);
    const r = await ctx.get("law", "/DRF/lawService.do", { params: { target: "eflaw", ID: String(row.법령ID), JO: `${String(no).padStart(4, "0")}${String(sub).padStart(2, "0")}` } });
    const law = obj(obj(r.data).법령), a = list(obj(law.조문).조문단위).find((x) => x.조문여부 === "조문" && Number(x.조문번호) === no && Number(x.조문가지번호 ?? 0) === sub);
    const text = r.ok && a !== undefined ? articleText(a) : "";
    if (text === "") { left.add(row); return; }
    if (text.replace(/\s|<[^>]*>/g, "") !== String(row.조문내용).replace(/\s|<[^>]*>/g, "")) changed++;
    row.조문내용 = text;
    row.시행일자 = day(obj(law.기본정보).시행일자) || since.get(String(row.법령ID))!;
    if (a!.조문제목 !== undefined) row.조문제목 = a!.조문제목;
  }));
  const unread = [...new Set([...left].map((r) => `${String(r.법령명)} 제${Number(r.조문번호)}조${Number(r.조문가지번호 ?? 0) > 0 ? `의${Number(r.조문가지번호)}` : ""}`))];
  const repealed = [...new Set(rows.filter((r) => gone.has(String(r.법령ID ?? ""))).map((r) => String(r.법령명)))];
  return [
    ...(repealed.length > 0 ? [`Not in the list of laws in force any more (repealed or replaced), so do not answer from it: ${repealed.join(", ")}.`] : []),
    ...(old.length > left.size ? [`${old.length - left.size} articles are of laws amended since the provider's search last read them: read again as in force today (시행일자 is the law's own)${changed > 0 ? `; ${changed} of them had other words` : ""}.`] : []),
    ...(unread.length > 0 ? [`The law has been amended since the text shown here: ${unread.join(", ")}. Read it as it is today with law_get({id: "<법령ID>", article: "<4 digits of 조 + 2 of 의>"}) before you rely on it.`] : []),
  ];
}

/** An article's number as people and models write it (제26조, 26, 6의3, 000026) in the provider's six digits; 제0조 is none. */
export function articleNo(given: string): string {
  const v = given.replace(/\s/g, ""), six = /^(\d{4})(\d{2})$/.exec(v);
  if (six !== null) return six[1] === "0000" ? `00${six[2]}00` : v;
  const m = /^제?(\d{1,4})조?(?:의(\d{1,2}))?$/.exec(v);
  return m === null ? v : `${m[1]!.padStart(4, "0")}${(m[2] ?? "0").padStart(2, "0")}`;
}

// ---- The tables of a law (별표) ----

const TABLES_SHOWN = 100, TABLE_HINTS = 4;
const TABLES: Record<string, InputField> = {
  law: { type: "string", description: "The law's or notice's name; amounts are mostly in its 시행령 or 시행규칙: 도로교통법 시행령, 소비자분쟁해결기준" },
  query: { type: "string", description: "Words of the table's title in Korean, one or two: 범칙금액, 과태료, 운전면허 취소. Give law, query or both." },
  number: { type: "string", description: "The table's number as an article names it: 10 for 별표 10, 5의2 for 별표 5의2 (with law)" },
};
const plain = (v: unknown): string => String(v ?? "").replace(/<\/?strong[^>]*>/g, "").trim();
/** "000502" as a law writes it: 5의2. The only table of a law has no number. */
const tableNo = (v: unknown): string => { const m = /^(\d{4})(\d{2})$/.exec(String(v ?? "")); return m === null || Number(m[1]) === 0 ? "" : `${Number(m[1])}${Number(m[2]) > 0 ? `의${Number(m[2])}` : ""}`; };

/** The address of a table's file; nothing when it has none. */
const fileAt = (name: "file_url" | "pdf_url", path: unknown): { file_url?: string; pdf_url?: string } => (typeof path === "string" && path.trim() !== "" ? { [name]: `https://www.law.go.kr${path.trim()}` } : {});

async function tables(a: Rec, ctx: ConnectorContext): Promise<Envelope> {
  const name = String(a.law ?? "").trim(), words = String(a.query ?? "").trim(), no = String(a.number ?? "").replace(/별표|제|호|\s/g, "");
  if (name === "" && words === "") return { ...bad("law or query is needed; nothing was sent"), next_steps: ['Call law_tables({law: "도로교통법 시행령"}) for every table of a law, or law_tables({query: "범칙금액"}) for tables by title.'] };
  let got = await ctx.get("law", "/DRF/lawSearch.do", { params: { target: "licbyl", knd: "1", search: name === "" ? "1" : "2", query: name === "" ? words : name, display: String(TABLES_SHOWN) } });
  if (!got.ok) return got;
  let found = obj(obj(got.data).licBylSearch);
  // A ministry's notice (고시, 훈령, 예규) is no law: its tables are in a list of their own, under the notice's name.
  if (list(found.licbyl).length === 0) {
    const notice = await ctx.get("law", "/DRF/lawSearch.do", { params: { target: "admbyl", knd: "1", search: "2", query: name === "" ? words : name, display: String(TABLES_SHOWN) } });
    if (!notice.ok) return notice;
    const n = obj(obj(notice.data).admRulBylSearch);
    if (list(n.admrulbyl).length > 0) { got = notice; found = { totalCnt: n.totalCnt, licbyl: n.admrulbyl }; }
  }
  const all = list(found.licbyl).map((x) => ({
    law: plain(x.관련법령명 ?? x.관련행정규칙명), number: tableNo(x.별표번호), title: plain(x.별표명),
    ...fileAt("file_url", x.별표서식파일링크), ...fileAt("pdf_url", x.별표서식PDF파일링크),
  })).filter((x) => !/^삭제/.test(x.title));
  const total = Number(found.totalCnt ?? all.length);
  // A law's name finds the laws under it too (주민등록법: its 시행령 and 시행규칙); a number means one law's.
  const own = all.filter((x) => tight(x.law) === tight(name)), numbered = no === "" ? all : (own.length > 0 ? own : all).filter((x) => x.number === no);
  const having = (x: { title: string }): number => words.split(/\s+/).filter((w) => tight(x.title).includes(tight(w))).length;
  const best = name === "" || words === "" ? 0 : Math.max(0, ...numbered.map(having));
  const rows = (best > 0 ? numbered.filter((x) => having(x) === best) : numbered).sort((x, y) => x.law.localeCompare(y.law, "ko") || parseFloat(x.number.replace("의", ".0") || "0") - parseFloat(y.number.replace("의", ".0") || "0"));
  const hints = rows.length === 0
    ? [`No table (별표) found${no === "" ? "" : ` with number ${no}`}. ${name !== "" ? `Amounts are mostly in the tables of "${name.replace(/\s*시행(?:령|규칙)$/, "")} 시행령" or "… 시행규칙": call law_tables with that law.` : "Use one word of the title (범칙금액, 과태료, 취소), or give law."}`]
    : [`These are titles only. The amounts stand in the file: read_url({url: "${rows[0]!.file_url}"})${rows.length > 1 ? ", or the file_url of the row that fits better" : ""}.`,
      ...(words !== "" && name !== "" && best === 0 ? [`No title has "${words}": every table of the law is listed.`] : []), ...(best > 0 && rows.length < numbered.length && best < words.split(/\s+/).length ? [`No title has all of "${words}": these have ${best} of the words; ${numbered.length - rows.length} other tables of the law are not listed: call again without query for all.`] : []),
      ...(total > TABLES_SHOWN ? [`${total} tables fit; the first ${TABLES_SHOWN} are listed: give law for one law's.`] : [])];
  return { ...got, data: rows, hints };
}

/** The tables the articles point to ("별표 10의 금액"), of the article's own law; the amounts are there and not in the text. */
export function tablesNamed(rows: Rec[], query: string): string[] {
  const calls = new Set<string>();
  for (const r of rows.slice(0, 6)) for (const m of String(r.조문내용 ?? "").matchAll(/(」\s*)?별표\s*(\d+(?:의\s*\d+)?)/g)) {
    if (m[1] === undefined) calls.add(`law_tables({law: "${String(r.법령명)}", number: "${m[2]!.replace(/\s/g, "")}"}) for 제${Number(r.조문번호)}조`);
  }
  const base = String(rows[0]?.법령명 ?? "").replace(/\s*시행(?:령|규칙)$/, "");
  if (calls.size === 0 && base !== "" && /과태료|범칙금|벌점|과징금/.test(query)) calls.add(`law_tables({law: "${base}", query: "${/과태료|범칙금|벌점|과징금/.exec(query)![0]}"})`);
  return calls.size === 0 ? [] : [`An article gives the limit; the amounts case by case stand in the law's tables (별표): ${[...calls].slice(0, TABLE_HINTS).join("; ")}.`];
}

/** "도시정비법 제39조": the search is by meaning and answered with articles of other laws. The site reads the very article by its address, short names too. */
function thatArticle(query: string, rows: ReadonlyArray<Record<string, unknown>>): string[] {
  const m = /([가-힣ㆍ·\s]*(?:법률|법령|법|시행령|시행규칙|규칙|규정))\s*(?:제\s*)?(\d+)\s*조(?:\s*의\s*(\d+))?/.exec(query); if (m === null) return [];
  // Words before the name ("세입자 주택임대차보호법 제6조") are taken off by the name of a law that was found.
  const said = m[1]!.replace(/\s/g, ""), found = rows.map((r) => String(r.법령명 ?? "").replace(/\s/g, "")).filter((x) => x !== "" && said.endsWith(x)).sort((x, y) => y.length - x.length)[0], name = found ?? said; if (name.length < 3) return [];
  const no = `제${Number(m[2])}조${m[3] !== undefined ? `의${Number(m[3])}` : ""}`;
  const has = rows.some((r) => String(r.법령명 ?? "").replace(/\s/g, "") === name && Number(r.조문번호) === Number(m[2]) && Number(r.조문가지번호 ?? 0) === Number(m[3] ?? 0));
  return [`${has ? "" : `${name} ${no} is NOT among these: they are articles near in meaning, of other laws too. `}The very article, as in force today: read_url({url: "https://www.law.go.kr/법령/${name}/${no}"})`];
}

export const law: ConnectorModule = {
  // Its two fixed addresses answer 404 now and then for some seconds (민법 and 소득세법, 12 times in two days; 167 calls right after had none).
  // Something not found is an answer of 200 there, so a 404 is never "no such law": asked once more after a moment.
  async retryHint(prepared, res) {
    if (res.status !== 404 || !/^\/DRF\/law(?:Search|Service)\.do$/.test(prepared.path)) return false;
    await new Promise((r) => setTimeout(r, 800));
    return true;
  },
  softError: (_data, res) => (res.status === 404 ? { cause: "upstream_error", message: "law.go.kr answered 404 twice. It does so for some seconds at times; it does not mean that there is no such law. Call again in a minute, or read_url({url: \"https://www.law.go.kr/법령/<name>/제N조\"})" } : undefined),
  tools: {
    tables: tool(TABLES, "The tables attached to Korean laws and ministries' notices (별표), such as the refund rules by trade in 소비자분쟁해결기준: fines and penalty points by offence (범칙금, 과태료, 벌점), fees, standards, rates. Lists them by law or by words of the title, each with file_url to read with read_url. Use it when an article says 별표, or when the question is how much a fine is.", tables),
  },
  around: {
    articles: async (run, args, ctx) => {
      const r = await run(args);
      if (!r.ok || !Array.isArray(r.data)) return r;
      const rows = r.data.map((x) => ({ ...obj(x) })), query = String(args.query ?? "");
      // What find would have said of the question (a tax on top of the tax): many come here without having asked it.
      const hints = [...thatArticle(query, rows), ...await inForce(rows, ctx), ...ownTools(query, (id) => ctx.usable(id)).slice(0, 1), ...tablesNamed(rows, query), ...inPractice(r)];
      return { ...r, data: rows, ...(hints.length > 0 ? { hints: [...said(r), ...hints] } : {}) };
    },
    get: async (run, raw, ctx) => {
      const given: Record<string, unknown> = raw.article === undefined ? { ...raw } : { ...raw, article: articleNo(String(raw.article)) };
      const asked = String(given.id ?? "").trim();
      // By a name eflaw answers with an error 500; the law found by its name is read as in force today below, which is the same.
      if (given.target === "eflaw" && given.mst === undefined && /[가-힣]/.test(asked)) given.target = "law";
      const statute = String(given.target ?? "law") === "law";
      let args = given;
      if (statute && /[가-힣]/.test(asked)) {
        const found = await byName(asked, ctx);
        if (!found.ok) return found;
        let laws = list(obj(obj(found.data).LawSearch).law);
        const own = called(laws, asked), act = asked.replace(/\s*시행(?:령|규칙)$/, "");
        // A law without a rule or decree of its own (주택임대차보호법 시행규칙): what there is under that law.
        if (laws.length === 0 && act !== asked && act !== "") { const near = await byName(act, ctx); if (near.ok) laws = list(obj(obj(near.data).LawSearch).law); }
        if (own === undefined) return { ...bad(`no law in force is called "${asked}"`), next_steps: laws.length > 0 ? [`Call law_get again with one of these as id: ${[...laws].sort((x, y) => String(x.법령명한글).length - String(y.법령명한글).length).slice(0, 8).map((x) => `${String(x.법령명한글)} (${String(x.법령ID)})`).join(", ")}.`] : [`law_articles({query: "${asked.replace(/"/g, "'")}"}) searches the articles of all laws by meaning.`] };
        args = { ...given, id: String(own.법령ID) };
      }
      if (statute && args.id !== undefined && args.mst === undefined) {
        const now = await run({ ...args, target: "eflaw" });
        if (!now.ok || obj(obj(now.data).법령).기본정보 !== undefined) { const how = now.ok && args.article !== undefined ? [...besideArticle(now, ctx), ...inPractice(now)] : []; return how.length > 0 ? { ...now, hints: [...said(now), ...how] } : now; }
      }
      const r = await run(args), from = day(obj(obj(obj(r.data).법령).기본정보).시행일자);
      if (!statute || !r.ok || !isDay(from) || from <= koreaToday()) return r;
      return { ...r, hints: [...said(r), `This text is not in force yet: it is from ${from} on. ${args.id !== undefined ? "The law has no text in force today." : "For today's text call law_get with id (법령ID) and without mst."}`] };
    },
    search: async (run, args, ctx) => {
      let r = await run(args);
      const query = String(args.query ?? "").trim();
      let laws = list(obj(obj(r.data).LawSearch).law);
      const statutes = String(args.target ?? "law") === "law" && String(args.search ?? "1") === "1" && Number(args.page ?? 1) === 1;
      if (r.ok && statutes && called(laws, query) === undefined && Number(obj(obj(r.data).LawSearch).totalCnt ?? 0) > laws.length) {
        const more = await byName(query, ctx), own = more.ok ? called(list(obj(obj(more.data).LawSearch).law), query) : undefined;
        if (own !== undefined) { laws = [own, ...laws]; r = { ...r, data: { ...obj(r.data), LawSearch: { ...obj(obj(r.data).LawSearch), law: laws } } }; }
      }
      // By the alphabet 난민법 stands before 민법, and 군형법 before 형법: the law of that very name is the first.
      const very = r.ok && statutes ? called(laws, query) : undefined;
      if (very !== undefined && laws[0] !== very) { laws = [very, ...laws.filter((x) => x !== very)]; r = { ...r, data: { ...obj(r.data), LawSearch: { ...obj(obj(r.data).LawSearch), law: laws } } }; }
      if (r.ok && laws.length > 0 && query !== "" && query !== "*" && ["law", "eflaw"].includes(String(args.target ?? "law"))) {
        const name = String((called(laws, query) ?? laws[0]!).법령명한글 ?? "").replace(/<[^>]*>/g, "");
        return { ...r, hints: [...said(r), `These are laws, not their text: do not answer from memory. law_articles({query: "${name} <what is asked>"}) finds the article; read_url({url: "https://www.law.go.kr/법령/${name.replace(/\s/g, "")}", search: "<a word of it>"}) searches the whole law.`,
          // The amounts of a decree or a rule are mostly in no article: a model read four of them for a fine that stands in a table.
          ...(/시행(?:령|규칙)$/.test(name) ? [`Amounts, rates and fines of a decree stand in its tables (별표), not in the articles: law_tables({law: "${name}"}) lists them with the files to read.`] : [])] };
      }
      // A notice's amounts and periods stand in its tables; its text says only "별표와 같다".
      if (r.ok && String(args.target) === "admrul") {
        const found = list(obj(obj(r.data).AdmRulSearch).admrul), name = plain((found.find((x) => tight(plain(x.행정규칙명)) === tight(query)) ?? found[0])?.행정규칙명);
        return name === "" ? r : { ...r, hints: [...said(r), `What a notice sets (amounts, periods, refunds) mostly stands in its tables (별표): law_tables({law: "${name}"}) lists them with the files to read.`] };
      }
      if (!r.ok || String(obj(obj(r.data).LawSearch).totalCnt ?? "") !== "0" || query === "" || query === "*") return r;
      const names = String(args.search ?? "1") === "1";
      return { ...r, hints: [...ownTools(query, (id) => ctx.usable(id)), `No ${names ? "name of a law has" : "law has"} "${query}". What the law says about it: law_articles({query: "${query.replace(/"/g, "'")}"}) searches the articles by meaning.`] };
    },
  },
};
