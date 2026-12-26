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
  if (p.startsWith("전남광주")) return [p, "전남광주", ...(r.name.endsWith("구") ? ["광주", "광주시", "광주광역시"] : ["전남", "전라남도"])];
  const bare = p.replace(/(?:특별자치|광역|특별)?(?:시|도)$/, "");
  return [p, bare, `${bare}시`, `${bare}도`, ...(SHORT[p] !== undefined ? [SHORT[p]!] : [])];
}
const isPart = (r: Region, word: string): boolean => r.name.split(" ").some((n) => n === word || ["시", "군", "구"].some((e) => n === word + e));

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

const GWANGJU: Readonly<Record<string, string>> = { "29110": "12210", "29140": "12240", "29155": "12270", "29170": "12300", "29200": "12330" };
const REDRAWN: Readonly<Record<string, readonly string[]>> = { "28110": ["28125", "28155"], "28140": ["28125"], "28260": ["28275", "28290"], "28170": ["28177"], "47720": ["27720"] };
/** The codes that took the place of one no longer in use; a city's code stands for its districts. */
export function replaced(code: string): Region[] {
  const moved = { 42: "51", 45: "52", 46: "12" }[code.slice(0, 2)];
  const now = REDRAWN[code] ?? (GWANGJU[code] !== undefined ? [GWANGJU[code]!] : [moved === undefined ? code : moved + code.slice(2)]);
  const exact = REGIONS.filter((r) => now.includes(r.code));
  return exact.length > 0 || !code.endsWith("0") ? exact : REGIONS.filter((r) => r.code.startsWith(now[0]!.slice(0, 4)));
}
