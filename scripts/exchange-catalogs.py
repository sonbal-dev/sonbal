# Generates connectors/<id>/apis.json for exchanges and data providers: the providers' own lists of API functions that
# describe(connector, search) and find search (CatalogEntry in src/connectors/api.ts; the registry reads apis.json
# beside a connector's definition). The brokers' lists come from scripts/broker-catalogs.py.
#
# Usage: put the sources below into one folder (scripts/catalog-sources.py downloads them all), then
#   python -I -X utf8 scripts/exchange-catalogs.py <that folder> <output folder>
# and copy <output folder>/<id>.json to connectors/<id>/apis.json (or connectors/<id>.apis.json beside <id>.yaml).
#   dl-bjs                      github.com/binance/binance-connector-js (MIT)
#                               clients/*/src/rest-api/modules/*.ts (generated from Binance's OpenAPI specs)
#   dl-pybit                    github.com/bybit-exchange/pybit (MIT)                   pybit/*.py
#   dl-python-okx               github.com/okxapi/python-okx (no license file; only identifiers are taken: paths,
#                               function names, parameter names)                          okx/*.py
#   dl-hyperliquid-python-sdk   github.com/hyperliquid-dex/hyperliquid-python-sdk (MIT)  hyperliquid/info.py
#   dl-api-docs                 github.com/DefiLlama/api-docs (MIT)                       defillama-openapi-free.json
#   ex-upbit, ex-bithumb        the providers' API reference pages as Markdown (docs.upbit.com/kr/llms.txt and
#                               apidocs.bithumb.com/llms.txt list them), each with its OpenAPI definition; only
#                               identifiers and short labels are taken
#   ex-idx                      those two llms.txt indexes (their section headings become the groups)
# Each file is {as_of, source, apis}: the date it was generated and the source with its commit (apis.json's header;
# the connector's docs stand for a list's docs). An entry has doc when its source names the function's page.
# scripts/update-catalogs.py runs the download and both generators and keeps a list whose source broke.
import datetime, glob, json, os, re, subprocess, sys
S, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
TODAY = datetime.date.today().isoformat()


def version(folder, label):
    """`label <commit> (<date>)` for a git checkout, else `label (read <today>)`."""
    try:
        out = subprocess.run(["git", "-C", os.path.join(S, folder), "log", "-1", "--format=%h %cs"], capture_output=True, text=True, check=True).stdout.split()
        return f"{label} {out[0]} ({out[1]})"
    except (subprocess.CalledProcessError, FileNotFoundError, IndexError):
        return f"{label} (read {TODAY})"


def short(t, n=60):
    t = re.sub(r"\s+", " ", (t or "")).strip()
    return t[:n]


def save(name, rows, source):
    if not rows:
        raise SystemExit(f"{name}: no entries (did the source change its format?)")
    seen, out = set(), []
    for r in sorted(rows, key=lambda r: (r["path"], r["method"], r["id"])):
        k = (r["id"], r["method"], r["path"])
        if k in seen:
            continue
        seen.add(k)
        out.append(r)
    with open(os.path.join(OUT, name), "w", encoding="utf-8", newline="\n") as f:
        head = json.dumps({"as_of": TODAY, "source": source}, ensure_ascii=False)[:-1]
        f.write(head + ',"apis":[\n' + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in out) + "\n]}\n")
    print(name, len(out))


def entry(id_, method, path, name, group, fields, doc=None):
    e = {"id": id_, "method": method.upper(), "path": path, "name": short(name) or id_, "group": group, "fields": fields}
    if doc:
        e["doc"] = doc
    return e


# Binance: the connector routes these prefixes (connectors/binance/index.ts HOSTS); other hosts (options' eapi) are left out.
BINANCE_PREFIXES = ("/papi/", "/fapi/", "/futures/data/", "/dapi/", "/sapi/", "/api/")
rows = []
for f in sorted(glob.glob(f"{S}/dl-bjs/clients/*/src/rest-api/modules/*-api.ts")):
    client = f.replace("\\", "/").split("/clients/")[1].split("/")[0]
    module = os.path.basename(f)[:-7]
    text = open(f, encoding="utf-8").read()
    # The doc link is on the class method (public async <fn>), not on the request builder that holds the endpoint.
    see_of = dict((m.group(2), m.group(1)) for m in re.finditer(r"@see \{@link (https://\S+)[^}]*\}\s*\*/\s*public async (\w+)\(", text))
    for chunk in text.split("@summary ")[1:]:
        summary = chunk.split("\n", 1)[0]
        f_ = re.search(r"(\w+): async \(", chunk)
        e_ = re.search(r"endpoint: '([^']+)',\s*method: '(\w+)'", chunk)
        if not f_ or not e_:
            continue
        fn, (path, method), doc = f_.group(1), e_.groups(), chunk[:f_.start()]
        if not path.startswith(BINANCE_PREFIXES):
            continue
        fields = {}
        for p in re.finditer(r"@param \{[^}]*\} (\[?)(\w+)\]?", doc):
            opt, name = p.groups()
            if name in ("recvWindow",):
                continue
            fields[name] = "" if opt else "*"
        rows.append(entry(fn, method, path, summary, f"{client} > {module}", fields, see_of.get(fn)))
save("binance.json", rows, version("dl-bjs", "github.com/binance/binance-connector-js"))

# Bybit (pybit): the HTTP methods name an enum member for the path; the enums live in pybit/<area>.py.
paths = {}
for f in glob.glob(f"{S}/dl-pybit/pybit/*.py"):
    cls = None
    for line in open(f, encoding="utf-8"):
        c = re.match(r"class (\w+)\(", line)
        if c:
            cls = c.group(1)
        v = re.match(r"\s+(\w+)\s*=\s*\"(/v5/[^\"]+)\"", line)
        if v and cls:
            paths[f"{cls}.{v.group(1)}"] = v.group(2)
rows = []
for f in sorted(glob.glob(f"{S}/dl-pybit/pybit/_v5_*.py")):
    area = os.path.basename(f)[4:-3]
    text = open(f, encoding="utf-8").read()
    for chunk in text.split("\n    def ")[1:]:
        m = re.match(r"(\w+)\(self[^)]*\)[^:]*:\s*\"\"\"(.*?)\"\"\"(.*)", chunk, re.S)
        if not m:
            continue
        fn, doc, body = m.groups()
        mm = re.search(r"method=\"(\w+)\"", body)
        pm = re.search(r"\{([A-Z]\w*\.[A-Z0-9_]+)\}", body)
        if not mm or not pm or pm.group(1) not in paths:
            continue
        fields = {}
        req = re.search(r"Required args:(.*?)(?:\n\s*\n|Returns:|Additional information)", doc, re.S)
        for line in (req.group(1) if req else "").splitlines():
            a = re.match(r"\s+(\w+) \(([^)]*)\)", line)
            if a:
                fields[a.group(1)] = "*"
        first = doc.strip().splitlines()[0].rstrip(".") if doc.strip() else ""
        link = re.search(r"https://bybit-exchange\.github\.io/docs/v5/\S+", doc)
        rows.append(entry(fn, mm.group(1), paths[pm.group(1)], fn.replace("_", " ") if first.endswith(":") or not first else first, area, fields,
                          link.group(0).rstrip(".,)") if link else None))
save("bybit.json", rows, version("dl-pybit", "github.com/bybit-exchange/pybit"))

# OKX (python-okx): constants hold the paths; each client method sends one of them with GET or POST.
consts = {}
for line in open(f"{S}/dl-python-okx/okx/consts.py", encoding="utf-8"):
    v = re.match(r"(\w+)\s*=\s*'(/api/v5/[^']+)'", line)
    if v:
        consts[v.group(1)] = v.group(2)
rows = []
for f in sorted(glob.glob(f"{S}/dl-python-okx/okx/*.py")):
    area = os.path.basename(f)[:-3]
    text = open(f, encoding="utf-8").read()
    parts = re.split(r"\n(?=\s*def )", text)
    for i, chunk in enumerate(parts):
        m = re.match(r"\s*def (\w+)\(self,?([^)]*)\):(.*)", chunk, re.S)
        if not m:
            continue
        fn, args, body = m.groups()
        prev = (parts[i - 1].rstrip().splitlines() or [""])[-1].strip() if i else ""
        comment = prev[1:].strip() if prev.startswith("#") else ""
        r = re.search(r"_request_with(?:out)?_params\((GET|POST),\s*(\w+)", body)
        if not r or r.group(2) not in consts:
            continue
        fields = {}
        for a in [x.strip() for x in args.split(",") if x.strip()]:
            name = a.split("=")[0].strip()
            fields[name] = "" if "=" in a else "*"
        label = comment if comment and not comment.lower().startswith(("http", "todo")) else fn.replace("_", " ")
        rows.append(entry(fn, r.group(1), consts[r.group(2)], label, area, fields))
save("okx.json", rows, version("dl-python-okx", "github.com/okxapi/python-okx"))

# Hyperliquid: every read is POST /info with a "type"; the id is that type.
rows = []
text = open(f"{S}/dl-hyperliquid-python-sdk/hyperliquid/info.py", encoding="utf-8").read()
for chunk in text.split("\n    def ")[1:]:
    m = re.match(r"(\w+)\(self[^)]*\)[^:]*:\s*(?:\"\"\"(.*?)\"\"\")?(.*)", chunk, re.S)
    if not m:
        continue
    fn, doc, body = m.groups()
    for p in re.finditer(r"self\.post\(\"/info\",\s*(\{[^}]*\})", body):
        t = re.search(r"\"type\":\s*\"(\w+)\"", p.group(1))
        if not t:
            continue
        keys = [k for k in re.findall(r"\"(\w+)\":", p.group(1)) if k != "type"]
        label = (doc or fn).strip().splitlines()[0].rstrip(".")
        rows.append(entry(t.group(1), "POST", "/info", label, "info", {"type": t.group(1) + "*", **{k: "" for k in keys}}))
save("hyperliquid.json", rows, version("dl-hyperliquid-python-sdk", "github.com/hyperliquid-dex/hyperliquid-python-sdk"))

# DefiLlama (free API): only paths the connector routes to the host the spec names (connectors/defillama/connector.yaml routes).
ROUTES = [("/stablecoin", "stablecoins.llama.fi"), ("/prices/", "coins.llama.fi"), ("/chart/", "coins.llama.fi"),
          ("/percentage/", "coins.llama.fi"), ("/batchHistorical", "coins.llama.fi"), ("/pools", "yields.llama.fi"),
          ("/chartLendBorrow", "yields.llama.fi")]
spec = json.load(open(f"{S}/dl-api-docs/defillama-openapi-free.json", encoding="utf-8"))
top = [s["url"] for s in spec.get("servers", [])]
rows, skipped = [], 0
for path, ops in spec["paths"].items():
    for method, op in ops.items():
        if method not in ("get", "post"):
            continue
        servers = [s["url"] for s in op.get("servers", ops.get("servers", []))] or top
        host = re.sub(r"^https?://([^/]+).*", r"\1", servers[0]) if servers else "api.llama.fi"
        routed = next((h for p, h in ROUTES if path.startswith(p)), "api.llama.fi")
        if host != routed:
            skipped += 1
            continue
        fields = {p["name"]: "*" if p.get("required") else "" for p in op.get("parameters", []) if p.get("in") in ("query", "path")}
        rows.append(entry(op.get("operationId") or path, method, path, op.get("summary") or op.get("description", ""), (op.get("tags") or ["defillama"])[0], fields))
print("defillama skipped (other host)", skipped)
save("defillama.json", rows, version("dl-api-docs", "github.com/DefiLlama/api-docs"))


# Upbit and Bithumb: the OpenAPI definition each reference page carries.
def sections(index_file):
    out, sec = {}, ""
    for line in open(index_file, encoding="utf-8"):
        h = re.match(r"#{2,3} (.+)", line)
        if h:
            sec = h.group(1).strip()
        for u in re.findall(r"\((https://[^)\s]+\.md)\)", line):
            out[u] = sec
    return out


def openapi_pages(folder, index_file, provider):
    secs = sections(index_file)
    rows = []
    for f in sorted(glob.glob(f"{folder}/*.md")):
        text = open(f, encoding="utf-8").read()
        m = re.search(r"```json\s*(\{\s*\"openapi\".*?)\n```", text, re.S)
        if not m:
            continue
        try:
            spec = json.loads(m.group(1))
        except ValueError:
            continue
        base = re.sub(r"^https?://[^/]+", "", (spec.get("servers") or [{"url": ""}])[0]["url"]).rstrip("/")
        url = next((u for u in secs if os.path.basename(f).endswith(re.sub(r"[^a-zA-Z0-9가-힣._-]+", "_", u)[-90:] + ".md")), "")
        for path, ops in spec.get("paths", {}).items():
            for method, op in ops.items():
                if method not in ("get", "post", "delete", "put"):
                    continue
                fields = {}
                for p in op.get("parameters", []):
                    if p.get("in") in ("query", "path"):
                        fields[p["name"].rstrip("[]")] = short(p.get("description", ""), 30) + ("*" if p.get("required") else "")
                body = (op.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema", {}))
                for k, v in body.get("properties", {}).items():
                    fields[k] = short(v.get("description", "") if isinstance(v, dict) else "", 30) + ("*" if k in body.get("required", []) else "")
                rows.append(entry(op.get("operationId") or path, method, base + path, op.get("summary", ""), secs.get(url, provider), fields,
                                  url[:-3] if url.endswith(".md") else None))
    return rows


save("upbit.json", openapi_pages(f"{S}/ex-upbit", glob.glob(f"{S}/ex-idx/*upbit*")[0], "upbit"), f"docs.upbit.com/kr/llms.txt reference pages (read {TODAY})")
save("bithumb.json", openapi_pages(f"{S}/ex-bithumb", glob.glob(f"{S}/ex-idx/*bithumb*")[0], "bithumb"), f"apidocs.bithumb.com/llms.txt reference pages (read {TODAY})")
