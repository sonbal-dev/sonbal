# Per-API rate limits for the API lists (design docs/design/2026-12-21-even-pacing-and-per-api-limits.md).
#
# Loaded by path from broker-catalogs.py and update-catalogs.py (they run with python -I, so not by import), and
# runnable for the tests:
#   python -I -X utf8 scripts/catalog_limits.py dbsec-tps <api_support_matrix.md>   -> {"TR code": "N/s", ...}
#   python -I -X utf8 scripts/catalog_limits.py changes <old apis.json> <new apis.json> -> ["`id` 2/s -> 3/s", ...]
import json, re, sys


def dbsec_tps(markdown):
    """TR code -> "N/s" from DB's docs/api_support_matrix.md, whose TPS column is the SDK's single source of
    per-API limits (docs/errors_and_rate_limits.md). A row whose TPS is not a whole number ("-") gets none."""
    out = {}
    for line in markdown.splitlines():
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 5:
            continue
        code = re.fullmatch(r"`([A-Za-z0-9_]+)`", cells[1])
        tps = re.fullmatch(r"(\d+)", cells[-1])
        if code and tps and int(tps.group(1)) > 0:
            out[code.group(1)] = f"{int(tps.group(1))}/s"
    return out


def limit_changes(old, new):
    """Functions whose own limit changed between two lists: "`id` old -> new" (none: a list without limits)."""
    key = lambda e: (e["id"], e["method"], e["path"])
    before = {key(e): e.get("limit") for e in old}
    out = []
    for e in new:
        k = key(e)
        if k in before and before[k] != e.get("limit") and (before[k] or e.get("limit")):
            out.append(f"`{e['id']}` {before[k] or 'none'} -> {e.get('limit') or 'none'}")
    return out


if __name__ == "__main__":
    if sys.argv[1] == "dbsec-tps":
        print(json.dumps(dbsec_tps(open(sys.argv[2], encoding="utf-8").read()), ensure_ascii=False, sort_keys=True))
    elif sys.argv[1] == "changes":
        load = lambda p: (lambda d: d["apis"] if isinstance(d, dict) else d)(json.load(open(p, encoding="utf-8")))
        print(json.dumps(limit_changes(load(sys.argv[2]), load(sys.argv[3])), ensure_ascii=False))
    else:
        raise SystemExit("usage: catalog_limits.py dbsec-tps <md> | changes <old> <new>")
