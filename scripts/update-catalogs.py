# Refreshes the built-in API lists (connectors/*/apis.json) from their sources:
#   python -I -X utf8 scripts/update-catalogs.py <work folder> [--no-fetch] [--src <sources folder>]
# 1. scripts/catalog-sources.py downloads the sources into <work>/src (skipped with --no-fetch: they are there).
# 2. scripts/broker-catalogs.py, scripts/exchange-catalogs.py and scripts/data-catalogs.py generate the lists into
#    <work>/out.
# 3. A list is written over the repository's only when its functions changed (the date alone is no change) and it did
#    not shrink below half of the old one (a source that changed its format must not empty a list); a list whose
#    generator failed is kept as it is.
# <work>/summary.md says what changed (added, removed, moved functions) and what failed. The exit code is 1 when
# anything failed, after the good lists are written. .github/workflows/catalogs.yml runs this weekly and opens a PR.
import importlib.util, json, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = os.path.abspath(sys.argv[1])
# --src <folder>: sources already downloaded elsewhere (with --no-fetch).
SRC = os.path.abspath(sys.argv[sys.argv.index("--src") + 1]) if "--src" in sys.argv else os.path.join(WORK, "src")
OUT = os.path.join(WORK, "out")
os.makedirs(OUT, exist_ok=True)
MIN_SHARE = 0.5
failures, changes = [], []


# Loaded by path: python -I leaves this folder off sys.path.
_spec = importlib.util.spec_from_file_location("catalog_limits", os.path.join(os.path.dirname(os.path.abspath(__file__)), "catalog_limits.py"))
catalog_limits = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(catalog_limits)

def run(script, *args):
    r = subprocess.run([sys.executable, "-I", "-X", "utf8", os.path.join(ROOT, "scripts", script), *args],
                       capture_output=True, text=True, encoding="utf-8")
    sys.stdout.write(r.stdout)
    if r.returncode != 0:
        failures.append(f"{script}: {(r.stderr or r.stdout).strip().splitlines()[-1] if (r.stderr or r.stdout).strip() else 'failed'}")
    return r.returncode == 0


def target(cid):
    folder = os.path.join(ROOT, "connectors", cid)
    return os.path.join(folder, "apis.json") if os.path.isdir(folder) else os.path.join(ROOT, "connectors", f"{cid}.apis.json")


def apis_of(path):
    if not os.path.exists(path):
        return []
    data = json.load(open(path, encoding="utf-8"))
    return data["apis"] if isinstance(data, dict) else data


def key(e):
    return (e["id"], e["method"], e["path"])


# A source that could not be downloaded fails only the lists made from it (their generators fail; those lists are kept).
if "--no-fetch" not in sys.argv:
    run("catalog-sources.py", SRC)
if os.path.isdir(SRC):
    run("broker-catalogs.py", SRC, OUT)
    run("exchange-catalogs.py", SRC, OUT)
    run("data-catalogs.py", SRC, OUT)
    for name in sorted(os.listdir(OUT)):
        if not name.endswith(".json"):
            continue
        cid, new_path = name[:-5], os.path.join(OUT, name)
        new, old_path = apis_of(new_path), target(name[:-5])
        old = apis_of(old_path)
        if old and len(new) < len(old) * MIN_SHARE:
            failures.append(f"{cid}: {len(new)} functions against {len(old)} before; the list is kept (did the source change its format?)")
            continue
        new_header = {k: v for k, v in json.load(open(new_path, encoding="utf-8")).items() if k != "apis"}
        old_raw = json.load(open(old_path, encoding="utf-8")) if os.path.exists(old_path) else []
        same_header = isinstance(old_raw, dict) and {k for k in old_raw if k != "apis"} == set(new_header)
        if old == new and same_header:
            continue
        # One id can stand for several paths (Binance's allOrders on spot and futures): a function is its id, method and path.
        old_by_key, new_by_key = {key(e): e for e in old}, {key(e): e for e in new}
        added = sorted(new_by_key.keys() - old_by_key.keys())
        removed = sorted(old_by_key.keys() - new_by_key.keys())
        other = sum(1 for k, e in new_by_key.items() if k in old_by_key and e != old_by_key[k])
        limits = catalog_limits.limit_changes(old, new)
        with open(new_path, encoding="utf-8") as src, open(old_path, "w", encoding="utf-8", newline="\n") as dst:
            dst.write(src.read())
        line = f"- **{cid}**: {len(old)} → {len(new)} functions ({new_header.get('source', '')})"
        for label, keys in (("added", added), ("removed (or moved: see added)", removed)):
            if keys:
                line += f"\n  - {label} ({len(keys)}): " + ", ".join(f"`{m} {p}` ({i})" for i, m, p in keys[:30]) + (" …" if len(keys) > 30 else "")
        if limits:
            line += f"\n  - rate limits changed ({len(limits)}): " + ", ".join(limits[:30]) + (" …" if len(limits) > 30 else "")
        if other > 0:
            line += f"\n  - names, fields, doc links or limits changed: {other}"
        if not (added or removed or other):
            line += "\n  - header only (date and source)"
        changes.append(line)

# The API map (map/apis-guru.json): rebuilt from its source, replaced when its APIs or their specs changed.
map_note = ""
if "--no-fetch" not in sys.argv:
    new_map = os.path.join(WORK, "apis-guru.json")
    if run("build-map.py", new_map):
        old_map = os.path.join(ROOT, "map", "apis-guru.json")
        old = {e["id"]: e for e in apis_of(old_map)}
        new = {e["id"]: e for e in apis_of(new_map)}
        if len(new) < len(old) // 2:
            failures.append(f"build-map.py: only {len(new)} APIs (was {len(old)}); the map is kept")
        else:
            added, removed = sorted(new.keys() - old.keys()), sorted(old.keys() - new.keys())
            changed = sum(1 for k in new.keys() & old.keys() if new[k] != old[k])
            if added or removed or changed:
                with open(new_map, encoding="utf-8") as src, open(old_map, "w", encoding="utf-8", newline="\n") as dst:
                    dst.write(src.read())
                map_note = f"\n## API map\n\n- **apis-guru**: {len(old)} → {len(new)} APIs (added {len(added)}, removed {len(removed)}, changed {changed})\n"

summary = "## API lists\n\n" + ("\n".join(changes) if changes else "No list changed.") + "\n" + map_note
if failures:
    summary += "\n## Failed (those lists are kept)\n\n" + "\n".join(f"- {f}" for f in failures) + "\n"
open(os.path.join(WORK, "summary.md"), "w", encoding="utf-8", newline="\n").write(summary)
print(summary)
sys.exit(1 if failures else 0)
