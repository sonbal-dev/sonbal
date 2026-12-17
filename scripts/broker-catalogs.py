# Generates connectors/{kiwoom,dbsec,nhplug,kis}/apis.json, the brokers' own lists of API functions that
# describe(connector, search) and find search (CatalogEntry in src/connectors/api.ts).
#
# Usage: clone the official repositories into one folder (scripts/catalog-sources.py downloads them all), then
#   python -I -X utf8 scripts/broker-catalogs.py <that folder> <output folder>
# and copy <output folder>/<id>.json to connectors/<id>/apis.json.
#   kiwoom-src            github.com/Kiwoom-Securities/Kiwoom-REST-API (Apache-2.0)   kiwoom/_data/kiwoom_api_spec.json
#   dbsec-src             github.com/DBsecurities/dbsec-open-api (MIT)              dbsec_sdk/apis/*/endpoints.py
#   dl-nhmcp/nhplug-mcp   github.com/PLUG-OpenAPI/nhplug-mcp (MIT)                  specs/*.openapi.json
#   dl-kis/open-trading-api  github.com/koreainvestment/open-trading-api (no license file; only identifiers are
#                         taken: TR ids, paths, function names, parameter names and their short labels)
# Each file is {as_of, source, apis} (see scripts/exchange-catalogs.py); the connector's docs stand for the list's docs.
import datetime, json, re, subprocess, sys, glob, os
S, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
TODAY = datetime.date.today().isoformat()
def version(folder, label):
    try:
        out = subprocess.run(["git", "-C", os.path.join(S, folder), "log", "-1", "--format=%h %cs"], capture_output=True, text=True, check=True).stdout.split()
        return f"{label} {out[0]} ({out[1]})"
    except (subprocess.CalledProcessError, FileNotFoundError, IndexError):
        return f"{label} (read {TODAY})"
def short(t, n=40):
    t = re.sub(r"\s+", " ", (t or "")).strip()
    t = t.split(" / ")[0].split(" — ")[0]
    return t[:n]
def save(name, rows, source):
    if not rows:
        raise SystemExit(f"{name}: no entries (did the source change its format?)")
    rows.sort(key=lambda r: (r["path"], r["id"]))
    with open(os.path.join(OUT, name), "w", encoding="utf-8", newline="\n") as f:
        head = json.dumps({"as_of": TODAY, "source": source}, ensure_ascii=False)[:-1]
        f.write(head + ',"apis":[\n' + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in rows) + "\n]}\n")
    print(name, len(rows))

# Kiwoom (Apache-2.0): kiwoom/_data/kiwoom_api_spec.json
d = json.load(open(f"{S}/kiwoom-src/kiwoom/_data/kiwoom_api_spec.json", encoding="utf-8"))
rows = []
for key, a in d["apis"].items():
    m = a["meta"]
    menu = [x.strip() for x in m.get("메뉴 위치", "").split(">")]
    fields = {}
    for e in a.get("request", {}).get("body", []) or []:
        if e.get("depth", 0) == 0 and not e.get("is_section") and e.get("element"):
            fields[e["element"]] = short(e.get("한글명", "")) + ("*" if e.get("required") == "Y" else "")
    rows.append({"id": m["API ID"], "method": m.get("Method", "POST"), "path": m["URL"], "name": m.get("API 명", ""), "group": " > ".join(menu[:2]), "fields": fields})
save("kiwoom.json", rows, version("kiwoom-src", "github.com/Kiwoom-Securities/Kiwoom-REST-API"))

# DB (MIT): dbsec_sdk/apis/*/endpoints.py docstrings
rows = []
for f in glob.glob(f"{S}/dbsec-src/dbsec_sdk/apis/*/endpoints.py"):
    group = os.path.basename(os.path.dirname(f))
    src = open(f, encoding="utf-8").read()
    for m in re.finditer(r'def (\w+)\(\s*self,(.*?)\)\s*->\s*\w+:\s*"""(.*?)"""', src, re.S):
        doc = m.group(3)
        head = re.match(r"\s*(.+?) \((\w+)\)\.", doc)
        ep = re.search(r"엔드포인트:\s*(\w+)\s+(\S+)", doc)
        if not head or not ep: continue
        args = {}
        a = re.search(r"Args:\n(.*?)(?:\n\s*\n|\n\s*Returns:)", doc, re.S)
        if a:
            for line in a.group(1).splitlines():
                mm = re.match(r"\s*(\w+):\s*(.*)", line)
                if mm and mm.group(1) not in ("cont_yn", "cont_key"): args[mm.group(1)] = short(mm.group(2))
        rows.append({"id": head.group(2), "method": ep.group(1), "path": ep.group(2), "name": head.group(1).strip(), "group": group, "fields": args})
save("dbsec.json", rows, version("dbsec-src", "github.com/DBsecurities/dbsec-open-api"))

# NH (MIT): nhplug-mcp/specs/*.openapi.json
rows = []
for f in glob.glob(f"{S}/dl-nhmcp/nhplug-mcp/specs/*.openapi.json"):
    d = json.load(open(f, encoding="utf-8"))
    for p, ops in d["paths"].items():
        for meth, op in ops.items():
            sch = op.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema", {})
            inp = sch.get("properties", {}).get("Input_0", {})
            req = set(inp.get("required", []))
            fields = {k: short(v.get("description", "")) + ("*" if k in req else "") for k, v in inp.get("properties", {}).items()}
            rows.append({"id": op.get("operationId", ""), "method": meth.upper(), "path": p, "name": op.get("summary", ""), "group": (op.get("tags") or [""])[0], "fields": fields})
save("nhplug.json", rows, version("dl-nhmcp/nhplug-mcp", "github.com/PLUG-OpenAPI/nhplug-mcp"))

# KIS (koreainvestment/open-trading-api, examples_llm): identifiers only (ids, paths, names, parameter names)
rows = []
for f in glob.glob(f"{S}/dl-kis/open-trading-api/examples_llm/*/*/*.py"):
    if os.path.basename(f).startswith("chk_"): continue
    src = open(f, encoding="utf-8").read()
    url = re.search(r'^API_URL\s*=\s*"([^"]+)"', src, re.M)
    if not url or "/oauth2/" in url.group(1): continue
    head = re.search(r"^# \[([^\]]+)\]\s*(.+?)\s*$", src, re.M)
    ids = sorted(set(re.findall(r'tr_id\s*=\s*"([A-Z0-9]+)"', src)))
    sig = re.search(r"^def \w+\((.*?)\)\s*->", src, re.S | re.M)
    fields = {}
    if sig:
        for mm in re.finditer(r"^\s*(\w+)\s*:\s*[^,#\n]+,?\s*#\s*(.+)$", sig.group(1), re.M):
            if mm.group(1) in ("tr_cont", "dataframe", "depth", "max_depth", "env_dv"): continue
            fields[mm.group(1)] = short(mm.group(2))
    name = head.group(2) if head else os.path.basename(f)[:-3]
    name = re.sub(r"\[[^\]]*\]$", "", name.split(">")[-1]).strip()
    group = head.group(1) if head else os.path.basename(os.path.dirname(os.path.dirname(f)))
    method = "POST" if re.search(r"postFlag\s*=\s*True", src) else "GET"
    rows.append({"id": "/".join(ids) or os.path.basename(f)[:-3], "method": method, "path": url.group(1), "name": name, "group": group, "fields": fields})
save("kis.json", rows, version("dl-kis/open-trading-api", "github.com/koreainvestment/open-trading-api"))
