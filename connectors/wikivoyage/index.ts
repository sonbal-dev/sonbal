// wikivoyage_guide: a guide's text, whole or one of its sections. A country's guide has a hundred thousand characters, and
// what a traveller asks (the visa, the way in from the airport) stands in one part of it.
import { koreanPlace } from "../../src/connectors/place-name.js";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";

const INPUT: Record<string, InputField> = {
  title: { type: "string", required: true, description: "Exact title in English, a country, region or city, e.g. Vietnam, Kyoto (search finds it)" },
  section: { type: "string", description: "One part only, with what is under it: Get in (visa and entry rules, airports, trains), Get around, See, Do, Buy (money, prices), Eat, Drink, Sleep, Stay safe, Stay healthy, Respect, Understand, Connect, or a smaller heading such as Visa or By plane. Left out: the whole guide, which is long" },
};

export interface Part { name: string; level: number; text: string }
/** The sections of a plain-text extract ("== Get in ==", "=== By plane ==="), each with what is under it. */
export function parts(text: string): Part[] {
  const heads = [...text.matchAll(/^(={2,6})\s*(.+?)\s*\1\s*$/gm)].map((m) => ({ level: m[1]!.length, name: m[2]!, at: m.index }));
  return heads.map((h, i) => ({ name: h.name, level: h.level, text: text.slice(h.at, heads.slice(i + 1).find((x) => x.level <= h.level)?.at ?? text.length).trim() }));
}
const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const wikivoyage: ConnectorModule = {
  around: {
    // The guides are English: 후쿠오카 found none.
    search: async (run, args, ctx) => {
      const said = String(args.query ?? "").trim(), at = /[가-힣]/.test(said) ? await koreanPlace(ctx, said) : undefined, title = at === "unanswered" ? undefined : at?.english;
      const r = await run(title === undefined ? args : { ...args, query: title });
      if (!r.ok) return r;
      if (title !== undefined) return { ...r, note: [r.note, `searched "${title}", the English name of ${said}`].filter(Boolean).join("; ") };
      return /[가-힣]/.test(said) && Array.isArray(r.data) && r.data.length === 0 ? { ...r, note: `No guide was found: they are in English, and no English name of "${said}" was found. Search with it (Fukuoka, Da Nang).` } : r;
    },
  },
  tools: {
    guide: {
      description: "A Wikivoyage travel guide as plain text, whole or one section: section \"Get in\" has the visa and entry rules of a country and how to get there, \"Get around\" the transport, \"Eat\", \"Sleep\", \"Stay safe\". Give section when the question is about one of these; the whole guide is long (follow page.next_offset).",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const env = await ctx.get("wikivoyage", "/w/api.php", { params: { action: "query", prop: "extracts", explaintext: "1", titles: String(v.value.title), redirects: "1" } });
        if (!env.ok) return env;
        const pages = (env.data as { query?: { pages?: Array<{ title?: string; extract?: string; missing?: boolean }> } } | null)?.query?.pages;
        if (!Array.isArray(pages)) return { ...env, ok: false, cause: "upstream_error", error: "Wikivoyage answered without a page." };
        const page = pages[0], text = page?.extract ?? "";
        if (page === undefined || page.missing === true || text === "") return { ...env, data: [], note: `Wikivoyage has no guide titled "${String(v.value.title)}": titles are English; wikivoyage_search({query: "<place>"}) finds the right one` };
        const all = parts(text), sections = all.filter((p) => p.level === 2).map((p) => p.name);
        if (v.value.section === undefined) return { ...env, data: pages.map(({ title, extract }) => ({ title, extract })), sections } as Envelope;
        const want = plain(String(v.value.section));
        const part = all.find((p) => plain(p.name) === want) ?? all.find((p) => plain(p.name).includes(want)) ?? all.find((p) => want.includes(plain(p.name)));
        if (part === undefined) {
          return { ...env, ok: false, cause: "bad_request", data: undefined, error: `The guide of ${page.title} has no section "${String(v.value.section)}". Its sections: ${all.filter((p) => p.level <= 3).map((p) => p.name).join(", ")}` };
        }
        return { ...env, data: [{ title: page.title, section: part.name, text: part.text }] };
      },
    },
  },
};
