// law_search: a range of dates and the kind of law, sent only when given.
import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("law_search narrows by the date of promulgation, of coming into force, and by acts only", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: { LawSearch: { totalCnt: "0" } } }) });
  const search = async (args: Record<string, unknown>) => {
    const env = await core.registry.get("law")!.module.tools!.search!.handler(args, core.pipeline.context("law", undefined, GET));
    return { env, q: Object.fromEntries(core.requests.at(-1)!.url.searchParams), asked: core.requests.length };
  };
  const plain = await search({ query: "주택" });
  expect(plain.env.ok, String(plain.env.error)).toBe(true);
  for (const k of ["ancYd", "efYd", "knd"]) expect(plain.q).not.toHaveProperty(k);
  expect((await search({ query: "*", promulgated: "20261101~20261130", level: "A0002" })).q).toMatchObject({ query: "*", ancYd: "20261101~20261130", knd: "A0002", target: "law" });
  expect((await search({ query: "*", target: "eflaw", in_force_from: "20270101~20270131" })).q).toMatchObject({ target: "eflaw", efYd: "20270101~20270131" });
  expect((await search({ query: "*", promulgated: "2026-11" })).env).toMatchObject({ ok: false, cause: "bad_request" });
});

it("law_search that finds no law names the search by meaning and the topic's own source", async () => {
  let total = "0";
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: { LawSearch: { totalCnt: total } } }) });
  const search = (args: Record<string, unknown>) => core.registry.get("law")!.module.tools!.search!.handler(args, core.pipeline.context("law", undefined, GET));
  const none = String((await search({ query: "근로장려금" })).hints);
  expect(none).toContain('law_articles({query: "근로장려금"})');
  expect(none).toContain("nts.go.kr");
  expect((await search({ query: "*" })).hints).toBeUndefined();
  total = "3";
  expect((await search({ query: "주택임대차 보호" })).hints).toBeUndefined();
});

it("law_articles gives an amended law's articles as they are in force today, and names those it could not read", async () => {
  const row = (id: string, no: string, date: string) => ({ 법령명: `법${id}`, 법령ID: id, 조문번호: no, 조문가지번호: "00", 조문제목: "옛 제목", 조문내용: `제${Number(no)}조(옛 제목) 옛 글`, 시행일자: `${date}121000` });
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => {
    const p = q.url.searchParams, id = p.get("ID") ?? p.get("LID");
    if (p.get("target") === "aiSearch") return { status: 200, json: { aiSearch: { 법령조문: [row("001", "0101", "20261008"), row("002", "0005", "20260101"), row("001", "0007", "20261008")] } } };
    if (q.url.pathname.endsWith("lawSearch.do")) return { status: 200, json: { LawSearch: { law: [{ 법령ID: id, 시행일자: id === "001" ? "20261210" : "20260101" }] } } };
    if (p.get("JO") === "000700") return { status: 200, json: {} };
    return { status: 200, json: { 법령: { 기본정보: { 시행일자: "20261210" }, 조문: { 조문단위: [{ 조문번호: "101", 조문여부: "전문", 조문내용: "제11장" }, { 조문번호: "101", 조문여부: "조문", 조문제목: "새 제목", 조문내용: "제101조(새 제목)", 항: [{ 항내용: "① 새 글", 호: { 호내용: "1. 하나", 목: [{ 목내용: "가. 둘" }] } }] }] } } } };
  } });
  const r = await core.registry.get("law")!.module.tools!.articles!.handler({ query: "감독 기관" }, core.pipeline.context("law", undefined, GET));
  const rows = r.data as Record<string, unknown>[];
  expect(rows[0]).toMatchObject({ 조문제목: "새 제목", 조문내용: "제101조(새 제목)\n① 새 글\n1. 하나\n가. 둘", 시행일자: "20261210" });
  expect(rows[1]).toMatchObject({ 조문내용: "제5조(옛 제목) 옛 글" });
  expect(String(r.hints)).toMatch(/1 articles are of laws amended.*1 of them had other words/);
  expect(String(r.hints)).toContain("법001 제7조");
  // The next search asks only its own question again: what is in force was asked a moment ago.
  const sent = core.requests.length;
  await core.registry.get("law")!.module.tools!.articles!.handler({ query: "감독관" }, core.pipeline.context("law", undefined, GET));
  expect(core.requests.slice(sent).filter((q) => q.url.pathname.endsWith("lawSearch.do") && q.url.searchParams.get("target") !== "aiSearch")).toHaveLength(0);
});

it("law_articles gives every article whole, however far down and however long: one sentence left out can turn what a law says", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ 법령명: "세법", 법령ID: "001", 조문번호: String(i + 1).padStart(4, "0"), 조문가지번호: "00", 조문제목: "t", 조문내용: `제${i + 1}조(t) ① ${"긴 글 ".repeat(400)}다만, 예외가 있다.`, 시행일자: "20260101" }));
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => ({ status: 200, json: q.url.searchParams.get("target") === "aiSearch" ? { aiSearch: { 법령조문: rows } } : { LawSearch: { law: [{ 법령ID: "001", 시행일자: "20260101" }] } } }) });
  const r = await core.registry.get("law")!.module.tools!.articles!.handler({ query: "월세 공제 한도" }, core.pipeline.context("law", undefined, GET));
  expect((r.data as Array<{ 조문내용: string }>).map((x) => x.조문내용)).toEqual(rows.map((x) => x.조문내용));
});

it("law_get takes an article's number as people and models write it", async () => {
  const sent: string[] = [];
  let law = 1000;
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => { sent.push(q.url.searchParams.get("JO") ?? ""); return { status: 200, json: { 법령: { 기본정보: { 시행일자: "20260102" }, 조문: {} } } }; } });
  for (const [given, want] of [["002600", "002600"], ["000026", "002600"], ["26", "002600"], ["제26조", "002600"], ["제6조의3", "000603"], ["6의3", "000603"], ["750조", "075000"]] as const) {
    sent.length = 0; law++;   // another law each time: the same request is answered from the cache
    const r = await core.registry.get("law")!.module.tools!.get!.handler({ id: `00${law}`, article: given }, core.pipeline.context("law", undefined, GET));
    expect(r.ok, `${given} ${String(r.error)}`).toBe(true);
    expect(sent[0], given).toBe(want);
  }
});

it("law_articles says what else belongs to the answer, as find does: an AI that comes straight here has not seen it", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => (q.url.searchParams.get("target") === "aiSearch"
    ? { status: 200, json: { aiSearch: { 법령조문: [{ 법령명: "지방세법", 법령ID: "001", 조문번호: "0127", 조문가지번호: "00", 조문내용: "제127조(과세표준과 세율)", 시행일자: "20260101" }] } } }
    : { status: 200, json: { LawSearch: { law: [{ 법령ID: "001", 시행일자: "20260101" }] } } }) });
  const ask = async (query: string) => String((await core.registry.get("law")!.module.tools!.articles!.handler({ query }, core.pipeline.context("law", undefined, GET))).hints);
  expect(await ask("지방세법 자동차세 세율 배기량")).toContain("지방교육세 on top (30%)");
  expect(await ask("주차장 설치 기준")).not.toContain("지방교육세");
});

it("law_get by ID gives the text in force today, and says so when a text is not in force yet", async () => {
  const text = (d: string) => ({ status: 200, json: { 법령: { 기본정보: { 시행일자: d } } } });
  let current = true;
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => (q.url.searchParams.get("target") === "eflaw" ? (current ? text("20261210") : { status: 200, json: {} }) : text("29990610")) });
  const get = (args: Record<string, unknown>) => core.registry.get("law")!.module.tools!.get!.handler(args, core.pipeline.context("law", undefined, GET));
  const today = await get({ id: "001872", article: "010100" });
  expect(today.data).toMatchObject({ 법령: { 기본정보: { 시행일자: "20261210" } } });
  expect(today.hints).toBeUndefined();
  expect(String((await get({ mst: "286771" })).hints)).toMatch(/not in force yet: it is from 29990610 on\. For today's text call law_get with id/);
  current = false;
  expect(String((await get({ id: "009999" })).hints)).toContain("no text in force today");
});

it("law_search says first where a question in plain words goes: a model loaded it, read a list of field names and answered from memory", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: {} }) });
  expect(core.registry.get("law")!.module.tools!.search!.description).toMatch(/^Finds laws by name.*law_articles\(\{query: "/);
});

it("law_get of one article says what else belongs to it, by the article's title, and that the supplementary rules are not there", async () => {
  const unit = (title: string) => ({ status: 200, json: { 법령: { 기본정보: { 시행일자: "20261020", 법령명_한글: "국민연금법" }, 조문: { 조문단위: [{ 조문여부: "전문", 조문내용: "제2절 노령연금" }, { 조문여부: "조문", 조문제목: title, 조문내용: `제61조(${title})` }] } } } });
  let title = "노령연금 수급권자";
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => unit(title) });
  const hints = async (args: Record<string, unknown>) => String((await core.registry.get("law")!.module.tools!.get!.handler({ id: "001781", ...args }, core.pipeline.context("law", undefined, GET))).hints);
  expect(await hints({ article: "006100" })).toMatch(/1969 and later.*부칙.*국민연금법", search: "적용례"/s);
  title = "벌칙";
  expect(await hints({ article: "012800" })).toMatch(/^Only this article/);
  expect(await hints({})).not.toContain("Only this article");
});

it("law_tables lists a law's tables by number or by words of the title, and the articles name the tables they point to", async () => {
  const t = (law: string, no: string, title: string) => ({ 관련법령명: law, 별표번호: no, 별표명: title, 별표서식파일링크: `/f?${no}`, 별표서식PDF파일링크: `/p?${no}` });
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => {
    const p = q.url.searchParams;
    if (p.get("target") === "aiSearch") return { status: 200, json: { aiSearch: { 법령조문: [{ 법령명: "도로교통법 시행령", 법령ID: "003395", 조문번호: "0093", 조문가지번호: "00", 조문내용: "제93조 별표 10의 금액, 「다른 법」 별표 3", 시행일자: "20261201" }] } } };
    if (p.get("target") === "eflaw") return { status: 200, json: { LawSearch: { totalCnt: "0" } } };
    return { status: 200, json: { licBylSearch: { totalCnt: "4", licbyl: [t("도로교통법 시행령", "001000", "어린이보호구역에서의 <strong class=\"a\">범칙</strong>금액"), t("도로교통법 시행령", "000502", "지정취소 기준"), t("도로교통법 시행령", "000602", "삭제 <2013.6.28>"), t("도로교통법 시행규칙", "001000", "다른 표")] } } };
  } });
  const call = async (tool: string, args: Record<string, unknown>) => core.registry.get("law")!.module.tools![tool]!.handler(args, core.pipeline.context("law", undefined, GET));
  const ten = await call("tables", { law: "도로교통법시행령", number: "별표 10" });
  expect(ten.data).toMatchObject([{ law: "도로교통법 시행령", number: "10", title: "어린이보호구역에서의 범칙금액", file_url: "https://www.law.go.kr/f?001000" }]);
  expect(String(ten.hints)).toContain('read_url({url: "https://www.law.go.kr/f?001000"})');
  expect(Object.fromEntries(core.requests.at(-1)!.url.searchParams)).toMatchObject({ target: "licbyl", knd: "1", search: "2" });
  expect((await call("tables", { law: "도로교통법", query: "취소" })).data).toMatchObject([{ number: "5의2" }]);
  expect((await call("tables", { law: "도로교통법", query: "없는말" })).data).toHaveLength(3);
  // Of two words only one is in a title: the tables without it are told by their number, not left out in silence.
  const part = await call("tables", { law: "도로교통법", query: "지정취소 없는말" });
  expect(part.data).toHaveLength(1);
  expect(String(part.hints)).toMatch(/2 other tables of the law/);
  expect(String((await call("tables", { law: "도로교통법", number: "77" })).hints)).toContain('"도로교통법 시행령"');
  expect(await call("tables", {})).toMatchObject({ ok: false });
  const hints = String((await call("articles", { query: "스쿨존 범칙금" })).hints);
  expect(hints).toContain('law_tables({law: "도로교통법 시행령", number: "10"}) for 제93조');
  expect(hints).not.toContain('number: "3"');
  expect(hints).toMatch(/Not in the list of laws in force any more.*도로교통법 시행령/);
});

it("law_get takes a statute's name for its ID, and names the laws near it when there is none", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => (q.url.pathname.endsWith("lawSearch.do")
    ? { status: 200, json: { LawSearch: { totalCnt: "2", law: [{ 법령명한글: "근로기준법", 법령ID: "001872", 법령약칭명: "" }, { 법령명한글: "근로기준법 시행령", 법령ID: "003058" }] } } }
    : { status: 200, json: { 법령: { 기본정보: { 시행일자: "20261210" } } } }) });
  const get = (id: string, target?: string) => core.registry.get("law")!.module.tools!.get!.handler({ id, article: "010100", ...(target !== undefined ? { target } : {}) }, core.pipeline.context("law", undefined, GET));
  expect((await get("근로 기준법 시행령")).ok).toBe(true);
  expect(Object.fromEntries(core.requests.at(-1)!.url.searchParams)).toMatchObject({ target: "eflaw", ID: "003058", JO: "010100" });
  core.requests.length = 0;   // by its name eflaw answered 500
  expect((await get("근로기준법", "eflaw")).ok).toBe(true);
  expect(Object.fromEntries(core.requests.at(-1)!.url.searchParams)).toMatchObject({ target: "eflaw", ID: "001872" });
  expect(String((await get("근로법")).next_steps)).toContain("근로기준법 (001872)");
});

it("rone_tables searches the names of the provider's tables", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "rone.default.api_key": "fakeRoneKey123456" }, respond: () => ({ status: 200, json: { SttsApiTbl: [{ head: [{ list_total_count: 3 }, { RESULT: { CODE: "INFO-000", MESSAGE: "ok" } }] }, { row: [{ STATBL_ID: "A", STATBL_NM: "(월) 매매가격지수_아파트" }, { STATBL_ID: "B", STATBL_NM: "(월) 전세가격지수_아파트" }, { STATBL_ID: "C", STATBL_NM: "지가변동률" }] }] } }) });
  const ask = (args: Record<string, unknown>) => core.registry.get("rone")!.module.tools!.tables!.handler(args, core.pipeline.context("rone", undefined, GET));
  expect((await ask({ name: "아파트 매매가격지수" })).data).toMatchObject([{ STATBL_ID: "A" }]);
  expect((await ask({ name: "아파트" })).data).toHaveLength(2);
  expect(await ask({ name: "없는표" })).toMatchObject({ data: [], hints: [expect.stringContaining("all 3")] });
  expect((await ask({})).data).toHaveLength(3);
});

it("law_search with results says they are names, and how to read the text", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: { LawSearch: { totalCnt: "2", law: [{ 법령명한글: "지방세법 시행령", 법령ID: "1" }, { 법령명한글: "지방세법", 법령ID: "2" }] } } }) });
  const search = (args: Record<string, unknown>) => core.registry.get("law")!.module.tools!.search!.handler(args, core.pipeline.context("law", undefined, GET));
  expect(String((await search({ query: "지방세법" })).hints)).toContain('law_articles({query: "지방세법 <what is asked>"})');
  expect((await search({ query: "*" })).hints).toBeUndefined();
});

it("a law whose name stands in many others is found: 상법 behind the 보상법", async () => {
  const others = ["국가배상법", "국가배상법 시행령", "범죄피해자 보상법"].map((n, i) => ({ 법령명한글: n, 법령ID: `9${i}`, 법령약칭명: "" })), own = { 법령명한글: "상법", 법령ID: "001702", 법령약칭명: "" };
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => (q.url.pathname.endsWith("lawSearch.do")
    ? { status: 200, json: { LawSearch: { totalCnt: "4", law: q.url.searchParams.get("display") === "100" ? [...others, own] : others } } }
    : { status: 200, json: { 법령: { 기본정보: { 시행일자: "20260101" } } } }) });
  const tools = core.registry.get("law")!.module.tools!, cx = () => core.pipeline.context("law", undefined, GET);
  const found = await tools.search!.handler({ query: "상법", display: 3 }, cx());
  expect((found.data as { LawSearch: { law: { 법령명한글: string }[] } }).LawSearch.law.map((x) => x.법령명한글)).toEqual(["상법", ...others.map((x) => x.법령명한글)]);
  expect(String(found.hints)).toContain("https://www.law.go.kr/법령/상법");
  await tools.get!.handler({ id: "상법", article: "066200" }, cx());
  expect(core.requests.at(-1)!.url.searchParams.get("ID")).toBe("001702");
});

it("an article about filing something names the guide with the papers; one about nothing to file does not", async () => {
  let text = "임차권등기명령을 신청할 수 있다.";
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: { 법령: { 기본정보: { 시행일자: "20260101" }, 조문: { 조문단위: { 조문내용: text } } } } }) });
  const ask = (article: string) => core.registry.get("law")!.module.tools!.get!.handler({ id: "001248", article }, core.pipeline.context("law", undefined, GET));
  expect(String((await ask("000303")).hints)).toContain("easylaw.go.kr");
  text = "이 법은 주거생활의 안정을 보장함을 목적으로 한다.";
  expect(String((await ask("000100")).hints)).not.toContain("easylaw");
});

it("law_tables finds the tables of a ministry's notice, which are in a list of their own", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeoc" },
    respond: (req) => ({ status: 200, json: req.url.searchParams.get("target") === "admbyl"
      ? { admRulBylSearch: { totalCnt: "1", admrulbyl: { 관련행정규칙명: "<strong class=\"a\">소비자</strong>분쟁해결기준", 별표번호: "000200", 별표명: "품목별 해결기준", 별표서식파일링크: "/LSW/flDownload.do?flSeq=1" } } }
      : { licBylSearch: { totalCnt: "0" } } }) });
  const env = await core.registry.get("law")!.module.tools!.tables!.handler({ law: "소비자분쟁해결기준" }, core.pipeline.context("law", undefined, GET));
  expect(env.error).toBeUndefined();
  expect(JSON.stringify(env.data)).toContain("품목별 해결기준");
  expect(JSON.stringify(env.data)).toContain("소비자분쟁해결기준");
});

it("law_search that finds a decree names its tables, where the amounts are; an act does not", async () => {
  const found = async (name: string): Promise<string> => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: { LawSearch: { totalCnt: "1", law: [{ 법령명한글: name, 법령ID: "1" }] } } }) });
    return String((await core.registry.get("law")!.module.tools!.search!.handler({ query: name }, core.pipeline.context("law", undefined, GET))).hints);
  };
  expect(await found("도로교통법 시행령")).toContain('law_tables({law: "도로교통법 시행령"})');
  expect(await found("도로교통법")).not.toContain("law_tables");
});

it("law_get takes the law under other names of the argument, and for a rule that does not exist names what there is under its law", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => (
    { status: 200, json: { LawSearch: { law: q.url.searchParams.get("query") === "주택임대차보호법" ? [{ 법령명한글: "주택임대차보호법", 법령ID: "001248" }, { 법령명한글: "주택임대차보호법 시행령", 법령ID: "004322" }] : [] } } }) });
  const env = await new Toolset(core).run("law_get", { query: "주택임대차보호법 시행규칙" }, { session: { info: GET.session }, requestId: 1, resent: false } as never);
  expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("시행규칙") });
  expect(String(env.next_steps)).toContain("주택임대차보호법 시행령 (004322)");
});

it("law_tables leaves out the PDF of a table that has none", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => (
    { status: 200, json: { licBylSearch: { totalCnt: "1", licbyl: [{ 관련법령명: "가법", 별표번호: "000100", 별표명: "표", 별표서식파일링크: "/f", 별표서식PDF파일링크: "" }] } } }) });
  const r = await core.registry.get("law")!.module.tools!.tables!.handler({ law: "가법" }, core.pipeline.context("law", undefined, GET));
  expect(r.data).toEqual([{ law: "가법", number: "1", title: "표", file_url: "https://www.law.go.kr/f" }]);
});

it("a ministry's notice found by name leads to its tables, where the amounts stand", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => (
    { status: 200, json: { AdmRulSearch: { totalCnt: "1", admrul: { 행정규칙명: "소비자분쟁해결기준", 행정규칙일련번호: "21" } } } }) });
  const r = await core.registry.get("law")!.module.tools!.search!.handler({ query: "소비자분쟁해결기준", target: "admrul" }, core.pipeline.context("law", undefined, GET));
  expect(String(r.hints)).toContain('law_tables({law: "소비자분쟁해결기준"})');
});

it("law_articles asked for one article by its number says where that very article is, and that the others are not it", async () => {
  const row = (법령명: string, 조문번호: string, 조문가지번호 = "00") => ({ 법령명, 법령ID: "001", 조문번호, 조문가지번호, 조문제목: "t", 조문내용: "본문", 시행일자: "20260101" });
  const rows = [row("노후계획도시 정비 및 지원에 관한 특별법", "0026", "03"), row("주택임대차보호법", "0006", "03")];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: (q) => ({ status: 200, json: q.url.searchParams.get("target") === "aiSearch" ? { aiSearch: { 법령조문: rows } } : { LawSearch: { law: [{ 법령ID: "001", 시행일자: "20260101" }] } } }) });
  const first = async (query: string) => String(((await core.registry.get("law")!.module.tools!.articles!.handler({ query }, core.pipeline.context("law", undefined, GET))).hints as string[] | undefined)?.[0]);
  expect(await first("도시정비법 제39조")).toMatch(/^도시정비법 제39조 is NOT among these.*법령\/도시정비법\/제39조"/);
  expect(await first("도시 및 주거환경정비법 39조 조합원 자격")).toContain("법령/도시및주거환경정비법/제39조");
  expect(await first("소득세법 시행령 제155조")).toContain("법령/소득세법시행령/제155조");
  const there = await first("세입자 주택임대차보호법 제6조의3"); expect(there).toContain("법령/주택임대차보호법/제6조의3"); expect(there).not.toContain("NOT among");
  for (const q of ["계약갱신요구권 거절 사유", "이 법 제3조"]) expect(await first(q), q).not.toContain("The very article");
});

it("a 404 of the law service is asked once more, and one that stays is not told as a law that does not exist", async () => {
  let fails = 1, calls = 0;
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => { calls++; return fails-- > 0 ? { status: 404, text: "Not Found" } : { status: 200, json: { LawSearch: { totalCnt: "0" } } }; } });
  const ask = (query: string) => core.pipeline.context("law", undefined, GET).get("law", "/DRF/lawSearch.do", { params: { target: "law", query } });
  expect((await ask("민법")).ok).toBe(true); expect(calls).toBe(2);
  fails = 9; calls = 0;
  const r = await ask("형법"); expect(r.ok).toBe(false); expect(calls).toBe(2); expect(r.error).toContain("does not mean that there is no such law");
});

it("law_search puts the law of the very name first", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "law.default.oc": "fakeLawOcValue0000001" }, respond: () => ({ status: 200, json: { LawSearch: { totalCnt: "3", law: ["난민법", "난민법 시행령", "민법"].map((n, i) => ({ 법령명한글: n, 법령ID: String(i), 법령약칭명: "" })) } } }) });
  const r = await core.registry.get("law")!.module.tools!.search!.handler({ query: "민법" }, core.pipeline.context("law", undefined, GET));
  expect(JSON.stringify(r.data).match(/난민법 시행령|난민법|민법/g)).toEqual(["민법", "난민법", "난민법 시행령"]);
});
