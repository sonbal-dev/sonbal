// 지표누리 answers with a web page made for people: a table or a text between menus. The caller gets what stands in it.
import type { ConnectorModule } from "../src/connectors/api.js";
import { convert } from "../src/web/convert/index.js";

const read: NonNullable<ConnectorModule["around"]>[string] = async (run, args) => {
  const r = await run(args);
  if (!r.ok || typeof r.data !== "string" || !/<html/i.test(r.data)) return r;
  // In the convert worker: its time limit, and the parsers stay out of the daemon bundle.
  try {
    const bytes = new TextEncoder().encode(r.data);
    const text = (await convert("html", bytes, { baseUrl: "https://www.index.go.kr/", mode: "full", contentType: "text/html; charset=utf-8" })).markdown.trim();
    return text === "" ? r : { ...r, data: text };
  } catch (e) {
    const why = `the page's HTML as it came: it could not be made into text (${e instanceof Error ? e.message : String(e)})`;
    return { ...r, note: r.note ? `${r.note}; ${why}` : why };
  }
};
export const indexgo: ConnectorModule = { around: { table: read, meaning: read } };
