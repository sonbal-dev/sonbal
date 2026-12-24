// Several rules in one question. A sentence is asked about once ("does it fit any of these?") instead of once per rule: a
// third less is sent and the answer comes sooner, with the same mistakes (measured 2026-12-24, the design doc's end).
import type { TextRule } from "./filter.js";

/** Rules asked about as one: `rule` is what the models read, `of` the user's own rules in it (one: the rule itself). */
export interface Joint { rule: TextRule; of: TextRule[] }

/** More in one question was not measured. */
const TOGETHER = 4;

/** Joins the rules that take out alike (the same probability); a rule that only marks is named in the text, so it stays alone. */
export function joinRules(rules: readonly TextRule[]): Joint[] {
  const groups: Array<{ like: string; of: TextRule[] }> = [];
  for (const r of rules) {
    const like = JSON.stringify([r.remove_at, r.unsure_at]);
    const g = r.do === "mark" ? undefined : groups.find((x) => x.like === like && x.of.length < TOGETHER);
    if (g !== undefined) g.of.push(r); else groups.push({ like: r.do === "mark" ? "" : like, of: [r] });
  }
  return groups.map(({ of }) => {
    const first = of[0]!;
    if (of.length === 1) return { rule: first, of };
    const ko = of.some((r) => /[가-힣]/.test(r.text + r.name));
    const text = `${ko ? "다음 가운데 하나에라도 해당하는 말이다." : "It fits at least one of these."} ${of.map((r, n) => `(${n + 1}) ${r.text}`).join(" ")}`;
    return { rule: { name: of.map((r) => r.name).join(" · "), text, do: "remove", ...(first.remove_at !== undefined ? { remove_at: first.remove_at } : {}), ...(first.unsure_at !== undefined ? { unsure_at: first.unsure_at } : {}) }, of };
  });
}
