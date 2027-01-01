// The districts (시군구) of Korea with their 5-digit codes, as the ministry's trade records take them (LAWD_CD). Read from
// KB's list on 2026-12-25 and checked one by one against the records of November 2026. Today's codes also answer for the
// months before a district was redrawn; a code that is no longer in use answers with nothing and no error.
const LIST: Readonly<Record<string, string>> = {
  "서울특별시": "11110종로구 11140중구 11170용산구 11200성동구 11215광진구 11230동대문구 11260중랑구 11290성북구 11305강북구 11320도봉구 11350노원구 11380은평구 11410서대문구 11440마포구 11470양천구 11500강서구 11530구로구 11545금천구 11560영등포구 11590동작구 11620관악구 11650서초구 11680강남구 11710송파구 11740강동구",
  "전남광주통합특별시": "12110목포시 12130여수시 12150순천시 12170나주시 12190광양시 12210동구 12240서구 12270남구 12300북구 12330광산구 12710담양군 12720곡성군 12730구례군 12740고흥군 12750보성군 12760화순군 12770장흥군 12780강진군 12790해남군 12800영암군 12810무안군 12820함평군 12830영광군 12840장성군 12850완도군 12860진도군 12870신안군",
  "부산광역시": "26110중구 26140서구 26170동구 26200영도구 26230부산진구 26260동래구 26290남구 26320북구 26350해운대구 26380사하구 26410금정구 26440강서구 26470연제구 26500수영구 26530사상구 26710기장군",
  "대구광역시": "27110중구 27140동구 27170서구 27200남구 27230북구 27260수성구 27290달서구 27710달성군 27720군위군",
  "인천광역시": "28125제물포구 28155영종구 28177미추홀구 28185연수구 28200남동구 28237부평구 28245계양구 28275서해구 28290검단구 28710강화군 28720옹진군",
  "대전광역시": "30110동구 30140중구 30170서구 30200유성구 30230대덕구",
  "울산광역시": "31110중구 31140남구 31170동구 31200북구 31710울주군",
  "세종특별자치시": "36110세종시",
  "경기도": "41111수원시_장안구 41113수원시_권선구 41115수원시_팔달구 41117수원시_영통구 41131성남시_수정구 41133성남시_중원구 41135성남시_분당구 41150의정부시 41171안양시_만안구 41173안양시_동안구 41192부천시_원미구 41194부천시_소사구 41196부천시_오정구 41210광명시 41220평택시 41250동두천시 41271안산시_상록구 41273안산시_단원구 41281고양시_덕양구 41285고양시_일산동구 41287고양시_일산서구 41290과천시 41310구리시 41360남양주시 41370오산시 41390시흥시 41410군포시 41430의왕시 41450하남시 41461용인시_처인구 41463용인시_기흥구 41465용인시_수지구 41480파주시 41500이천시 41550안성시 41570김포시 41591화성시_만세구 41593화성시_효행구 41595화성시_병점구 41597화성시_동탄구 41610광주시 41630양주시 41650포천시 41670여주시 41800연천군 41820가평군 41830양평군",
  "충청북도": "43111청주시_상당구 43112청주시_서원구 43113청주시_흥덕구 43114청주시_청원구 43130충주시 43150제천시 43720보은군 43730옥천군 43740영동군 43745증평군 43750진천군 43760괴산군 43770음성군 43800단양군",
  "충청남도": "44131천안시_동남구 44133천안시_서북구 44150공주시 44180보령시 44200아산시 44210서산시 44230논산시 44250계룡시 44270당진시 44710금산군 44760부여군 44770서천군 44790청양군 44800홍성군 44810예산군 44825태안군",
  "경상북도": "47111포항시_남구 47113포항시_북구 47130경주시 47150김천시 47170안동시 47190구미시 47210영주시 47230영천시 47250상주시 47280문경시 47290경산시 47730의성군 47750청송군 47760영양군 47770영덕군 47820청도군 47830고령군 47840성주군 47850칠곡군 47900예천군 47920봉화군 47930울진군 47940울릉군",
  "경상남도": "48121창원시_의창구 48123창원시_성산구 48125창원시_마산합포구 48127창원시_마산회원구 48129창원시_진해구 48170진주시 48220통영시 48240사천시 48250김해시 48270밀양시 48310거제시 48330양산시 48720의령군 48730함안군 48740창녕군 48820고성군 48840남해군 48850하동군 48860산청군 48870함양군 48880거창군 48890합천군",
  "제주특별자치도": "50110제주시 50130서귀포시",
  "강원특별자치도": "51110춘천시 51130원주시 51150강릉시 51170동해시 51190태백시 51210속초시 51230삼척시 51720홍천군 51730횡성군 51750영월군 51760평창군 51770정선군 51780철원군 51790화천군 51800양구군 51810인제군 51820고성군 51830양양군",
  "전북특별자치도": "52111전주시_완산구 52113전주시_덕진구 52130군산시 52140익산시 52180정읍시 52190남원시 52210김제시 52710완주군 52720진안군 52730무주군 52740장수군 52750임실군 52770순창군 52790고창군 52800부안군",
};
export interface Region { code: string; name: string; province: string }
export const REGIONS: readonly Region[] = Object.entries(LIST).flatMap(([province, l]) => l.split(" ").map((x) => ({ code: x.slice(0, 5), name: x.slice(5).replace("_", " "), province })));

const SHORT: Readonly<Record<string, string>> = { 충청북도: "충북", 충청남도: "충남", 경상북도: "경북", 경상남도: "경남", 전북특별자치도: "전라북도" };
/** What people call a district's province. Gwangju and Jeonnam became one on 2026-07-01 and are still asked for apart. */
function provinceNames(r: Region): string[] {
  const p = r.province;
  if (p.startsWith("전남광주")) return [p, "전남광주", "전남광주시", ...(r.name.endsWith("구") ? ["광주", "광주시", "광주광역시"] : ["전남", "전라남도"])];
  const bare = p.replace(/(?:특별자치|광역|특별)?(?:시|도)$/, "");
  return [p, bare, p.endsWith("도") ? `${bare}도` : `${bare}시`, ...(SHORT[p] !== undefined ? [SHORT[p]!] : [])];
}
// 일산 is 고양시's 일산동구 and 일산서구 to everyone who says it; 일산동 of 울산 and 원주 are asked for with the 동.
const isPart = (r: Region, word: string): boolean => (word === "일산" || word === "일산신도시") ? /일산[동서]구$/.test(r.name) : r.name.split(" ").some((n) => n === word || ["시", "군", "구"].some((e) => n === word + e));

/** The districts a name stands for: one ("서울 마포구", "분당구"), a city's ("수원시") or a province's ("서울"). */
export function regionsNamed(text: string): Region[] {
  let words = text.trim().split(/[\s,]+/).filter(Boolean);
  if (words.length === 1 && words[0] === "전국") return [...REGIONS];
  const all = (ws: string[]): Region[] => {
    const whole = REGIONS.filter((r) => ws.every((w) => provinceNames(r).includes(w)));
    return whole.length > 0 ? whole : REGIONS.filter((r) => ws.every((w) => provinceNames(r).includes(w) || isPart(r, w)));
  };
  const found = all(words);
  if (found.length > 0 || words.length !== 1) return found;
  // Written as one word: "서울마포구", "성남분당구".
  const w = words[0]!;
  for (let i = 2; i < w.length - 1; i++) { words = [w.slice(0, i), w.slice(i)]; const two = all(words); if (two.length > 0) return two; }
  return [];
}

/** "안동" is 안동시 and "강동" 강동구, though 김해 has a 동 of each name: a district said without its ending, whose name ends like that of a 동. Undefined for any other text. */
export function districtShort(text: string): string | undefined {
  const w = text.trim(); if (!/^[가-힣]+[동읍면리]$/.test(w)) return undefined;
  const found = REGIONS.filter((r) => r.name.length === w.length + 1 && r.name.startsWith(w) && /[시군구]$/.test(r.name));   // not 고양시 일산동구: 일산동 is a 동
  return found.length === 1 ? `${found[0]!.province} ${found[0]!.name}` : undefined;
}
/** The places of one name in several provinces (고성군, 남구), to say which: what would be put together is no one place. */
export function placesApart(asked: string, found: readonly Region[]): string[] {
  const apart = [...new Set(found.map((r) => r.province))]; if (apart.length < 2 || asked.trim() === "전국") return [];
  return [...new Set(found.map((r) => `${r.province} ${r.name}`))];
}
/** "대구 수성구 범어동" is a district and a 동 of it. The ministry's lists go by the district, and eight tools knew no place of that name. */
export function dongIn(text: string): { region: string; dong: string } | undefined {
  const words = text.trim().split(/[\s,]+/).filter(Boolean); if (words.length < 2 || regionsNamed(text).length > 0) return undefined;
  for (let i = words.length - 1; i > 0; i--) if (/[동읍면리가로]$/.test(words[i]!) && regionsNamed(words.slice(0, i).join(" ")).length > 0) return { region: words.slice(0, i).join(" "), dong: words.slice(i).join(" ") };
  return undefined;
}
/** New towns that are no 동, or lie far beyond the one of their name, by the 동 their complexes stand in (counted at KB on 2026-12-31). 미사동 has no 아파트 at all, and 운정동 is in 강릉 and 광주. */
const NEW_TOWNS: Readonly<Record<string, ReadonlyArray<readonly [code: string, dong: string]>>> = {
  위례: [["1171011300", "서울특별시 송파구 거여동"], ["1171010900", "서울특별시 송파구 장지동"], ["4113110800", "경기도 성남시 수정구 창곡동"], ["4145011600", "경기도 하남시 학암동"]],
  광교: [["4111710300", "경기도 수원시 영통구 이의동"], ["4111710400", "경기도 수원시 영통구 하동"], ["4111710200", "경기도 수원시 영통구 원천동"], ["4146510700", "경기도 용인시 수지구 상현동"]],
  판교: [["4113510800", "경기도 성남시 분당구 판교동"], ["4113510900", "경기도 성남시 분당구 삼평동"], ["4113511000", "경기도 성남시 분당구 백현동"], ["4113511500", "경기도 성남시 분당구 운중동"]],
  미사: [["4145010900", "경기도 하남시 망월동"], ["4145011000", "경기도 하남시 풍산동"], ["4145011200", "경기도 하남시 선동"]],
  운정: [["4148011300", "경기도 파주시 동패동"], ["4148012200", "경기도 파주시 와동동"], ["4148011700", "경기도 파주시 목동동"], ["4148010900", "경기도 파주시 다율동"], ["4148010800", "경기도 파주시 야당동"]],
  평촌: [["4117310300", "경기도 안양시 동안구 평촌동"], ["4117310400", "경기도 안양시 동안구 호계동"], ["4117310200", "경기도 안양시 동안구 관양동"], ["4117310100", "경기도 안양시 동안구 비산동"]],
};
/** The 법정동코드 of a 동 that newTown gave: no search is needed for it. */
export const newTownCode = (dong: string): string | undefined => Object.values(NEW_TOWNS).flat().find(([, d]) => d === dong)?.[0];
/** The 동 of a new town, or of its part in a city said before it ("하남 위례" is 학암동 alone); undefined for any other name ("대전 평촌"). */
export function newTown(text: string): string[] | undefined {
  const m = /^(?:(.+?)\s+)?(위례|광교|판교|미사|운정|평촌)(?:\s*(?:신도시|강변도시|강변|지구|택지지구))?$/.exec(text.trim().replace(/\s+/g, " ")), all = m === null ? undefined : NEW_TOWNS[m[2]!]?.map(([, d]) => d); if (all === undefined) return undefined;
  const front = m![1] === undefined ? undefined : regionsNamed(m![1]).map((r) => `${r.province} ${r.name} `), kept = front === undefined ? [...all] : all.filter((d) => front.some((f) => d.startsWith(f)));
  return kept.length > 0 ? kept : undefined;
}
/** Its name where its 동 are read together: 원천동 has old 아파트 beside 광교, 장지동 beside 위례. */
export const newTownName = (text: string, dongs: readonly string[]): string => `${text} (the whole of ${dongs.join(", ")}: what stands there outside the new town is among them)`;
/** What a tool that reads one 동 says of a new town of several. */
export const townSaid = (text: string, dongs: readonly string[]): string => `${text} is no 동 but a new town over ${dongs.length} of them: ${dongs.join(", ")}. This reads one at a time; all of the town needs a call for each.`;
/**
 * The full name of the one district, or the one 시 of several 구, a text stands for, with its 동 if it has one: "경남 창원 성산구" and "성남시분당구" are 경상남도 창원시 성산구 and
 * 경기도 성남시 분당구. The searches of KB and Naver go by what is written and found neither. Undefined for a 시·도, a name of several places, or one that is full already.
 */
export function fullName(text: string): string | undefined {
  const at = dongIn(text), found = regionsNamed(at?.region ?? text), cities = new Set(found.map((r) => `${r.province} ${r.name.split(" ")[0]!}`));
  const name = found.length === 1 ? `${found[0]!.province} ${found[0]!.name}` : cities.size === 1 ? [...cities][0]! : undefined, full = name === undefined ? undefined : at === undefined ? name : `${name} ${at.dong}`;
  return full === text.trim().replace(/\s+/g, " ") ? undefined : full;
}
/** The arguments with the 동 of the region where a tool takes it, unless one was given. */
export function dongApart<T extends Record<string, unknown>>(args: T): T {
  const at = typeof args.region === "string" && (args.dong === undefined || args.dong === "") ? dongIn(args.region) : undefined;
  return at === undefined ? args : { ...args, ...at };
}
/** 기장읍 is every 리 of it ("기장읍 교리"), 교리 the one 리, and 효자동 is 효자동1가 to 3가: the ministry writes only the smallest. Several 동 go with commas. */
export const inDong = (written: string, dongs: string): boolean => dongs.split(",").some((one) => { const w = written.trim(), said = one.trim(); return w === said || w.startsWith(`${said} `) || w.endsWith(` ${said}`) || (/[동로]$/.test(said) && w.startsWith(said) && /^\d+가$/.test(w.slice(said.length))); });

const GWANGJU: Readonly<Record<string, string>> = { "29110": "12210", "29140": "12240", "29155": "12270", "29170": "12300", "29200": "12330" };
const REDRAWN: Readonly<Record<string, readonly string[]>> = { "28110": ["28125", "28155"], "28140": ["28125"], "28260": ["28275", "28290"], "28170": ["28177"], "47720": ["27720"] };
const OLD_NAMES: ReadonlyArray<readonly [province: RegExp, name: string, code: string]> = [
  [/^인천(?:시|광역시)?$/, "중구", "28110"], [/^인천(?:시|광역시)?$/, "동구", "28140"], [/^인천(?:시|광역시)?$/, "서구", "28260"], [/^인천(?:시|광역시)?$/, "남구", "28170"],
  [/^(?:경북|경상북도)$/, "군위군", "47720"], [/^(?:경북|경상북도)$/, "군위", "47720"],
];
/** The districts of today for the name of one that was divided, joined or moved: 인천 서구 became 서해구 and 검단구 on 2026-07-01. The province has to be said, as 서구 is in four other cities. */
export function formerly(text: string): Region[] {
  const said = text.trim().replace(/[\s,]+/g, "");
  const old = OLD_NAMES.find(([province, name]) => said.endsWith(name) && province.test(said.slice(0, -name.length)));
  return old === undefined ? [] : replaced(old[2]);
}
/** What the 구 of a name was before it was divided or joined: 서해구 was 인천 서구. KB's schools are still under the old ones. */
export function namesBefore(text: string): string[] {
  const now = new Set(regionsNamed(text).map((r) => r.code));
  return now.size !== 1 ? [] : Object.entries(REDRAWN).filter(([, to]) => to.some((c) => now.has(c))).flatMap(([from]) => OLD_NAMES.filter(([province, name, code]) => code === from && name.endsWith("구") && province.test("인천")).map(([, name]) => `인천 ${name}`));
}
/** "인천 서구 is no district of today: ... took its place", or undefined. */
export function formerlySaid(text: string): { error: string; now: string[] } | undefined {
  const now = formerly(text).map((r) => `${r.province} ${r.name}`);
  return now.length === 0 ? undefined : { error: `${text.trim()} is no district of today: ${now.join(" and ")} took its place.`, now };
}
/** The codes that took the place of one no longer in use; a city's code stands for its districts. */
export function replaced(code: string): Region[] {
  const moved = { 42: "51", 45: "52", 46: "12" }[code.slice(0, 2)];
  const now = REDRAWN[code] ?? (GWANGJU[code] !== undefined ? [GWANGJU[code]!] : [moved === undefined ? code : moved + code.slice(2)]);
  const exact = REGIONS.filter((r) => now.includes(r.code));
  return exact.length > 0 || !code.endsWith("0") ? exact : REGIONS.filter((r) => r.code.startsWith(now[0]!.slice(0, 4)));
}
