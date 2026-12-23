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
