// law.go.kr answers an address that names one article (/법령/민법/제750조) with the whole statute, 180,000 characters for
// the Civil Act: the article asked for is cut out of it.
const LAW = /(?:^|\.)law\.go\.kr$/i, NAMED = /\/(제\d+조(?:의\d+)?)\/?$/;

export function lawArticle(address: string, markdown: string): { markdown: string; note: string } | undefined {
  let u: URL, path: string;
  try { u = new URL(address); path = decodeURIComponent(u.pathname); } catch { return undefined; }
  const name = LAW.test(u.hostname) ? NAMED.exec(path)?.[1] : undefined;
  if (name === undefined) return undefined;
  const lines = markdown.split("\n");
  // An article begins its line with its number and title: 제750조(불법행위의 내용) ...; a supplementary rule has the same numbers later on.
  const from = lines.findIndex((l) => l.replace(/^[\s#*\\]+/, "").startsWith(`${name}(`) || l.replace(/^[\s#*\\]+/, "").startsWith(`${name} `));
  if (from < 0) return undefined;
  const next = lines.findIndex((l, i) => i > from && /^[\s#*\\]*(?:제\d+조(?:의\d+)?[\s(]|제\d+(?:편|장|절|관)\s|부칙)/.test(l));
  const law = path.replace(NAMED, "").split("/").pop() ?? "";
  const force = lines.slice(0, from).find((l) => l.includes("시행 "));
  return {
    markdown: [...(law ? [`# ${law}`] : []), ...(force !== undefined ? [force.trim()] : []), lines.slice(from, next < 0 ? undefined : next).join("\n").trim()].join("\n\n"),
    note: `only ${name}, as the address asks; for the whole statute read the address without /${name}`,
  };
}
