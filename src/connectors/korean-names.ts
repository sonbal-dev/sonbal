import type { Envelope } from "../core/types.js";

export interface NamesFound { env: Envelope; total: number; /** Name and address of each hit. */ places: string[] }
export interface FewerWords extends NamesFound { searched: string; /** The word left out; undefined when only 아파트 was. */ dropped?: string; /** The word left out is in a name or an address found. */ there: boolean }

/** The builders' names as they are written both ways: KB has 공덕SK리더스뷰 and 수성에스케이리더스뷰. */
const SPELT = [["에스케이", "SK"], ["엘지", "LG"], ["지에스", "GS"], ["케이씨씨", "KCC"], ["엘에이치", "LH"], ["에스클래스", "S클래스"], ["이편한세상", "e편한세상"]] as const;   // 초당마을중흥에스클래스리버티 at KB is S-클래스 at Naver
const otherSpelling = (s: string): string => {
  if (s.includes("더샾")) return s.replaceAll("더샾", "더샵");   // the ministry writes both, the sites 더샵 alone
  s = s.replace(/S-클래스/i, "S클래스").replace(/e-편한세상/i, "e편한세상");
  for (const [ko, en] of SPELT) { if (s.includes(ko)) return s.replace(ko, en); if (new RegExp(en, "i").test(s)) return s.replace(new RegExp(en, "i"), ko); }
  return s;
};
/** 공덕역 and 공덕동 are 공덕 in an address of 신공덕동. */
/** 일산 후곡마을: 일산 후곡; undefined for a name that does not end in 마을. */
export const withoutVillage = (name: string): string | undefined => /^(.*[가-힣A-Za-z0-9]{2,})마을$/.exec(name.trim())?.[1]?.trim();
/** The two names of a province: 경남 창원 stands in "경상남도 창원시", and was told to be in no address. */
const PROVINCE_PAIRS: ReadonlyArray<readonly [string, string]> = [["충북", "충청북"], ["충남", "충청남"], ["경북", "경상북"], ["경남", "경상남"], ["전북", "전라북"], ["전남", "전라남"]];
export const standsIn = (place: string, said: string): boolean => {
  const word = said.replace(/^(경기|강원|제주|[충전경][가-힣]?[남북])(?:특별자치)?도$/, "$1");
  return [word, ...PROVINCE_PAIRS.filter((p) => p.includes(word)).flat()].some((w) => place.includes(w));
};
const PLACE = /^[가-힣]{1,}\d?(?:특별자치도|광역시|특별시|통합특별시|도|시|군|구|읍|면|동|리|가)$/;
/** New towns that are in no address, and are written on to the names of their complexes. Any two letters would make 안푸르지오 of 래미안푸르지오. */
const NEW_TOWN = /^(?:광교|판교|동탄|위례|미사|마곡|검단|청라|운정|옥정|별내|다산|고덕|회천|평촌|산본|중동|일산|분당|송도|영종|배곧|도안|감일|갈매|지축|원흥|삼송|향동)/;
/** Whether a name and address found has the first two letters of a name in it: 신성미소지음 is 신성미소지움 at Naver. */
const likeName = (place: string, name: string): boolean => place.replace(/\s/g, "").includes(name.replace(/[^가-힣A-Za-z0-9]/g, "").slice(0, 2));
export const stem = (w: string): string => (w.length > 2 ? w.replace(/[역시군구동]$/, "") : w);
/**
 * A complex by a name the site does not have as it was said: without 아파트, then without one word. People say the place
 * first or last (강남 은마, 파크리오 잠실): the one whose other word is in the address found is meant, else the one with
 * the fewest hits. Leaving out the first word alone searched 잠실 for 파크리오 잠실, 927 others.
 */
export async function byFewerWords(asked: string, find: (name: string) => Promise<NamesFound>): Promise<FewerWords | undefined> {
  // 세륭(가~마동), 산호그린빌(101~105동): what the ministry puts in brackets is in no name of these sites.
  const whole = asked.trim(), named = (whole.replace(/\s*\([^)]*\)/g, "").trim() || whole).replace(/\s*(?:아파트|오피스텔|주상복합)$/, "").trim(), words = named.split(/\s+/);
  if (named !== whole && named.length >= 2) {
    const f = await find(named);
    if (!f.env.ok || f.total > 0) return { ...f, searched: named, there: true };
  }
  const spelt = otherSpelling(named);
  if (spelt !== named) {
    const f = await find(spelt);
    if (!f.env.ok || f.total > 0) return { ...f, searched: spelt, there: true };
  }
  // 하안주공6단지 is 주공6단지 of 하안동: people say the 동 and the public builder as one word.
  const estate = /^(?:.*\s)?([가-힣]{2,3})((?:주공|시영).*)$/.exec(named);
  if (estate !== null) {
    const searched = `${estate[1]}동 ${estate[2]}`, f = await find(searched);
    if (!f.env.ok || f.places.some((p) => p.includes(`${estate[1]}동`))) return { ...f, searched, there: true };
  }
  // 중앙빌라트, 블루밍아파트A동, 스위트홈2동: the kind of house and the block are the ministry's; only one that begins so in the place said is it.
  const bare = words.at(-1)!.replace(/[A-Za-z\d]{1,2}동$/, "").replace(/(?:아파트|오피스텔|빌라트?|맨션|연립|주택)$/, "");
  if (words.length >= 2 && bare !== words.at(-1) && bare.length >= 2) {
    const searched = [...words.slice(0, -1), bare].join(" "), f = await find(searched);
    if (!f.env.ok || f.places.some((p) => p.startsWith(bare) && standsIn(p, stem(words.at(-2)!)))) return { ...f, searched, there: true };
  }
  // 서현동 시범한양 is 한양 at KB: the complexes of a 시범단지 have the word at some sites only.
  const plain = named.replace(/(^|\s)시범\s*(?=[가-힣]{2})/, "$1"), own = plain.split(/\s+/).at(-1)!;
  if (words.length >= 2 && plain !== named && plain.includes(" ")) {
    const f = await find(plain);
    if (!f.env.ok || f.places.some((p) => p.startsWith(own) && standsIn(p, stem(words[0]!)))) return { ...f, searched: plain, dropped: "시범", there: true };
  }
  // 강선마을 is 강선(7단지삼환,유원) here: the 마을 is what people say, not always what the name has.
  const short = withoutVillage(named);
  if (short !== undefined) {
    const f = await find(short), stemOf = short.split(/\s+/).at(-1)!;
    if (!f.env.ok || (f.total > 0 && f.places.some((p) => p.startsWith(stemOf)))) return { ...f, searched: short, there: true };
  }
  // 봉선동 한국아델리움3차 is 봉선3차한국아델리움 here: the number of a part stands before or after the name.
  const part = /^(.*?[^\d\s])\s*(\d{1,2})\s*(차|단지)$/.exec(named);
  let less: FewerWords | undefined;
  if (part !== null) {
    const number = `${Number(part[2])}${part[3]}`, base = part[1]!.trim().split(/\s+/), has = new RegExp(`(?:^|\\D)${number}`);
    for (const searched of new Set([[...base.slice(0, -1).map(stem), base.at(-1)!].join(" "), base.at(-1)!])) {
      if (searched.length < 2) continue;
      const f = await find(searched), own = f.places.filter((p) => has.test(p));
      if (!f.env.ok) return { ...f, searched, dropped: number, there: false };
      if (own.length > 0 && (base.length < 2 || own.some((p) => standsIn(p, stem(base[0]!))))) return { ...f, searched, dropped: number, there: true };
      // 해운대자이2차1단지 and 올림픽선수기자촌1단지: the ministry numbers the parts of what is one complex at the sites.
      if (part[3] === "단지" && searched.replace(/\s/g, "").length >= 5 && f.total > 0 && f.total <= 3 && f.places.every((p) => p.replace(/\s/g, "").startsWith(base.at(-1)!))) less ??= { ...f, searched, dropped: number, there: false };
    }
  }
  if (less !== undefined) return less;
  if (words.length < 2) {
    // A place written onto the name (부산더샵센텀파크, 은마아파트대치): only where the address found has that place, as any two letters are taken off.
    if (!/^[가-힣]{2}/.test(named) || named.length < 5) return undefined;
    let alone: FewerWords | undefined;
    for (const [searched, dropped] of [[named.slice(2), named.slice(0, 2)], [named.slice(0, -2), named.slice(-2)]] as const) {
      const f = await find(searched);
      if (!f.env.ok) return { ...f, searched, dropped, there: false };
      if (f.total > 0 && f.places.some((p) => standsIn(p, dropped))) return { ...f, searched, dropped, there: true };
      // 광교자연앤힐스테이트: the rest is the whole name of one or two.
      if (alone === undefined && NEW_TOWN.test(named) && searched.length >= 4 && searched === named.slice(2) && f.total > 0 && f.total <= 2 && f.places.every((p) => p.replace(/\s/g, "").startsWith(searched))) alone = { ...f, searched, dropped, there: false };
    }
    return alone;
  }
  // 홍천군 홍천읍 갈마곡리 신성미소지음: the sites write 홍천읍 at most, and left with the address alone they gave another complex of the 읍.
  // 남지동아더프라임 is 동아더프라임 there and GS메트로자이 광려천메트로자이: a place or a builder stands before the name, or not.
  const isPlace = (w: string, i: number): boolean => PLACE.test(w) || (i === 0 && !/\d/.test(w) && w.length <= 4), end = words.slice(0, -1).findIndex((w, i) => !isPlace(w, i)), places = words.slice(0, end < 0 ? -1 : end), town = places.filter((w) => /^[가-힣]{2,}[시군구]$/.test(w)).at(-1);
  if (places.length >= 2 && town !== undefined) {
    const name = words.at(-1)!, near = places.at(-1)!;
    for (const searched of new Set([`${stem(town)} ${name}`, `${near} ${name}`, ...(name.length >= 4 ? [name] : []), ...(name.length >= 5 ? [`${stem(town)} ${name.slice(2)}`, `${stem(town)} ${name.slice(0, -2)}`] : [])])) {
      const f = await find(searched); if (!f.env.ok) return { ...f, searched, dropped: near, there: false };
      if (f.total > 0 && (searched !== name || f.total <= 20) && f.places.some((p) => standsIn(p, stem(town)) && likeName(p, searched.split(" ").at(-1)!))) return { ...f, searched, dropped: places.filter((w) => !searched.includes(stem(w))).join(" ") || near, there: true };
    }
  }
  // 수원 광교 자연앤힐스테이트: two places before the name, neither a 동; searched as "수원 광교" it gave 광교산스위첸 first.
  const last = words.at(-1)!;
  if (words.length >= 3 && last.length >= 4) {
    const f = await find(last), front = words.slice(0, -1); if (!f.env.ok) return { ...f, searched: last, dropped: front.join(" "), there: false };
    if (f.total > 0 && f.total <= 20 && f.places.some((p) => likeName(p, last) && front.some((w) => standsIn(p, stem(w))))) return { ...f, searched: last, dropped: front.join(" "), there: true };
  }
  const got: FewerWords[] = [];
  for (const [searched, dropped] of [[words.slice(1).join(" "), words[0]!], [words.slice(0, -1).join(" "), words.at(-1)!]] as const) {
    if (searched.length < 2) continue;
    const f = await find(searched), there = f.places.some((p) => standsIn(p, stem(dropped)));
    if (!f.env.ok) return { ...f, searched, dropped, there };
    // Left with the city alone (부산 화명주공: 10,000 complexes of 부산), nothing was found.
    if (f.total > 0 && (there || f.total <= 300)) got.push({ ...f, searched, dropped, there });
    if (there) break;
  }
  // 함안 GS메트로자이: the short name of a town, and a builder the sites leave out.
  if (words.length === 2 && words[1]!.length >= 5 && !got.some((g) => g.there)) {
    const searched = `${words[0]} ${words[1]!.slice(2)}`, f = await find(searched);
    if (!f.env.ok) return { ...f, searched, dropped: words[1]!.slice(0, 2), there: false };
    if (f.total > 0 && f.places.some((p) => standsIn(p, stem(words[0]!)) && likeName(p, words[1]!.slice(2)))) return { ...f, searched, dropped: words[1]!.slice(0, 2), there: true };
  }
  return got.find((g) => g.there) ?? got.sort((x, y) => x.total - y.total)[0];
}
/**
 * Whether a complex found for a place's name is that place: 헬리오 is 헬리오시티, and 마래푸 a name the site itself knows
 * for another; 코엑스 is not 코엑스파크서울역, 8 km away.
 */
export function isTheComplex(asked: string, name: string): boolean {
  const plain = (s: string): string => s.replace(/\(.*?\)/g, "").replace(/\s|아파트$/g, "").toLowerCase(), word = plain(asked), whole = plain(name);
  return !whole.includes(word) || word.length * 2 > whole.length;
}
const PART = /^\d+(?:차|단지)$/;
/** Of the complexes found without its number, those that have it, first: the first of a list is what gets used. */
export function numberFirst<T>(list: T[], f: FewerWords, nameOf: (r: T) => string): T[] {
  if (f.dropped === undefined || !PART.test(f.dropped)) return list;
  const own = list.filter((r) => new RegExp(`(?:^|\\D)${f.dropped}`).test(nameOf(r)));
  return [...own, ...list.filter((r) => !own.includes(r))];
}
/** What was searched instead, for the note. */
export const fewerSaid = (asked: string, f: FewerWords): string => `nothing for "${asked.trim()}": searched "${f.searched}"${f.dropped === undefined ? " (as the names are written here)" : f.there ? `, without "${f.dropped}": ${PART.test(f.dropped) ? `the one with "${f.dropped}" in its name is first` : "see that the address is the one meant"}` : `, without "${f.dropped}", and "${f.dropped}" is in no name or address found: another complex may be meant`}`;
/**
 * The complexes whose name is just what was asked, with or without its town before it, then the others: the first of a
 * list is what gets used, and "동탄역 롯데캐슬" began with 동탄역롯데캐슬알바트로스, another complex.
 */
export function veryNameFirst<T>(list: T[], asked: string, nameOf: (r: T) => string): T[] {
  const words = asked.trim().split(/\s+/), tails = new Set(words.map((_w, i) => words.slice(i).join("")));
  const own = list.filter((r) => { const n = nameOf(r).replace(/\s/g, ""); return n !== "" && (tails.has(n.replace(/\(.*?\)/g, "")) || tails.has(n.replace(/[()]/g, ""))); });
  return own.length === 0 ? list : [...own, ...list.filter((r) => !own.includes(r))];
}
