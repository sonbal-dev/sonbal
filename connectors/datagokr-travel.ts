// datagokr_travel_alert and datagokr_entry_visa: what 외교부 tells a Korean traveller, said so that it cannot be read
// the wrong way round. The list of entry conditions marks every country "Y", those that ask for a visa as well: the
// answer stands in the field beside it, as X. And the special advisories (특별여행주의보) are a list of their own.
import type { ConnectorContext } from "../src/connectors/api.js";
import type { Envelope } from "../src/core/types.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const plain = (v: unknown): string => String(v ?? "").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** The rows of the ministry's answers; one row alone comes as an object. */
function itemsOf(env: Envelope): Obj[] {
  const item = obj(obj(obj(obj(env.data)?.response)?.body)?.items)?.item;
  return (Array.isArray(item) ? item : item === undefined ? [] : [item]).flatMap((x) => { const o = obj(x); return o === undefined ? [] : [o]; });
}
function withItems(env: Envelope, change: (row: Obj) => Obj): Envelope {
  const data = obj(env.data), response = obj(data?.response), body = obj(response?.body), items = obj(body?.items);
  return items === undefined ? env : { ...env, data: { ...data, response: { ...response, body: { ...body, items: { ...items, item: itemsOf(env).map(change) } } } } };
}

/** What the field for ordinary passports says, in words. */
export function ordinaryPassport(cn: unknown): string {
  const t = plain(cn);
  if (/^X/i.test(t)) return `a visa (or electronic visa) is needed before going${t.length > 1 ? `: ${t.slice(1).trim()}` : ""}`;
  if (/\d|복수여권\s*:\s*[O인]/.test(t)) return `no visa needed: ${t}`;
  return "the list does not say whether a visa is needed: do not call it visa-free; look at the country's embassy or immigration site";
}
const VISA_NOTE = "ordinary_passport says whether a visa is needed. The fields ending in _yn are Y for every country and mean nothing. Electronic travel authorisations (ESTA of 미국, ETA of 영국 and 호주, eTA of 캐나다 and others) are mostly not told here, though they must be had before going: check them, and entry rules newer than this list, on the country's official site";
export async function entryVisa(run: (args: Obj) => Promise<Envelope>, args: Obj): Promise<Envelope> {
  const env = await run(args);
  if (!env.ok) return env;
  const out = withItems(env, (r) => ({ country_nm: r.country_nm, ordinary_passport: ordinaryPassport(r.gnrl_pspt_visa_cn), ...r }));
  return itemsOf(out).length > 0 ? { ...out, note: [env.note, VISA_NOTE].filter(Boolean).join("; ") } : env;
}

const SPECIAL_PAGE = "https://www.0404.go.kr/travelAlert/apntStatus/specialTravelCutn";
/** Rows without a region_ty are advisories of earlier times, which the ministry's own page does not show. */
export async function travelAlert(run: (args: Obj) => Promise<Envelope>, args: Obj, ctx: ConnectorContext): Promise<Envelope> {
  const country = String(args.country ?? "").trim().toUpperCase();
  const [env, more] = await Promise.all([run(args), ctx.get("datagokr", "/1262000/SptravelWarningServiceV2/getSptravelWarningListV2", { params: { returnType: "JSON", numOfRows: "300", pageNo: "1", ...(country === "" ? {} : { "cond[country_iso_alp2::EQ]": country }) }, cacheTtl: 3600 })]);
  if (!env.ok) return env;
  const out = withItems(env, (r) => ({ ...r, remark: plain(r.remark) }));
  if (!more.ok) return { ...out, note: [env.note, `special advisories (특별여행주의보) could not be read just now: read_url({url: "${SPECIAL_PAGE}"})`].filter(Boolean).join("; ") };
  const special = itemsOf(more).filter((r) => plain(r.evacuate_region_ty) !== "" && (country === "" || r.country_iso_alp2 === country)).map((r) => ({ country_nm: r.country_nm, country_iso_alp2: r.country_iso_alp2, region_ty: r.evacuate_region_ty, remark: plain(r.evacuate_rcmnd_remark) }));
  return { ...out, special_advisories: special, note: [env.note, special.length > 0 ? "special_advisories (특별여행주의보) are for a sudden danger, for at most 90 days, and stand between level 2 and level 3: tell them with the levels" : "no special advisory (특별여행주의보) is in force for it"].filter(Boolean).join("; ") };
}
