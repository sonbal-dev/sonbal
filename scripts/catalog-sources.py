# Downloads the sources of the built-in API lists (connectors/*/apis.json) into one folder, in the layout
# scripts/broker-catalogs.py and scripts/exchange-catalogs.py read:
#   python -I -X utf8 scripts/catalog-sources.py <folder>
# Git sources are shallow clones (sparse where a repository is large). Upbit's and Bithumb's API reference pages are
# read from the providers' llms.txt indexes as Markdown, one page at a time; Massive's REST pages too. Data providers'
# OpenAPI files and documentation pages go into <folder>/data. Nothing here needs a key.
import http.cookiejar, os, re, subprocess, sys, time, urllib.parse, urllib.request

S = sys.argv[1]
os.makedirs(S, exist_ok=True)

# folder -> (repository, sparse paths or None)
REPOS = {
    "dl-bjs": ("https://github.com/binance/binance-connector-js", ["/clients/*/src/rest-api/modules/"]),
    "dl-pybit": ("https://github.com/bybit-exchange/pybit", None),
    "dl-python-okx": ("https://github.com/okxapi/python-okx", None),
    "dl-hyperliquid-python-sdk": ("https://github.com/hyperliquid-dex/hyperliquid-python-sdk", None),
    "dl-api-docs": ("https://github.com/DefiLlama/api-docs", ["/defillama-openapi-free.json"]),
    "kiwoom-src": ("https://github.com/Kiwoom-Securities/Kiwoom-REST-API", None),
    "dbsec-src": ("https://github.com/DBsecurities/dbsec-open-api", None),
    "dl-nhmcp/nhplug-mcp": ("https://github.com/PLUG-OpenAPI/nhplug-mcp", None),
    "dl-kis/open-trading-api": ("https://github.com/koreainvestment/open-trading-api", ["/examples_llm/"]),
    "dl-finnhub-python": ("https://github.com/Finnhub-Stock-API/finnhub-python", None),
}
# provider -> (llms.txt, the part of a page address that marks an API reference page)
INDEXES = {
    "upbit": ("https://docs.upbit.com/kr/llms.txt", "/reference/"),
    "bithumb": ("https://apidocs.bithumb.com/llms.txt", "/reference/"),
    "massive": ("https://massive.com/docs/llms.txt", "/docs/rest/"),
}
# Data providers' own machine-readable definitions (OpenAPI files, a dataset catalog) and documentation pages:
# file under <folder>/data/ -> address. scripts/data-catalogs.py reads them.
FILES = {
    "coingecko.json": "https://docs.coingecko.com/openapi-specs/pro-api.json",
    "twelvedata.json": "https://api.twelvedata.com/doc/swagger/openapi.json",
    "deribit.json": "https://docs.deribit.com/specifications/deribit_openapi.json",
    "dbnomics.json": "https://api.db.nomics.world/v22/apispec_1.json",
    "treasury.json": "https://api.fiscaldata.treasury.gov/services/dtg/metadata/",
    "fred.html": "https://fred.stlouisfed.org/docs/api/fred/",
    "alphavantage.html": "https://www.alphavantage.co/documentation/",
    "krx.html": "https://openapi.krx.co.kr/contents/OPP/INFO/service/OPPINFO004.cmd",
    "openrouter.json": "https://openrouter.ai/openapi.json",
    "cmc.json": "https://coinmarketcap.com/api/documentation/openapi.json",
}
# A plain client name: OpenDART turns away a User-Agent that holds an address.
AGENT = "sonbal-catalog-update/1.0"
# OpenDART sends a session cookie and redirects until it comes back.
OPENER = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def git(*args, cwd=None):
    subprocess.run(["git", *args], cwd=cwd, check=True, stdout=subprocess.DEVNULL)


def clone(folder, repo, sparse):
    dest = os.path.join(S, folder)
    if os.path.isdir(os.path.join(dest, ".git")):
        git("fetch", "--depth", "1", "origin", cwd=dest)
        git("reset", "--hard", "FETCH_HEAD", cwd=dest)
        return
    os.makedirs(os.path.dirname(dest) or S, exist_ok=True)
    if sparse:
        git("clone", "--depth", "1", "--filter=blob:none", "--no-checkout", repo, dest)
        git("sparse-checkout", "set", "--no-cone", *sparse, cwd=dest)
        git("checkout", cwd=dest)
    else:
        git("clone", "--depth", "1", repo, dest)


def page_name(url):
    """The file a page is kept in; exchange-catalogs.py matches a page to its index line by this name's end."""
    return re.sub(r"[^a-zA-Z0-9가-힣._-]+", "_", url)[-150:] + ".md"


def get(url):
    # Bithumb's page addresses hold Korean words: sent percent-encoded.
    req = urllib.request.Request(urllib.parse.quote(url, safe=":/?&=%#"), headers={"User-Agent": AGENT, "Accept": "text/markdown, text/plain, */*"})
    with OPENER.open(req, timeout=60) as r:
        return r.read().decode("utf-8")


def pages(provider, index_url, marker):
    idx_dir, out_dir = os.path.join(S, "ex-idx"), os.path.join(S, f"ex-{provider}")
    os.makedirs(idx_dir, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)
    index = get(index_url)
    with open(os.path.join(idx_dir, page_name(index_url)), "w", encoding="utf-8", newline="\n") as f:
        f.write(index)
    urls = sorted({u for u in re.findall(r"\((https://[^)\s]+\.md)\)", index) if marker in u})
    if not urls:
        raise SystemExit(f"{provider}: no reference pages in {index_url}")
    for u in urls:
        with open(os.path.join(out_dir, page_name(u)), "w", encoding="utf-8", newline="\n") as f:
            f.write(get(u))
        time.sleep(0.5)   # one page at a time, slowly
    print(provider, len(urls), "pages")


# One source that cannot be read fails only the lists made from it: the others are still downloaded.
failed = []
for folder, (repo, sparse) in REPOS.items():
    try:
        clone(folder, repo, sparse)
        print(folder, "ok")
    except (subprocess.CalledProcessError, OSError) as e:
        failed.append(f"{folder}: {e}")
for provider, (index_url, marker) in INDEXES.items():
    try:
        pages(provider, index_url, marker)
    except (OSError, SystemExit, UnicodeDecodeError) as e:
        failed.append(f"{provider}: {e}")
os.makedirs(os.path.join(S, "data"), exist_ok=True)
for name, url in FILES.items():
    try:
        with open(os.path.join(S, "data", name), "w", encoding="utf-8", newline="\n") as f:
            f.write(get(url))
        print(name, "ok")
        time.sleep(0.5)
    except (OSError, UnicodeDecodeError) as e:
        failed.append(f"{name}: {e}")


def crawl(folder, base, index_html, link_re):
    """Each detail page an index page links to, one at a time, into <folder>/data/<folder>/<page id>.html."""
    out = os.path.join(S, "data", folder)
    os.makedirs(out, exist_ok=True)
    links = sorted(set(re.findall(link_re, index_html)))
    if not links:
        raise SystemExit(f"{folder}: no detail pages on its index page")
    for link in links:
        name = re.sub(r"[^A-Za-z0-9]+", "_", link.split("?", 1)[-1])[-80:] + ".html"
        with open(os.path.join(out, name), "w", encoding="utf-8", newline="\n") as f:
            f.write(get(base + link.replace("&amp;", "&")))
        time.sleep(0.5)
    print(folder, len(links), "pages")


# KRX: the service list links each API's page (its path is only there). OpenDART: six group pages, each listing its APIs.
try:
    crawl("krx", "https://openapi.krx.co.kr", open(os.path.join(S, "data", "krx.html"), encoding="utf-8").read(),
          r'/contents/OPP/USES/service/OPPUSES\d+_S2\.cmd\?BO_ID=\w+')
except (OSError, SystemExit, UnicodeDecodeError) as e:
    failed.append(f"krx: {e}")
try:
    groups = "".join(get(f"https://opendart.fss.or.kr/guide/main.do?apiGrpCd=DS00{i}") for i in range(1, 7))
    with open(os.path.join(S, "data", "opendart.html"), "w", encoding="utf-8", newline="\n") as f:
        f.write(groups)
    crawl("opendart", "https://opendart.fss.or.kr", groups, r'/guide/detail\.do\?apiGrpCd=DS\d+&(?:amp;)?apiId=\d+')
except (OSError, SystemExit, UnicodeDecodeError) as e:
    failed.append(f"opendart: {e}")
# Tiingo: the documentation is an Angular app; its pages' text (each endpoint as "# Name" and its address) is in the
# documentation module's script. The page names the runtime script, and the runtime names that module's file.
try:
    shell = get("https://www.tiingo.com/documentation/general/overview")
    runtime = re.search(r'src="(https://apimedia\.tiingo\.com/dist/runtime-es2015\.[0-9a-f]+\.js)"', shell)
    if not runtime:
        raise SystemExit("the page names no runtime script")
    chunk = re.search(r'src_app_api_documentation_documentation_module_ts:"([0-9a-f]+)"', get(runtime.group(1)))
    if not chunk:
        raise SystemExit("the runtime names no documentation module")
    with open(os.path.join(S, "data", "tiingo-docs.js"), "w", encoding="utf-8", newline="\n") as f:
        f.write(get(f"https://apimedia.tiingo.com/dist/src_app_api_documentation_documentation_module_ts-es2015.{chunk.group(1)}.js"))
    print("tiingo-docs.js ok")
except (OSError, SystemExit, UnicodeDecodeError) as e:
    failed.append(f"tiingo: {e}")
if failed:
    sys.exit("could not download: " + "; ".join(failed))
