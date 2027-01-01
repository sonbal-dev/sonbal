// Dates in the examples a hint gives. A model copies an example as it stands, so a fixed day soon asks for last year.
// {{Y-M-D}}, {{YMD}}, {{YM}}, {{Y}} or {{M}} is today in Korea; -31d, +1m or -1y moves it; < is the last weekday before
// today (the day markets have closed last) and >F the next Friday from tomorrow on.
const DAY = 86_400_000;
const two = (n: number): string => String(n).padStart(2, "0");

function moved(at: Date, by: string): Date {
  if (by === "<" || by === ">F") {
    const fits = (d: Date): boolean => (by === "<" ? d.getUTCDay() % 6 !== 0 : d.getUTCDay() === 5);
    let d = at;
    do d = new Date(d.getTime() + (by === "<" ? -DAY : DAY)); while (!fits(d));
    return d;
  }
  const n = Number(by.slice(0, -1)), unit = by.at(-1);
  if (unit === "d") return new Date(at.getTime() + n * DAY);
  const months = at.getUTCMonth() + (unit === "y" ? n * 12 : n), last = new Date(Date.UTC(at.getUTCFullYear(), months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(at.getUTCFullYear(), months, Math.min(at.getUTCDate(), last)));
}

export function dated(text: string, now = new Date()): string {
  if (!text.includes("{{")) return text;
  const today = new Date(now.getTime() + 9 * 3_600_000);
  return text.replace(/\{\{(Y-M-D|YMD|YM|Y|M)([-+]\d+[dmy]|<|>F)?\}\}/g, (_, form: string, by: string | undefined) => {
    const d = by === undefined ? today : moved(today, by), y = String(d.getUTCFullYear()), m = two(d.getUTCMonth() + 1), day = two(d.getUTCDate());
    return { "Y-M-D": `${y}-${m}-${day}`, YMD: y + m + day, YM: y + m, Y: y, M: String(d.getUTCMonth() + 1) }[form]!;
  });
}

/** A month given for a day: its first, or its last (today at the latest, unless the days may lie ahead). */
export const dayOfMonth = (d: string | undefined, end: boolean, ahead = false): string | undefined => {
  if (d === undefined || !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(d)) return d;
  if (!end) return `${d}-01`;
  const last = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5)), 0)).toISOString().slice(0, 10), now = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  return !ahead && last > now && `${d}-01` <= now ? now : last;
};
