// "84" in everyday Korean is the exclusive area (전용면적) of about 84 m². The real-estate sites name a type after its
// supply area (공급면적), so their "84A" is a flat of 59.96 m²: taken for the 84 people mean, a flat one size too small
// was compared. The types are grouped here by what people say.
export interface SizeType { id: unknown; name: string; exclusive: number; households: number; /** The supply area in whole 평. */ pyeong?: number }

export function bySpokenSize(types: readonly SizeType[], idName: string): { sizes: Array<Record<string, unknown>>; note: string } | undefined {
  const groups = new Map<number, SizeType[]>();
  for (const t of types) if (Number.isFinite(t.exclusive) && t.exclusive > 0) groups.set(Math.floor(t.exclusive), [...(groups.get(Math.floor(t.exclusive)) ?? []), t]);
  if (groups.size === 0) return undefined;
  const sizes = [...groups].sort((a, b) => a[0] - b[0]).map(([m2, ts]) => {
    const most = [...ts].sort((a, b) => b.households - a.households);
    return { spoken_size: `전용 ${m2}㎡`, [idName]: most.map((t) => t.id), names: most.map((t) => t.name), households: ts.reduce((n, t) => n + t.households, 0) };
  });
  // The trap itself, when this complex has it: a name that begins with a spoken size it is not.
  const trap = types.find((t) => { const n = Number(/^\d+/.exec(t.name)?.[0]); return groups.has(n) && Math.floor(t.exclusive) !== n; });
  return {
    sizes,
    note: `a size people say ("84") is the exclusive area, 전용면적: pick the type from sizes, whose first ${idName} has the most households. The number in a type's name is its supply area`
      + (trap ? `: here "${trap.name}" is 전용 ${trap.exclusive}㎡, not ${/^\d+/.exec(trap.name)![0]}` : ""),
  };
}

/** How many exact areas of one size are asked for together where a site takes one request per 2 seconds (Naver). */
const AREAS_AT_ONCE = 8;

export interface ExactArea { area: number; ask: SizeType; types: SizeType[] }
/**
 * The exact areas of a size (84.94, 84.98, ... m²), the one with the most households first, with the type to ask for each.
 * A reported trade names its exact area and no type, so the sites list it under every type of that area: asked for each
 * type, one trade came up to four times.
 */
export function exactAreas(types: readonly SizeType[], most = AREAS_AT_ONCE): { asked: ExactArea[]; left: ExactArea[] } {
  const by = new Map<number, SizeType[]>();
  for (const t of types) by.set(t.exclusive, [...(by.get(t.exclusive) ?? []), t]);
  const homes = (l: SizeType[]): number => l.reduce((n, t) => n + t.households, 0);
  const all = [...by].map(([area, ts]) => ({ area, types: ts, ask: [...ts].sort((a, b) => b.households - a.households)[0]! })).sort((a, b) => homes(b.types) - homes(a.types));
  return { asked: all.slice(0, most), left: all.slice(most) };
}

/** What the trades of a size put together say of themselves. */
export function areasNote(n: number, idName: string, { asked, left }: { asked: ExactArea[]; left: ExactArea[] }): string {
  const one = (a: ExactArea): string => `${a.area}㎡ (${a.types.map((t) => t.name).join(", ")})`;
  return `${n} was taken as ${saidSize(n, [...asked, ...left].flatMap((a) => a.types))}, all of it: ${asked.map(one).join("; ")}. A trade names its exact area only, so types of one area share their trades`
    + (left.length > 0 ? `. Not included: ${left.map((a) => `${one(a)}: ${idName} ${String(a.ask.id)}`).join("; ")}` : "");
}

const M2_IN_PYEONG = 3.3058;
/** The supply area a type's name begins with (112C), in 평. */
const pyeongOf = (t: SizeType): number => Number(/^\d+/.exec(t.name)?.[0] ?? NaN) / M2_IN_PYEONG;
/** 85 where the flats have 84.2㎡: 60 and 85 are the sizes of the law, and people round up to them. Below 60 a number may be a size in 평. */
const oneOver = (t: SizeType, n: number): boolean => n >= 60 && Math.floor(t.exclusive) === n - 1;
/** What a number was taken for, in words: 전용 84㎡, or 34평 when it is a size in 평. */
export const saidSize = (n: number, types: readonly SizeType[]): string => (types.some((t) => Math.floor(t.exclusive) === n) ? `전용 ${n}㎡` : types.some((t) => Math.round(t.exclusive) === n || oneOver(t, n)) ? `전용 ${[...new Set(types.map((t) => t.exclusive))].join(", ")}㎡` : `${n}평 (공급면적), which is 전용 ${[...new Set(types.map((t) => t.exclusive))].join(", ")}㎡`);

/** Below this a number is a type's more often than a size (small flats of 12 to 29㎡ are few, types 1 to 29 many). */
export const SIZES_FROM = 30;

export type Asked = { kind: "type" } | { kind: "size"; types: SizeType[] } | { kind: "none"; error: string };

/**
 * What a number given for a type means in this complex: one of its types, a size people say (84: every type of 84.x m²
 * exclusive area, the one with the most households first), or neither, with the choices there are.
 */
export function askedSize(types: readonly SizeType[], n: number, idName: string): Asked {
  const of = types.filter((t) => Math.floor(t.exclusive) === n).sort((a, b) => b.households - a.households), own = types.find((t) => Number(t.id) === n);
  // A large complex has a type no. 59 (래미안원베일리: one flat of 200㎡) beside its 594 flats of 전용 59㎡: asked for 59 it
  // gave no 매물, or the prices of the one. From SIZES_FROM on, a size the complex has is what people mean.
  if (own !== undefined && (n < SIZES_FROM || of.length === 0)) return { kind: "type" };
  if (of.length > 0) return { kind: "size", types: of };
  // 85 for 84.99㎡ and 60 for 59.96㎡, as contracts and the law round them.
  const near = types.filter((t) => Math.round(t.exclusive) === n).sort((a, b) => b.households - a.households);
  if (near.length > 0) return { kind: "size", types: near };
  const under = types.filter((t) => oneOver(t, n)).sort((a, b) => b.households - a.households);
  if (under.length > 0) return { kind: "size", types: under };
  // 34 where no flat has 전용 34㎡: people and lists say 34평. Not when an exclusive area is next to it (60 for 59.96㎡).
  const flats = types.some((t) => Math.abs(t.exclusive - n) < 2) ? [] : types.filter((t) => Math.floor(pyeongOf(t)) === n || Math.round(pyeongOf(t)) === n).sort((a, b) => b.households - a.households);
  if (flats.length > 0) return { kind: "size", types: flats };
  const sizes = bySpokenSize(types, idName)?.sizes ?? [];
  return { kind: "none", error: `${idName} ${n} is neither a type of this complex nor an exclusive area (전용면적, ㎡) it has. It has ${sizes.map((s) => `${String(s.spoken_size)} (${idName} ${(s[idName] as unknown[]).join(", ")})`).join("; ") || "no types listed"}. For a size in 평, take the ㎡ it stands for (24~25평: 59, 33~34평: 84).` };
}

/** What an answer put together from several types says of itself. */
export function sizeNote(n: number, idName: string, asked: readonly SizeType[], all: readonly SizeType[]): string {
  const left = all.filter((t) => !asked.includes(t)), homes = (l: readonly SizeType[]): number => l.reduce((s, t) => s + t.households, 0);
  return `${n} was taken as ${saidSize(n, all)}: ${asked.length === 1 ? "its type" : `its ${asked.length} types`} ${asked.map((t) => `${t.name} (${idName} ${String(t.id)})`).join(", ")}`
    + (left.length > 0 ? `. Not included: ${left.map((t) => `${t.name} (${idName} ${String(t.id)})`).join(", ")}, ${homes(left)} of ${homes(all)} households; ask for one by its ${idName}` : "");
}

/**
 * The trades of several exact areas, each once. Both sites give the same trades under two types whose areas differ by a
 * hair (17.57 and 17.56㎡ of one officetel: 24 lets where the ministry has 13). Areas that near with one list inside the
 * other are one; `twice` says which were left out.
 */
export function eachTradeOnce<R>(lists: Array<{ area: number; rows: R[] }>, keyOf: (r: R) => string): { lists: Array<{ area: number; rows: R[] }>; twice: number[] } {
  const inside = (a: R[], b: R[]): boolean => {
    const left = new Map<string, number>(); for (const r of b) left.set(keyOf(r), (left.get(keyOf(r)) ?? 0) + 1);
    return a.every((r) => { const k = keyOf(r), n = left.get(k) ?? 0; left.set(k, n - 1); return n > 0; });
  };
  const kept: Array<{ area: number; rows: R[] }> = [], twice: number[] = [];
  for (const l of lists) {
    const same = l.rows.length === 0 ? -1 : kept.findIndex((k) => k.rows.length > 0 && Math.abs(k.area - l.area) < 0.1 && (inside(l.rows, k.rows) || inside(k.rows, l.rows)));
    if (same < 0) { kept.push(l); continue; }
    if (l.rows.length > kept[same]!.rows.length) { twice.push(kept[same]!.area); kept[same] = l; } else twice.push(l.area);
  }
  return { lists: kept, twice };
}
export const twiceNote = (twice: number[]): string | undefined => (twice.length === 0 ? undefined : `the site gives the trades of ${twice.map((a) => `${a}㎡`).join(", ")} under the type next to it as well: each is here once`);
