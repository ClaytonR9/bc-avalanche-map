#!/usr/bin/env python3
"""
Daily CAIC avalanche forecast fetcher - Python standard library only.

Data source: the National Avalanche Center's public API (api.avalanche.org), center CAIC.
We deliberately do NOT touch avalanche.state.co.us: CAIC's site terms prohibit robots and
data mining. The avalanche.org public API is the sanctioned feed that forecast centers
publish to.

  - /v2/public/products/map-layer/CAIC   region polygons + today's overall danger rating
  - /v2/public/products?type=forecast...  which named sub-zones belong to each region
  - /v2/public/product/<id>               elevation-band danger, avalanche problems, bottom line
                                          (the map layer itself has no avalanche problems)

Usage:
    python3 fetch_caic.py           # fetch today's forecast unless data/caic/<today>.json exists
    python3 fetch_caic.py --force   # re-fetch and overwrite today's file
    python3 fetch_caic.py --show    # just print the newest saved file

Output: data/caic/YYYY-MM-DD.json (America/Denver date), a GeoJSON FeatureCollection in the
same shape server.py serves at /api/forecast. Exit code is non-zero if the fetch fails or any
region's forecast isn't valid right now, and nothing is written in that case, so the next
scheduled run simply tries again.
"""
import argparse, glob, json, os, re, sys, time, urllib.error, urllib.parse, urllib.request
from collections import Counter
from datetime import date, datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("America/Denver")
except Exception:  # very old Python / missing tz database: fall back to the machine's local time
    TZ = None

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(HERE, "data", "caic")
API = "https://api.avalanche.org/v2/public"
CENTER = "CAIC"
USER_AGENT = "bc-mapping/0.1"
DAY_FILE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\.json$")
LEVEL_NAMES = {-1: "no rating", 0: "no rating", 1: "low", 2: "moderate", 3: "considerable",
               4: "high", 5: "extreme"}


def local_now():
    return datetime.now(TZ) if TZ else datetime.now().astimezone()


def local_today():
    return local_now().date()


def get_json(url, tries=3):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=45) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code < 500 or attempt == tries - 1:
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == tries - 1:
                raise
        time.sleep(5 * (attempt + 1))


def _parse_utc(s):
    """avalanche.org times are UTC; the map layer omits the offset, products include +00:00."""
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _iso(dt):
    return dt.isoformat() if dt else None


def _num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return v
    return int(f) if f.is_integer() else f


def region_name(zones):
    """CAIC's API doesn't name its 9 forecast regions, only the ~150 sub-zones inside them.
    Label a region by its most common sub-zone names, e.g. 'Front Range, Gore Range & ...'."""
    counts = Counter(z["name"] for z in zones if z.get("name"))
    order = {n: i for i, n in reversed(list(enumerate(z["name"] for z in zones)))}
    names = sorted(counts, key=lambda n: (-counts[n], order[n]))
    if not names:
        return None
    top = names[:3]
    label = top[0] if len(top) == 1 else ", ".join(top[:-1]) + " & " + top[-1]
    return label + (f" (+{len(names) - 3} more)" if len(names) > 3 else "")


def build_forecast(strict=True, with_details=True):
    """Pull today's CAIC forecast into a GeoJSON FeatureCollection.

    strict=True: any failure fetching per-region details raises (used by the daily script, so
    a half-complete day is never saved). strict=False: ratings still render without details
    (used by server.py's live fallback)."""
    layer = get_json(f"{API}/products/map-layer/{CENTER}")
    today = local_today()
    q = urllib.parse.urlencode({
        "type": "forecast", "center_id": CENTER,
        "date_start": (today - timedelta(days=1)).isoformat(),
        "date_end": (today + timedelta(days=1)).isoformat()})
    try:
        products = get_json(f"{API}/products?{q}")
    except Exception:
        if strict:
            raise
        products = []

    # newest published product for each sub-zone id
    by_zone = {}
    for prod in products if isinstance(products, list) else []:
        for z in prod.get("forecast_zone") or []:
            key = str(z.get("id"))
            cur = by_zone.get(key)
            if not cur or (prod.get("published_time") or "") > (cur.get("published_time") or ""):
                by_zone[key] = prod

    feats = []
    for f in layer.get("features", []):
        p = f.get("properties") or {}
        fid = f.get("id") if f.get("id") is not None else p.get("id")
        prod = by_zone.get(str(fid))
        subzones = [{"id": z.get("id"), "name": z.get("name")}
                    for z in (prod.get("forecast_zone") if prod else None) or []]
        name = region_name(subzones) or p.get("name")
        level = p.get("danger_level")
        level = -1 if level is None else int(level)
        props = {
            "id": str(fid), "name": name,
            "danger": p.get("danger") or LEVEL_NAMES.get(level), "danger_level": level,
            "link": p.get("link"), "travel_advice": p.get("travel_advice"),
            "start_date": _iso(_parse_utc(p.get("start_date"))),
            "end_date": _iso(_parse_utc(p.get("end_date"))),
            "off_season": bool(p.get("off_season")),
            "product_id": prod.get("id") if prod else None,
            "published_time": prod.get("published_time") if prod else None,
            "subzones": subzones,
            "bands": None, "problems": [], "bottom_line": None,
        }
        if prod and with_details:
            try:
                detail = get_json(f"{API}/product/{prod['id']}")
            except Exception:
                if strict:
                    raise
                detail = None
            if detail:
                props["bottom_line"] = detail.get("bottom_line")
                cur = next((d for d in detail.get("danger") or [] if d.get("valid_day") == "current"), None)
                if cur:
                    props["bands"] = {"above": cur.get("upper"), "near": cur.get("middle"),
                                      "below": cur.get("lower")}
                for pr in sorted(detail.get("forecast_avalanche_problems") or [],
                                 key=lambda x: x.get("rank") or 99):
                    props["problems"].append({
                        "name": pr.get("name"), "rank": pr.get("rank"),
                        "likelihood": pr.get("likelihood"),
                        "size": [_num(s) for s in pr.get("size") or []],
                        "location": pr.get("location") or []})
        feats.append({"type": "Feature", "geometry": f.get("geometry"), "properties": props})

    return {"type": "FeatureCollection", "features": feats, "day": today.isoformat(),
            "center": CENTER, "source": f"{API}/products/map-layer/{CENTER}",
            "fetched_at": local_now().isoformat(timespec="seconds")}


def problems_with(fc, now=None):
    """Reasons this forecast shouldn't be saved as today's: missing, expired or unrated regions."""
    now = now or datetime.now(timezone.utc)
    issues = []
    if not fc.get("features"):
        issues.append("map layer returned no regions")
    for f in fc.get("features", []):
        p = f["properties"]
        label = p.get("name") or p.get("id")
        if p.get("off_season"):
            continue  # nothing to rate out of season; save it as-is
        start, end = _parse_utc(p.get("start_date")), _parse_utc(p.get("end_date"))
        if not (start and end and start <= now <= end):
            issues.append(f"{label}: forecast not valid now ({p.get('start_date')} -> {p.get('end_date')})")
        if p.get("danger_level", -1) < 1:
            issues.append(f"{label}: no danger rating")
    return issues


def day_path(day):
    return os.path.join(DATA_DIR, f"{day}.json")


def latest_saved():
    """(day, FeatureCollection) for the newest data/caic/YYYY-MM-DD.json, or None."""
    files = sorted(f for f in glob.glob(os.path.join(DATA_DIR, "*.json"))
                   if DAY_FILE_RE.match(os.path.basename(f)))
    for path in reversed(files):  # skip a corrupt file rather than failing outright
        try:
            with open(path) as fh:
                return os.path.basename(path)[:-5], json.load(fh)
        except (OSError, ValueError):
            continue
    return None


def save(fc, day):
    os.makedirs(DATA_DIR, exist_ok=True)
    path = day_path(day)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(fc, fh, indent=1)
    os.replace(tmp, path)  # atomic: the server never sees a half-written file
    return path


def summary(fc):
    lines = [f"CAIC forecast for {fc.get('day')} (fetched {fc.get('fetched_at')})"]
    for f in sorted(fc.get("features", []), key=lambda f: (-f["properties"].get("danger_level", -1),
                                                            f["properties"].get("name") or "")):
        p = f["properties"]
        b = p.get("bands") or {}
        bands = (f"  above/near/below treeline {b.get('above')}/{b.get('near')}/{b.get('below')}"
                 if b else "")
        probs = ", ".join(pr["name"] for pr in p.get("problems") or []) or "none listed"
        lines.append(f"  {p.get('danger_level')} {(p.get('danger') or '').upper():<12} {p.get('name')}")
        lines.append(f"      {bands.strip()}{' | ' if bands else ''}problems: {probs}")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--force", action="store_true", help="re-fetch even if today's file exists")
    ap.add_argument("--show", action="store_true", help="print the newest saved forecast and exit")
    args = ap.parse_args()

    if args.show:
        saved = latest_saved()
        if not saved:
            print("No saved forecasts in", DATA_DIR)
            return 1
        print(summary(saved[1]))
        return 0

    day = local_today().isoformat()
    path = day_path(day)
    stamp = local_now().isoformat(timespec="seconds")
    if os.path.exists(path) and not args.force:
        print(f"[{stamp}] {path} already exists - skipping fetch (use --force to re-fetch)")
        return 0

    try:
        fc = build_forecast(strict=True)
    except Exception as e:
        print(f"[{stamp}] fetch failed, nothing saved: {e}", file=sys.stderr)
        return 1
    issues = problems_with(fc)
    if issues:
        print(f"[{stamp}] forecast incomplete, nothing saved:\n  " + "\n  ".join(issues), file=sys.stderr)
        return 2
    print(f"[{stamp}] saved {save(fc, day)}")
    print(summary(fc))
    return 0


if __name__ == "__main__":
    sys.exit(main())
