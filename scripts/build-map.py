"""Builds map/apis-guru.json: an index of public APIs that have an OpenAPI description (the APIs.guru OpenAPI Directory,
https://github.com/APIs-guru/openapi-directory, its API definitions are CC0). find() searches it for APIs that have no
Sonbal connector yet; connector_add(id, {from_openapi: <spec>}) turns one into a connector.
  python scripts/build-map.py [out.json]
Each entry: id, name, about (first sentence, at most 200 characters), categories, provider (its domain),
spec (the OpenAPI file, JSON), docs. Only the preferred version of each API."""
import json
import os
import re
import sys
import urllib.request
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "map", "apis-guru.json")
UA = "sonbal-catalog-update/1.0"


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read().decode("utf-8"))


def sentence(text):
    t = re.sub(r"<[^>]+>", " ", text or "")
    t = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"[#*_`>|]+", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    m = re.match(r"(.{20,200}?[.!?])(\s|$)", t)
    return (m.group(1) if m else t[:200]).strip()


def main():
    data = fetch("https://api.apis.guru/v2/list.json")
    out = []
    for key, api in sorted(data.items()):
        v = api.get("versions", {}).get(api.get("preferred", ""))
        if not v:
            continue
        info = v.get("info", {})
        spec = v.get("swaggerUrl")
        if not spec:
            continue
        entry = {
            "id": key,
            "name": (info.get("title") or key).strip()[:120],
            "about": sentence(info.get("description", "")),
            "categories": info.get("x-apisguru-categories", []) or [],
            "provider": info.get("x-providerName", key.split(":")[0]),
            "spec": spec,
        }
        docs = (v.get("externalDocs") or info.get("externalDocs") or {}).get("url") if isinstance(v.get("externalDocs") or info.get("externalDocs"), dict) else None
        if docs:
            entry["docs"] = docs
        out.append(entry)
    if len(out) < 1000:
        sys.exit(f"apis-guru: only {len(out)} entries; the source may have changed")
    doc = {"as_of": date.today().isoformat(), "source": "api.apis.guru/v2/list.json (APIs.guru OpenAPI Directory, CC0)", "apis": out}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    print(f"map/apis-guru.json {len(out)}")


main()
