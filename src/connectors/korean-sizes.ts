// "84" in everyday Korean is the exclusive area (전용면적) of about 84 m². The real-estate sites name a type after its
// supply area (공급면적), so their "84A" is a flat of 59.96 m²: taken for the 84 people mean, a flat one size too small
// was compared. The types are grouped here by what people say.
export interface SizeType { id: unknown; name: string; exclusive: number; households: number }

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

/** How many exact areas of one size are asked for together: the sites take one request per 2 seconds. */
const AREAS_AT_ONCE = 8;

export interface ExactArea { area: number; ask: SizeType; types: SizeType[] }
/**
 * The exact areas of a size (84.94, 84.98, ... m²), the one with the most households first, with the type to ask for each.
 * A reported trade names its exact area and no type, so the sites list it under every type of that area: asked for each
 * type, one trade came up to four times.
 */
export function exactAreas(types: readonly SizeType[]): { asked: ExactArea[]; left: ExactArea[] } {
  const by = new Map<number, SizeType[]>();
  for (const t of types) by.set(t.exclusive, [...(by.get(t.exclusive) ?? []), t]);
  const homes = (l: SizeType[]): number => l.reduce((n, t) => n + t.households, 0);
  const all = [...by].map(([area, ts]) => ({ area, types: ts, ask: [...ts].sort((a, b) => b.households - a.households)[0]! })).sort((a, b) => homes(b.types) - homes(a.types));
  return { asked: all.slice(0, AREAS_AT_ONCE), left: all.slice(AREAS_AT_ONCE) };
}

/** What the trades of a size put together say of themselves. */
export function areasNote(n: number, idName: string, { asked, left }: { asked: ExactArea[]; left: ExactArea[] }): string {
  const one = (a: ExactArea): string => `${a.area}㎡ (${a.types.map((t) => t.name).join(", ")})`;
  return `${n} was taken as 전용 ${n}㎡, all of it: ${asked.map(one).join("; ")}. A trade names its exact area only, so types of one area share their trades`
    + (left.length > 0 ? `. Not included: ${left.map((a) => `${one(a)}: ${idName} ${String(a.ask.id)}`).join("; ")}` : "");
}

export type Asked = { kind: "type" } | { kind: "size"; types: SizeType[] } | { kind: "none"; error: string };

/**
 * What a number given for a type means in this complex: one of its types, a size people say (84: every type of 84.x m²
 * exclusive area, the one with the most households first), or neither, with the choices there are.
 */
export function askedSize(types: readonly SizeType[], n: number, idName: string): Asked {
  if (types.some((t) => Number(t.id) === n)) return { kind: "type" };
  const of = types.filter((t) => Math.floor(t.exclusive) === n).sort((a, b) => b.households - a.households);
  if (of.length > 0) return { kind: "size", types: of };
  const sizes = bySpokenSize(types, idName)?.sizes ?? [];
  return { kind: "none", error: `${idName} ${n} is neither a type of this complex nor an exclusive area (전용면적, ㎡) it has. It has ${sizes.map((s) => `${String(s.spoken_size)} (${idName} ${(s[idName] as unknown[]).join(", ")})`).join("; ") || "no types listed"}. For a size in 평, take the ㎡ it stands for (24~25평: 59, 33~34평: 84).` };
}

/** What an answer put together from several types says of itself. */
export function sizeNote(n: number, idName: string, asked: readonly SizeType[], all: readonly SizeType[]): string {
  const left = all.filter((t) => !asked.includes(t)), homes = (l: readonly SizeType[]): number => l.reduce((s, t) => s + t.households, 0);
  return `${n} was taken as 전용 ${n}㎡: ${asked.length === 1 ? "its type" : `its ${asked.length} types`} ${asked.map((t) => `${t.name} (${idName} ${String(t.id)})`).join(", ")}`
    + (left.length > 0 ? `. Not included: ${left.map((t) => `${t.name} (${idName} ${String(t.id)})`).join(", ")}, ${homes(left)} of ${homes(all)} households; ask for one by its ${idName}` : "");
}
