// kobus_timetable: the express buses of a day between two places given by name. The site's timetable is behind a form that
// wants terminal codes; its list of routes has every terminal's name and code, so one call here finds the terminals and
// asks each route between them.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { asObject as obj, bad, tool } from "../src/connectors/helpers.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";

const INPUT: Record<string, InputField> = {
  from: { type: "string", required: true, description: "City or terminal it leaves from, in Korean: 서울 (every terminal in Seoul), 서울경부, 센트럴시티, 동서울, 부산, 대전, 광주" },
  to: { type: "string", required: true, description: "City or terminal it goes to, in the same way" },
  date: { type: "string", description: "Day of departure, 2026-12-28 (Korean time). Left out: today. The site sells about a month ahead." },
};
type Rec = Record<string, unknown>;
const SITE = "https://www.kobus.co.kr/oprninf/alcninqr/oprnAlcnPage.do", PATH = "/oprninf/alcninqr/", MAX_ROUTES = 6, DAY = 86_400;
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(obj) : []);
const plain = (s: unknown): string => String(s ?? "").replace(/[\s·()]/g, "");
/** Names people use that no terminal has. */
const ALIAS: Record<string, string[]> = { 강남: ["서울경부", "센트럴시티(서울)"], 반포: ["서울경부", "센트럴시티(서울)"], 호남: ["센트럴시티(서울)"], 경부: ["서울경부"] };

/** The terminals a name means among `names`: the one of that name, else those whose name has it. */
export function terminals(asked: string, names: string[]): string[] {
  const all = [...new Set(names)], cut = plain(asked).replace(/(?:종합|시외|고속)?(?:버스)?(?:터미널)$/, "").replace(/(?:특별시|광역시|특별자치시)$/, "");
  const word = cut === "" ? "강남" : cut;   // "고속버스터미널" alone is the one in Gangnam
  const alias = ALIAS[word]?.filter((n) => all.includes(n)) ?? [];
  if (alias.length > 0) return alias;
  // A city with a terminal of its own name may have more (부산, 부산사상): all of them, unless the name is longer than a city's.
  const having = all.filter((n) => plain(n).includes(word));
  if (having.length > 0) return having;
  // "춘천시", "강릉역"
  const short = word.replace(/[시군역]$/, "");
  return short.length >= 2 && short !== word ? all.filter((n) => plain(n).includes(short)) : [];
}

const clock = (v: unknown): string => String(v ?? "").replace(/^(\d{2})(\d{2}).*$/, "$1:$2");
const won = (v: unknown): number | null => (/^\d+$/.test(String(v ?? "")) && Number(v) > 0 ? Number(v) : null);
const count = (v: unknown): number | null => (/^\d+$/.test(String(v ?? "")) ? Number(v) : null);

async function timetable(a: Rec, ctx: ConnectorContext): Promise<Envelope> {
  const today = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
  const m = /^(\d{4})[-./]?(\d{2})[-./]?(\d{2})$/.exec(String(a.date ?? today).trim());
  if (m === null) return { ...bad(`${JSON.stringify(a.date)} is no day; nothing was sent`), next_steps: ["Write it like 2026-12-28."] };
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (date < today) return { ...bad(`${date} is past (today is ${today} in Korea); nothing was sent`), next_steps: ["Call again with today or a later day."] };
  const allRoutes = (cacheTtl: number): Promise<Envelope> => ctx.get("kobus", `${PATH}oprnAlcnInqr.ajax`, { method: "POST", site: true, cacheTtl });
  const got = await allRoutes(DAY);
  if (!got.ok) return got;
  const routes = list(obj(got.data).rotInfList);
  const from = terminals(String(a.from), routes.map((r) => String(r.deprNm))), to = terminals(String(a.to), routes.map((r) => String(r.arvlNm)));
  const seen = new Set<string>();
  const wanted = routes.filter((r) => from.includes(String(r.deprNm)) && to.includes(String(r.arvlNm)) && !seen.has(`${r.deprCd}>${r.arvlCd}`) && seen.add(`${r.deprCd}>${r.arvlCd}`) !== undefined);
  if (wanted.length === 0) {
    const goes = [...new Set(routes.filter((r) => from.includes(String(r.deprNm))).map((r) => String(r.arvlNm)))];
    const why = from.length === 0 ? `no express bus terminal has "${String(a.from)}" in its name` : to.length === 0 ? `no express bus terminal has "${String(a.to)}" in its name` : `no express bus goes from ${from.join(", ")} to ${to.join(", ")}`;
    return { ...bad(why), next_steps: [...(from.length > 0 ? [`From ${from.join(", ")} express buses go to: ${goes.slice(0, 60).join(", ")}${goes.length > 60 ? ", …" : ""}.`] : ["Call again with the city's name in Korean, e.g. 대전."]), "Intercity buses (시외버스) and trains go to more places: skopenapi_transit_routes, or find(\"KTX 시간표\")."] };
  }
  const asked = wanted.slice(0, MAX_ROUTES);
  const askDay = (r: Rec): Promise<Envelope> => ctx.get("kobus", `${PATH}readAlcnSrch.ajax`, {
    method: "POST", site: true, cacheTtl: 0, headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body: new URLSearchParams({ deprCd: String(r.deprCd), deprNm: String(r.deprNm), arvlCd: String(r.arvlCd), arvlNm: String(r.arvlNm), crchDeprArvlYn: "N", deprDtm: date.replace(/-/g, ""), busClsCd: "0", prmmDcYn: "N" }).toString(),
  });
  // The site answers "F" for every route until this visit has opened the timetable page, and forgets that after some minutes.
  const unknown = (r: Envelope): boolean => r.ok && obj(r.data).rotVldChc !== "Y";
  let first = await askDay(asked[0]!);
  if (unknown(first)) {
    const page = await ctx.get("kobus", `${PATH}oprnAlcnPage.do`, { site: true, cacheTtl: 0 });
    const again = page.ok ? await allRoutes(0) : page;
    first = again.ok ? await askDay(asked[0]!) : again;
  }
  const given = [first, ...await Promise.all(asked.slice(1).map(askDay))];
  // Right after the page was opened one route can still come back "F" while the ones beside it are answered.
  if (given.some(unknown) && given.some((r) => r.ok && !unknown(r))) for (const [i, r] of given.entries()) if (unknown(r)) given[i] = await askDay(asked[i]!);
  const answers = given.map((r): Envelope => (unknown(r)
    ? { ...r, ok: false, cause: "upstream_error", error: "the site did not take the route: this says nothing about its buses", next_steps: [`Call kobus_timetable again in a minute, or see ${SITE}.`] } : r));
  const failed = answers.find((r) => !r.ok);
  if (failed !== undefined && answers.every((r) => !r.ok)) return failed;
  const says: string[] = [];
  const rows = answers.flatMap((r, i) => {
    const way = asked[i]!, name = `${String(way.deprNm)} → ${String(way.arvlNm)}`;
    if (!r.ok) { says.push(`${name}: not answered (${String(r.error)})`); return []; }
    const buses = list(obj(r.data).alcnAllList).map((b) => ({
      departs: clock(b.DEPR_TIME), from: way.deprNm, to: way.arvlNm, class: b.BUS_CLS_NM, company: b.CACM_MN,
      fare_won: won(b.ADLT_FEE), child_fare_won: won(b.CHLD_FEE), seats_left: count(b.RMN_SATS_NUM), seats: count(b.TOT_SATS_NUM),
    })).sort((x, y) => x.departs.localeCompare(y.departs));
    says.push(buses.length === 0 ? `${name}: no bus on ${date}` : `${name}: ${buses.length} bus${buses.length === 1 ? "" : "es"}, first ${buses[0]!.departs}, last ${buses.at(-1)!.departs}, about ${Number(way.takeTime) || "?"} minutes`);
    return buses;
  }).sort((x, y) => x.departs.localeCompare(y.departs));
  const more = wanted.length > asked.length ? ` ${wanted.length - asked.length} more routes were not asked: name the terminal instead of the city.` : "";
  return {
    ...(answers.find((r) => r.ok) ?? got), data: rows, date,
    note: `${date}. ${says.join("; ")}. 24:00 is the midnight at the end of that day; 01:00 and 02:00 are at its beginning.${date === today ? " For today only the buses that still run are listed: for the first bus of a day ask another day." : ""} class: 심야 is a night bus, 우등 28 seats, 프리미엄 21. Free seats change by the minute.${more} From the timetable page of kobus.co.kr, not a published API.`,
  };
}

export const kobus: ConnectorModule = {
  tools: {
    timetable: tool(INPUT, "Korean express bus timetable of a day between two cities or terminals (고속버스 시간표, 첫차, 막차, 요금, 잔여석): every bus with its time, class, company, fare_won and seats_left; the note has the first and last bus and the minutes it takes. Not intercity buses (시외버스).", timetable),
  },
};
