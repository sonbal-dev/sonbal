// The world's statistics offices lag a country's own: an international series about Korea says, in its answer, where
// Korea publishes the newer figure. Said by the code, on the answer it concerns, because an AI that already has a
// figure does not go on looking.
import type { Core } from "../core/index.js";

const WORLD = /^(?:worldbank|oecd|imf|dbnomics|macro)_/;
const KOREA = /(?:^|[^A-Za-z])(?:KR|KOR)(?:$|[^A-Za-z])/;
/** Korea's own sources, and what to call when their key is there. */
const OWN = [["kosis", 'kosis_search (official statistics)'], ["ecos", 'ecos_series (interest rates, money, prices, GDP)']] as const;

export function homeSource(core: Pick<Core, "registry">, tool: string, args: unknown): string | undefined {
  if (!WORLD.test(tool) || typeof args !== "object" || args === null) return undefined;
  if (!Object.values(args).some((v) => typeof v === "string" && KOREA.test(v))) return undefined;
  const has = OWN.filter(([id]) => core.registry.usable(id)), lacks = OWN.filter(([id]) => !has.some(([h]) => h === id));
  const parts = [
    ...(has.length ? [`call ${has.map(([, how]) => how).join(" or ")}`] : []),
    ...(lacks.length ? [`${lacks.map(([, how]) => how).join(" and ")} ${lacks.length > 1 ? "need keys" : "needs a key"} the user has not added: when the newest value here is missing or old, tell the user so and offer ${lacks.map(([id]) => `secret_request("${id}")`).join(" or ")}`] : []),
  ];
  return `Korea publishes its own figures earlier than this international source. For the newest value, ${parts.join("; ")}.`;
}
