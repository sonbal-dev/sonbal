// Providers whose answer said nothing useful: codes only (0 rows for a word), a web page, XML attributes, UTC only.
import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { toEnvelope } from "../../src/mcp-ext/result.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const SECRETS = { "eshare.default.api_key": "fakeEshareApiKey00001", "indexgo.default.api_key": "fakeIndexGoUserKey001", "seibro.default.api_key": "fakeSeibroApiKey00001" };
async function ask(id: string, tool: string, args: Record<string, unknown>, answer: { json?: unknown; text?: string } = { json: { data: [] } }) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: SECRETS, respond: () => ({ status: 200, ...answer }) });
  const env = await core.registry.get(id)!.module.tools![tool]!.handler(args, core.pipeline.context(id, undefined, GET));
  return { env, sent: core.requests.at(-1) };
}

it("eshare takes kinds and regions in words, and refuses a word it does not know instead of sending it", async () => {
  const body = async (a: Record<string, unknown>) => JSON.parse(String((await ask("eshare", "resources", a)).sent!.body)) as Record<string, unknown>;
  expect(await body({ kind: "회의실", sido: "서울", sigungu: "강남구" })).toMatchObject({ rsrcClsCd: "010100", ctpvCd: "11", sggCd: "680" });
  expect(await body({ kind: "강당", sigungu: "수원시" })).toMatchObject({ rsrcClsCd: "010200", ctpvCd: "41", sggCd: "110" });
  const sido = await body({ kind: "010700", sido: "서울" }); expect(sido).toMatchObject({ rsrcClsCd: "010700", ctpvCd: "11" }); expect(sido.sggCd ?? "").toBe("");
  for (const a of [{ kind: "meeting" }, { sido: "없는도" }, { kind: "회의실", sigungu: "중구" }]) {
    const r = await ask("eshare", "resources", a); expect(r.env).toMatchObject({ ok: false, cause: "bad_request" }); expect(r.sent).toBeUndefined();
  }
});

it("indexgo gives what stands in the page, seibro the rows", async () => {
  const page = "<!DOCTYPE html><html><head><script>x()</script></head><body><table><tr><th>구분</th><th>2015</th></tr><tr><td>교통혼잡비용</td><td>33.3</td></tr></table></body></html>";
  const t = (await ask("indexgo", "table", { stats_code: "124801", ix_code: "1248" }, { text: page })).env.data;
  expect(String(t)).toMatch(/교통혼잡비용 *\| *33\.3/); expect(String(t)).not.toContain("<");
  const xml = (n: number) => `<SeibroAPI><header></header><vector a="1" result="${n}"><data vectorkey="0"><result><ISIN value="KR7005930003"/><NM value="A&amp;B"/></result></data></vector></SeibroAPI>`;
  expect((await ask("seibro", "call", { api: "x", params: "" }, { text: xml(1) })).env.data).toEqual({ count: 1, rows: [{ ISIN: "KR7005930003", NM: "A&B" }] });
  expect(typeof (await ask("seibro", "call", { api: "x", params: "" }, { text: xml(2) })).env.data).toBe("string");
});

it("an outside server that says its data again in a long text: the data keeps the room", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ name: `Hotel "Number" ${i}`, url: `https://stay.example/${i}/${"x".repeat(150)}` }));
  const say = (text: string) => toEnvelope({ content: [{ type: "text", text }], structuredContent: { rows } } as never, { connector: "stay", tool: "t", restarted: false });
  const twin = say(`Show these nicely.\n${JSON.stringify({ output: JSON.stringify(rows) })}\nPhoto of Hotel 1`);
  expect(twin).not.toHaveProperty("text"); expect(twin.data).toEqual({ rows }); expect(String(twin.notes)).toContain("left out");
  expect(say("Prices are per night. ".repeat(300))).toHaveProperty("text");
});

it("an outside server that failed but calls it a success with an empty list: a failure, not 0 flights", () => {
  const say = (structuredContent: unknown) => toEnvelope({ content: [], structuredContent } as never, { connector: "fly", tool: "t", restarted: false });
  expect(say({ resultsCount: 0, itineraries: [], error: "Something went wrong." })).toMatchObject({ ok: false, cause: "upstream_error", error: expect.stringContaining("Something went wrong.") });
  expect(say({ itineraries: [] }).ok).toBe(true); expect(say({ itineraries: [], error: null }).ok).toBe(true); expect(say({ itineraries: [1], error: "one page missing" }).ok).toBe(true);
});

it("an outside server that leaves the structured part empty: its text is the answer", () => {
  const o = { connector: "stay", tool: "t", restarted: false };
  for (const structuredContent of ["", {}]) {
    const e = toEnvelope({ content: [{ type: "text", text: "3 hotels" }], structuredContent } as never, o);
    expect(e.data).toBe("3 hotels"); expect(e).not.toHaveProperty("text");
  }
});
