// law.go.kr answers an address that names one article (/법령/민법/제750조) with the whole statute, 180,000 characters for
// the Civil Act: the article asked for is cut out of it.
const LAW = /(?:^|\.)law\.go\.kr$/i, NAMED = /\/(제\d+조(?:의\d+)?)\/?$/;

/** A link that only runs the page's script (a pop-up with the article referred to): its words stay. */
const SCRIPT_LINK = /\[((?:!\[[^\]]*\]\([^)]*\)|[^[\]])*)\]\(javascript:(?:\\.|[^)\\])*\)/g;

/** The address's path and the article it names. */
function named(address: string): { path: string; name: string } | undefined {
  try {
    const u = new URL(address), path = decodeURIComponent(u.pathname), name = LAW.test(u.hostname) ? NAMED.exec(path)?.[1] : undefined;
    return name === undefined ? undefined : { path, name };
  } catch { return undefined; }
}

/**
 * The statute's page with only the article its address names, the one after it (where the article ends) and what stands
 * around the articles: converting all 1,374 of the Civil Act took 14 s for the 200 characters that stay. The page as it
 * is when its markup is not the known one.
 */
export function onlyArticleHtml(address: string, html: string): string {
  const name = named(address)?.name;
  if (name === undefined) return html;
  // Each article is a <div class="pgroup"> of its own, one after the other: a part reaches to the next one's start.
  const parts = html.split(/(?=<div class="pgroup"[ >])/);
  const at = parts.findIndex((p, i) => i > 0 && new RegExp(`<label[^>]*>\\s*${name}[\\s(]`).test(p));
  return at < 0 ? html : parts.filter((_, i) => i === 0 || i === at || i === at + 1 || i === parts.length - 1).join("");
}

export function lawArticle(address: string, markdown: string): { markdown: string; note: string } | undefined {
  const asked = named(address);
  if (asked === undefined) return undefined;
  const { path, name } = asked;
  const lines = markdown.replace(SCRIPT_LINK, "$1").split("\n");
  // An article begins its line with its number and title: 제750조(불법행위의 내용) ...; a supplementary rule has the same numbers later on.
  const from = lines.findIndex((l) => l.replace(/^[\s#*\\]+/, "").startsWith(`${name}(`) || l.replace(/^[\s#*\\]+/, "").startsWith(`${name} `));
  if (from < 0) return undefined;
  const next = lines.findIndex((l, i) => i > from && /^[\s#*\\]*(?:!\[[^\]]*\]\([^)]*\)\s*)?(?:제\d+조(?:의\d+)?[\s(]|제\d+(?:편|장|절|관)\s|부\s*칙)/.test(l));
  const law = path.replace(NAMED, "").split("/").pop() ?? "";
  const force = lines.slice(0, from).find((l) => l.includes("시행 "));
  return {
    markdown: [...(law ? [`# ${law}`] : []), ...(force !== undefined ? [force.replace(/^.*?(?=\\?\[시행 )/, "").replace(/\\([[\]])/g, "$1").trim()] : []), lines.slice(from, next < 0 ? undefined : next).join("\n").trim()].join("\n\n"),
    note: `only ${name}, as the address asks; for the whole statute read the address without /${name}`,
  };
}
