// A clinic gives hours for holidays and writes "closed on 1 January only" in its remark: on that day the portal still counts
// it as open, and it stood first among the children's clinics open on New Year's Day 2027.
const NAMES: Array<[RegExp, string]> = [
  [/새해|신정|New Year/i, "신정|새해|양력\\s*설"],
  [/설날|Lunar New Year/i, "(?<![가-힣])설(?:날|명절|연휴|(?![가-힣]))|구정|명절"],
  [/추석|Chuseok/i, "추석|한가위|명절"],
  [/성탄|크리스마스|Christmas/i, "성탄절?|크리스마스"],
];
const CLOSED = /휴무|휴진|휴업|휴원|쉽니다|쉬는|(?:운영|진료|영업)\s*(?:하지\s*않|안\s*[함합]|없)|미운영|미진료/;
const OPEN = /정상|무휴|(?:운영|진료|영업)(?!\s*(?:하지\s*않|안\s*[함합]|없))/;
/** How far after the day's name the word may stand: "1월 1일 / 구정 당일 / 추석 당일만 휴무". */
const REACH = 40;

/** Whether a place's own remark says that it is closed on this very day (YYYY-MM-DD, a public holiday called `holiday`). */
export function closedByRemark(remark: string, day: string, holiday: string): boolean {
  const [m, d] = [Number(day.slice(5, 7)), Number(day.slice(8, 10))];
  const names = [`(?<!\\d)0?${m}\\s*월\\s*0?${d}\\s*일(?!\\s*부터)`, `(?<![\\d/])0?${m}/0?${d}(?![\\d/])`, ...NAMES.filter(([is]) => is.test(holiday)).map(([, n]) => n)];
  for (const at of remark.matchAll(new RegExp(names.join("|"), "g"))) {
    const after = remark.slice(at.index + at[0].length, at.index + at[0].length + REACH), closed = after.search(CLOSED), open = after.search(OPEN);
    if (closed >= 0 && (open < 0 || closed <= open)) return true;
  }
  return false;
}
