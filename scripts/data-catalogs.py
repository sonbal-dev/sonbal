# Generates connectors/<id>.apis.json (or connectors/<id>/apis.json) for data providers: the providers' own lists of
# API functions that describe(connector, search) and find search (CatalogEntry in src/connectors/api.ts).
#
# Usage: scripts/catalog-sources.py downloads the sources into one folder, then
#   python -I -X utf8 scripts/data-catalogs.py <that folder> <output folder>
# Sources (only identifiers and short labels are taken):
#   data/coingecko.json     docs.coingecko.com/openapi-specs/pro-api.json (CoinGecko's OpenAPI file)
#   data/twelvedata.json    api.twelvedata.com/doc/swagger/openapi.json
#   data/deribit.json       docs.deribit.com/specifications/deribit_openapi.json
#   data/dbnomics.json      api.db.nomics.world/v22/apispec_1.json
#   data/treasury.json      api.fiscaldata.treasury.gov/services/dtg/metadata/ (every dataset table and its fields)
#   data/fred.html          fred.stlouisfed.org/docs/api/fred/ (the endpoint list)
#   data/alphavantage.html  www.alphavantage.co/documentation/ (one page, one section per function)
#   data/krx.html, krx/     openapi.krx.co.kr's service list and each API's page
#   data/opendart.html, opendart/  opendart.fss.or.kr's six guide group pages and each API's page
#   ex-massive, ex-idx      massive.com/docs/llms.txt and its REST reference pages (Markdown)
#   dl-finnhub-python       github.com/Finnhub-Stock-API/finnhub-python (Apache-2.0) finnhub/client.py
#   data/cmc.json           coinmarketcap.com/api/documentation/openapi.json (CoinMarketCap's OpenAPI file)
#   data/openrouter.json    openrouter.ai/openapi.json (OpenRouter's OpenAPI file)
#   data/tiingo-docs.js     the documentation module of www.tiingo.com/documentation (its pages' text)
# A provider whose source is missing or changed its format fails alone: the others are still written, and the exit
# code is 1. scripts/update-catalogs.py keeps a list whose generator failed.
import datetime, glob, html, json, os, re, subprocess, sys, urllib.parse

S, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
TODAY = datetime.date.today().isoformat()
D = os.path.join(S, "data")
failed = []


def short(t, n=60):
    t = re.sub(r"<[^>]+>|\*\*|`", " ", t or "")
    return re.sub(r"\s+", " ", html.unescape(t)).strip()[:n]


def entry(id_, method, path, name, group, fields, doc=None):
    e = {"id": id_, "method": method.upper(), "path": path, "name": short(name) or id_, "group": group, "fields": fields}
    if doc:
        e["doc"] = doc
    return e


def save(name, rows, source):
    if not rows:
        raise SystemExit(f"{name}: no entries (did the source change its format?)")
    seen, out = set(), []
    for r in sorted(rows, key=lambda r: (r["path"], r["method"], r["id"])):
        k = (r["id"], r["method"], r["path"])
        if k not in seen:
            seen.add(k)
            out.append(r)
    with open(os.path.join(OUT, name), "w", encoding="utf-8", newline="\n") as f:
        head = json.dumps({"as_of": TODAY, "source": source}, ensure_ascii=False)[:-1]
        f.write(head + ',"apis":[\n' + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in out) + "\n]}\n")
    print(name, len(out))


def read(path):
    return open(os.path.join(S, path), encoding="utf-8").read()


def git_version(folder, label):
    try:
        out = subprocess.run(["git", "-C", os.path.join(S, folder), "log", "-1", "--format=%h %cs"], capture_output=True, text=True, check=True).stdout.split()
        return f"{label} {out[0]} ({out[1]})"
    except (subprocess.CalledProcessError, FileNotFoundError, IndexError):
        return f"{label} (read {TODAY})"


def openapi(file, prefix=None, group_of=None, doc_of=None, fields_from_body=False):
    """Entries from an OpenAPI file. prefix: what goes before each path (default: the server address's path)."""
    spec = json.loads(read(file))
    if prefix is None:
        prefix = re.sub(r"^https?://[^/]+", "", (spec.get("servers") or [{"url": ""}])[0]["url"]).rstrip("/")
    rows = []
    for path, ops in spec.get("paths", {}).items():
        shared = ops.get("parameters", [])
        for method, op in ops.items():
            if method not in ("get", "post", "put", "delete", "patch"):
                continue
            fields = {}
            for p in shared + op.get("parameters", []):
                if "$ref" in p:
                    ref = spec
                    for part in p["$ref"].lstrip("#/").split("/"):
                        ref = ref.get(part, {})
                    p = ref
                if p.get("in") in ("query", "path") and p.get("name"):
                    fields[p["name"]] = short(p.get("description", ""), 30) + ("*" if p.get("required") else "")
            if fields_from_body:
                body = op.get("requestBody", {}).get("content", {})
                schema = next(iter(body.values()), {}).get("schema", {}) if body else {}
                if "$ref" in schema:
                    schema = spec.get("components", {}).get("schemas", {}).get(schema["$ref"].split("/")[-1], {})
                for k, v in schema.get("properties", {}).items():
                    fields[k] = short(v.get("description", "") if isinstance(v, dict) else "", 30) + ("*" if k in schema.get("required", []) else "")
            name = op.get("summary") or op.get("description") or op.get("operationId") or path
            rows.append(entry(op.get("operationId") or path, method, prefix + path, name,
                              group_of(op) if group_of else ((op.get("tags") or ["api"])[0]), fields, doc_of(op) if doc_of else None))
    return rows


def provider(fn):
    """Runs one provider's generator; a failure is reported and the others go on."""
    try:
        fn()
    except (Exception, SystemExit) as e:  # noqa: BLE001 - any failure of one source (save's "no entries" too) keeps the others
        failed.append(f"{fn.__name__}: {type(e).__name__}: {e}")


@provider
def coingecko():
    # The connector's paths carry /api/v3 (the same on the free and the Pro host).
    rows = openapi("data/coingecko.json", "/api/v3", group_of=lambda op: (op.get("x-mint", {}).get("href", "/reference/x").split("/")[2].split("-")[0]),
                   doc_of=lambda op: "https://docs.coingecko.com" + op["x-mint"]["href"] if op.get("x-mint", {}).get("href") else None)
    save("coingecko.json", rows, f"docs.coingecko.com/openapi-specs/pro-api.json (read {TODAY})")


@provider
def twelvedata():
    rows = openapi("data/twelvedata.json", "", group_of=lambda op: op.get("x-group") or (op.get("tags") or ["api"])[0],
                   doc_of=lambda op: f"https://twelvedata.com/docs#{op['x-url-hash']}" if op.get("x-url-hash") else None)
    save("twelvedata.json", rows, f"api.twelvedata.com/doc/swagger/openapi.json (read {TODAY})")


@provider
def deribit():
    # The file's server is the test network; the connector's paths start with /api/v2 on either.
    rows = openapi("data/deribit.json", "/api/v2", group_of=lambda op: next((t for t in op.get("tags", []) if t not in ("Public", "Private")), "api"),
                   doc_of=lambda op: "https://docs.deribit.com" + op["x-mint"]["href"] if op.get("x-mint", {}).get("href") else None)
    for r in rows:
        r["id"] = r["path"].removeprefix("/api/v2/")
        r["name"] = r["name"] if r["name"] != r["id"] else r["id"]
    save("deribit.json", rows, f"docs.deribit.com/specifications/deribit_openapi.json (read {TODAY})")


@provider
def dbnomics():
    save("dbnomics.json", openapi("data/dbnomics.json", "/v22", group_of=lambda op: "dbnomics"), f"api.db.nomics.world/v22/apispec_1.json (read {TODAY})")


@provider
def treasury():
    rows = []
    for ds in json.loads(read("data/treasury.json")):
        for api in ds.get("apis", []):
            path = api.get("endpoint_txt") or ""
            if not path.startswith("/services/api/fiscal_service/"):
                continue
            fields = {f["column_name"]: short(f.get("pretty_name") or f.get("definition", ""), 30) for f in (api.get("fields") or [])[:25]}
            rows.append(entry(path.rsplit("/", 1)[-1], "GET", path, api.get("table_name", ""), short(ds.get("title", ""), 40), fields,
                              f"https://fiscaldata.treasury.gov/datasets/{ds['dataset_path'].strip('/')}/" if ds.get("dataset_path") else None))
    save("treasury.json", rows, f"api.fiscaldata.treasury.gov/services/dtg/metadata/ (read {TODAY})")


@provider
def fred():
    text, rows, group = read("data/fred.html"), [], "fred"
    for m in re.finditer(r"<h4>([^<]+)</h4>|<a href=\"([a-z_]+\.html)\" name=\"[^\"]*\">(fred/[a-z/_]+)</a>(?:<span[^>]*>\s*-?\s*([^<]*)</span>)?", text):
        if m.group(1):
            group = m.group(1).strip()
            continue
        path = "/" + m.group(3)
        rows.append(entry(m.group(3).removeprefix("fred/"), "GET", path, m.group(4) or m.group(3), group, {},
                          "https://fred.stlouisfed.org/docs/api/fred/" + m.group(2)))
    save("fred.json", rows, f"fred.stlouisfed.org/docs/api/fred/ (read {TODAY})")


@provider
def alphavantage():
    text, rows, group = read("data/alphavantage.html"), [], "alphavantage"
    # The page comes as Markdown: "## <section>", then "#### <FUNCTION> ..." with its required and optional parameters.
    for part in re.split(r"\n(?=#{2,4} )", text):
        h = re.match(r"(#{2,4}) (.+)", part)
        if not h:
            continue
        if h.group(1) == "##":
            group = h.group(2).strip()
            continue
        fn = re.search(r"`function=([A-Z0-9_]+)`", part)
        if h.group(1) != "####" or not fn:
            continue
        fields = {}
        for kind, name in re.findall(r"❚ (Required|Optional): `([a-zA-Z_]+)`", part):
            if name not in ("function", "apikey"):
                fields[name] = "*" if kind == "Required" else ""
        desc = next((l for l in part.split("\n")[1:] if l.strip() and not l.startswith("#")), "")
        title = h.group(2).replace("\\_", "_").split(" Trending")[0].split(" Premium")[0].strip()
        rows.append(entry(fn.group(1), "GET", "/query", f"{title}: {desc}", group, {"function": f"{fn.group(1)}*", **fields}))
    save("alphavantage.json", rows, f"www.alphavantage.co/documentation/ (read {TODAY})")


@provider
def krx():
    rows, index = [], read("data/krx.html")
    names = {m.group(2): (short(m.group(3)), short(m.group(4), 80), m.group(1)) for m in re.finditer(r"href=\"(/contents/OPP/USES/service/OPPUSES\d+_S2\.cmd\?BO_ID=(\w+))\" class=\"link\">([^<]+)</a></td>\s*<td>([^<]*)</td>", index)}
    groups, group = {}, "krx"
    for m in re.finditer(r"<td rowspan=\"\d+\" class=\"aC\">([^<]+)</td>|BO_ID=(\w+)\"", index):
        if m.group(1):
            group = m.group(1).strip()
        elif m.group(2):
            groups[m.group(2)] = group
    for f in sorted(glob.glob(os.path.join(D, "krx", "*.html"))):
        bo = os.path.basename(f)[:-5].split("_")[-1]
        page = open(f, encoding="utf-8").read()
        p = re.search(r"svc/sample/apis/([a-z]+/[a-z0-9_]+)", page)
        if not p:
            continue
        name, desc, link = names.get(bo, (p.group(1), "", ""))
        rows.append(entry(p.group(1), "GET", "/svc/apis/" + p.group(1), f"{name} ({desc})" if desc else name, groups.get(bo, "krx"),
                          {"basDd": "기준일자 YYYYMMDD*"}, "https://openapi.krx.co.kr" + link if link else None))
    save("krx.json", rows, f"openapi.krx.co.kr service list and API pages (read {TODAY})")


@provider
def opendart():
    rows, index = [], read("data/opendart.html")
    names = {}
    for m in re.finditer(r"<td>([^<]+)</td>\s*<td class=\"tl\">[^<]*</td>\s*<td><a href=\"/guide/detail\.do\?apiGrpCd=(DS\d+)&(?:amp;)?apiId=(\d+)\"", index):
        names[m.group(3)] = (short(m.group(1)), m.group(2))
    group_names = dict(re.findall(r"apiGrpCd=(DS\d+)\">([^<]+)</a>", index))
    for f in sorted(glob.glob(os.path.join(D, "opendart", "*.html"))):
        api_id = re.search(r"apiId_(\d+)", os.path.basename(f))
        page = open(f, encoding="utf-8").read()
        # Most answer JSON; the company code list (corpCode) is a zipped XML file only.
        p = re.search(r"https://opendart\.fss\.or\.kr(/api/[A-Za-z0-9_]+)\.json", page) or re.search(r"https://opendart\.fss\.or\.kr(/api/[A-Za-z0-9_]+)\.xml", page)

        if not api_id or not p:
            continue
        ext = ".json" if p.group(0).endswith(".json") else ".xml"
        fields = {}
        table = page[page.find("<caption>요청 인자</caption>"):]
        table = table[:table.find("</table>")]
        for key, label, req in re.findall(r"<tr>\s*<td class=\"tl\">([a-z_]+)</td>\s*<td class=\"tl\">([^<]*)</td>\s*<td>[^<]*</td>\s*<td>([YN])</td>", table):
            if key != "crtfc_key":
                fields[key] = short(label, 30) + ("*" if req == "Y" else "")
        name, grp = names.get(api_id.group(1), (p.group(1), ""))
        rows.append(entry(p.group(1).rsplit("/", 1)[-1], "GET", p.group(1) + ext, name, short(group_names.get(grp, "opendart"), 30), fields,
                          f"https://opendart.fss.or.kr/guide/detail.do?apiGrpCd={grp}&apiId={api_id.group(1)}" if grp else None))
    save("opendart.json", rows, f"opendart.fss.or.kr guide pages (read {TODAY})")


@provider
def massive():
    rows = []
    for f in sorted(glob.glob(os.path.join(S, "ex-massive", "*.md"))):
        text = open(f, encoding="utf-8").read()
        ep = re.search(r"\*\*Endpoint:\*\* `(GET|POST|PUT|DELETE) ([^`]+)`", text)
        if not ep:
            continue
        title = re.search(r"^### (.+)$", text, re.M)
        section = re.search(r"^## (.+)$", text, re.M)
        fields = {}
        for name, req, desc in re.findall(r"^\| `([^`]+)` \| [^|]* \| (Yes|No) \| ([^|]*)\|", text, re.M):
            if not re.search(r"\.(any_of|gt|gte|lt|lte)$", name):   # a filter's variants: the field alone is enough
                fields[name] = short(desc, 30) + ("*" if req == "Yes" else "")
        page = re.sub(r"\.md$", "", "https://massive.com/docs/rest/" + os.path.basename(f).split("_docs_rest_", 1)[-1][:-3].replace("_", "/"))
        rows.append(entry(ep.group(2), ep.group(1), ep.group(2), title.group(1) if title else ep.group(2), section.group(1).strip() if section else "massive", fields, page))
    save("massive.json", rows, f"massive.com/docs/llms.txt REST pages (read {TODAY})")


@provider
def finnhub():
    text, rows = read("dl-finnhub-python/finnhub/client.py"), []
    for m in re.finditer(r"\n    def (\w+)\(self,?([^)]*)\):\n(.*?)(?=\n    def |\Z)", text, re.S):
        body = m.group(3)
        p = re.search(r"self\._get\(\s*\"([^\"]+)\"", body) or re.search(r"self\._get\(\s*f\"([^\"]+)\"", body)
        if not p:
            continue
        fields = {}
        for a in m.group(2).split(","):
            a = a.strip()
            if a and not a.startswith(("*", "_")):
                fields[a.split("=")[0].strip()] = "" if "=" in a else "*"
        for k in re.findall(r"\"(\w+)\":", body):
            fields.setdefault(k, "")
        path = "/api/v1" + re.sub(r"\{(\w+)\}", r"{\1}", p.group(1))
        rows.append(entry(m.group(1), "GET", path, m.group(1).replace("_", " "), path.split("/")[3], fields))
    save("finnhub.json", rows, git_version("dl-finnhub-python", "github.com/Finnhub-Stock-API/finnhub-python"))


@provider
def cmc():
    # Each tag's description links its endpoints to their place in the reference: path -> page#anchor.
    spec = json.loads(read("data/cmc.json"))
    href = {}
    for t in spec.get("tags", []):
        for path, link in re.findall(r"\[(/v\d+/[^\]]+)\]\((/pro-api-reference/[^)]+)\)", t.get("description", "")):
            href.setdefault(path, "https://coinmarketcap.com/api/documentation" + link)
    rows = openapi("data/cmc.json", "", group_of=lambda op: (op.get("tags") or ["api"])[0])
    for r in rows:
        if r["path"] in href:
            r["doc"] = href[r["path"]]
        if r["group"] == "Deprecated":
            r["name"] = short("(deprecated) " + r["name"])
    save("cmc.json", rows, f"coinmarketcap.com/api/documentation/openapi.json (read {TODAY})")


@provider
def openrouter():
    # Paths under /api/alpha/ are listed with their whole address and repeat a released endpoint: left out.
    rows = [r for r in openapi("data/openrouter.json", fields_from_body=True) if not r["path"].startswith("/api/v1/api/")]
    save("openrouter.json", rows, f"openrouter.ai/openapi.json (read {TODAY})")


# Tiingo's documentation pages, by the address's first part (after /tiingo/ where it has one).
TIINGO_DOCS = {
    "daily": "end-of-day", "news": "news", "crypto": "crypto", "fx": "forex", "iex": "iex", "boats": "boats",
    "equity": "equity-realtime-stock-data", "fundamentals": "fundamentals", "funds": "mutual-fund-and-etf-fees",
    "distributions": "corporate-actions/dividends", "distribution-yield": "corporate-actions/dividends",
    "splits": "corporate-actions/splits", "utilities": "utilities/search",
}


@provider
def tiingo():
    # The documentation module's text nodes hold each endpoint as "# Name" and the address under it. Addresses with
    # <placeholders> are the endpoints; one with a concrete value where a placeholder address matches is an example.
    text, found = read("data/tiingo-docs.js"), []
    for m in re.finditer(r'_uU\(\d+,("(?:[^"\\]|\\.)*")\)', text):
        block = json.loads(m.group(1))
        if "api.tiingo.com/" not in block:
            continue
        name = None
        for line in (x.strip() for x in block.split("\n")):
            if line.startswith("#"):
                name = line.lstrip("# ").strip()
            elif line.startswith("https://api.tiingo.com/") and name:
                found.append((name, line))
    if not found:
        raise SystemExit("no endpoints in the documentation module")
    paths = {}
    for name, url in found:
        path, _, query = url.removeprefix("https://api.tiingo.com").partition("?")
        path = re.sub(r"<(\w+)>", r"{\1}", path.rstrip("/") or "/")
        item = paths.setdefault(path, {"names": [], "fields": {}})
        item["names"].append((bool(query), name))
        for k in re.findall(r"\{(\w+)\}", path):
            item["fields"][k] = "*"
        for k, v in urllib.parse.parse_qsl(query):
            if k != "token":
                item["fields"].setdefault(k, "e.g. " + short(v.replace("<", "").replace(">", ""), 25))
    shape = lambda p: re.sub(r"\{\w+\}", "{}", p)
    templates = [re.compile("^" + re.escape(shape(p)).replace(r"\{\}", "[^/]+") + "$") for p in paths if "{" in p]
    rows, shapes = [], set()
    for path, item in paths.items():
        if "{" not in path and any(t.match(path) for t in templates):
            continue  # an example of a placeholder address
        if shape(path) in shapes:
            continue  # the same address with another placeholder name (permaTicker for ticker)
        shapes.add(shape(path))
        # The first heading over the address, skipping joiners ("or") and notes about a parameter ("Both endpoints ...").
        name = next((n for _, n in item["names"] if len(n) > 3 and not n.startswith("Both ")), path.strip("/").split("/")[-1])
        name = re.sub(r"^To (?:request|obtain|gather|see) |,? use (?:the following REST|this) endpoint.*$", "", name).strip(" :")
        parts = path.strip("/").split("/")
        group = parts[1] if parts[0] == "tiingo" and len(parts) > 1 else parts[0]
        page = TIINGO_DOCS.get(parts[-1]) if group == "corporate-actions" else TIINGO_DOCS.get(group)
        rows.append(entry(path.strip("/").replace("/", "_").replace("{", "").replace("}", ""), "GET", path, name[:1].upper() + name[1:], group,
                          item["fields"], f"https://www.tiingo.com/documentation/{page}" if page else None))
    save("tiingo.json", rows, f"www.tiingo.com/documentation (its documentation module, read {TODAY})")


if failed:
    sys.exit("failed: " + "; ".join(failed))
