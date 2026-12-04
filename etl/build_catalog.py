#!/usr/bin/env python3
"""Build the Movie & TV Tracker catalog.

Steps
  1. Download IMDb non-commercial datasets (title.basics + title.ratings).
  2. Keep movies / tvSeries / tvMiniSeries, non-adult, with numVotes >= --min-votes.
  3. Enrich each title from TMDB (origin country, language, poster, overview,
     home-country age certificate). Results are cached in SQLite by IMDb id, so
     each run only calls TMDB for new titles (plus a small batch of stale ones).
  4. Write a compact catalog:
       <out>/titles.json          array-of-arrays + lookup tables (no overviews)
       <out>/details/NN.json      overviews, sharded by IMDb id (loaded on tap)

Only the Python standard library is used.

Usage
  TMDB_API_KEY=... python etl/build_catalog.py --out web/data
  python etl/build_catalog.py --no-tmdb --out web/data        # IMDb only
"""
from __future__ import annotations

import argparse
import csv
import gzip
import json
import os
import shutil
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

IMDB_BASE = "https://datasets.imdbws.com/"
IMDB_FILES = ("title.basics.tsv.gz", "title.ratings.tsv.gz")
TMDB_BASE = "https://api.themoviedb.org/3"
KEEP_TYPES = {"movie": 0, "tvSeries": 1, "tvMiniSeries": 2}
DETAIL_SHARDS = 64
FORMAT_VERSION = 1
USER_AGENT = "movie-tracker-etl/1.0 (personal, non-commercial)"

csv.field_size_limit(sys.maxsize)


def log(msg: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


# --------------------------------------------------------------------------- IMDb

def download_imdb(cache_dir: Path, max_age_hours: float) -> dict[str, Path]:
    cache_dir.mkdir(parents=True, exist_ok=True)
    paths = {}
    for name in IMDB_FILES:
        dest = cache_dir / name
        fresh = dest.exists() and (time.time() - dest.stat().st_mtime) < max_age_hours * 3600
        if fresh:
            log(f"IMDb {name}: using cached copy")
        else:
            log(f"IMDb {name}: downloading ...")
            tmp = dest.with_suffix(".part")
            req = urllib.request.Request(IMDB_BASE + name, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as fh:
                shutil.copyfileobj(resp, fh, 1 << 20)
            tmp.replace(dest)
            log(f"IMDb {name}: {dest.stat().st_size / 1e6:.0f} MB")
        paths[name] = dest
    return paths


def _tsv_rows(path: Path):
    with gzip.open(path, "rt", encoding="utf-8", newline="") as fh:
        reader = csv.reader(fh, delimiter="\t", quoting=csv.QUOTE_NONE)
        header = next(reader)
        for row in reader:
            yield dict(zip(header, row))


def _int(v: str):
    return None if v in ("\\N", "") else int(v)


def load_imdb(basics: Path, ratings: Path, min_votes: int) -> list[dict]:
    log(f"Reading ratings (min votes {min_votes}) ...")
    rated: dict[str, tuple[float, int]] = {}
    for r in _tsv_rows(ratings):
        votes = int(r["numVotes"])
        if votes >= min_votes:
            rated[r["tconst"]] = (float(r["averageRating"]), votes)
    log(f"  {len(rated):,} titles pass the vote threshold")

    log("Reading basics ...")
    titles = []
    for b in _tsv_rows(basics):
        t = b["tconst"]
        if t not in rated or b["titleType"] not in KEEP_TYPES or b["isAdult"] == "1":
            continue
        rating, votes = rated[t]
        genres = [] if b["genres"] == "\\N" else b["genres"].split(",")
        titles.append({
            "id": t,
            "type": KEEP_TYPES[b["titleType"]],
            "title": b["primaryTitle"],
            "orig": b["originalTitle"] if b["originalTitle"] != b["primaryTitle"] else None,
            "year": _int(b["startYear"]),
            "end": _int(b["endYear"]),
            "runtime": _int(b["runtimeMinutes"]),
            "genres": genres,
            "rating": rating,
            "votes": votes,
        })
    log(f"  {len(titles):,} movies/series kept")
    return titles


# --------------------------------------------------------------------------- TMDB

class RateLimiter:
    """Simple thread-safe limiter: at most `rate` calls per second."""

    def __init__(self, rate: float):
        self.interval = 1.0 / rate
        self.lock = threading.Lock()
        self.next_at = time.monotonic()

    def wait(self) -> None:
        with self.lock:
            now = time.monotonic()
            at = max(now, self.next_at)
            self.next_at = at + self.interval
        if at > now:
            time.sleep(at - now)


class Tmdb:
    def __init__(self, key: str, rate: float):
        self.key = key.strip()
        self.bearer = self.key.startswith("eyJ")  # v4 read-access token vs v3 api key
        self.limiter = RateLimiter(rate)

    def get(self, path: str, **params) -> dict | None:
        if not self.bearer:
            params["api_key"] = self.key
        url = f"{TMDB_BASE}{path}?{urllib.parse.urlencode(params)}"
        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        if self.bearer:
            headers["Authorization"] = f"Bearer {self.key}"
        for attempt in range(6):
            self.limiter.wait()
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=30) as resp:
                    return json.load(resp)
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    return None
                if e.code == 401:
                    raise SystemExit("TMDB rejected the API key (401). Check TMDB_API_KEY.") from e
                if e.code == 429 or e.code >= 500:
                    delay = float(e.headers.get("Retry-After") or 2 ** attempt)
                    time.sleep(min(delay, 30))
                    continue
                raise
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                time.sleep(2 ** attempt)
        raise RuntimeError(f"TMDB request kept failing: {path}")


def pick_movie_cert(release_dates: dict, country: str | None) -> tuple[str | None, str | None]:
    """Certification for `country`, else US. Prefer theatrical (type 3), then any."""
    by_country = {r["iso_3166_1"]: r.get("release_dates", []) for r in (release_dates or {}).get("results", [])}

    def cert_for(cc):
        entries = [d for d in by_country.get(cc, []) if (d.get("certification") or "").strip()]
        entries.sort(key=lambda d: (d.get("type") != 3, d.get("release_date") or ""))
        return entries[0]["certification"].strip() if entries else None

    for cc in ([country] if country else []) + ["US"]:
        c = cert_for(cc)
        if c:
            return c, cc
    return None, None


def pick_tv_cert(content_ratings: dict, country: str | None) -> tuple[str | None, str | None]:
    by_country = {r["iso_3166_1"]: (r.get("rating") or "").strip() for r in (content_ratings or {}).get("results", [])}
    for cc in ([country] if country else []) + ["US"]:
        if by_country.get(cc):
            return by_country[cc], cc
    return None, None


def extract_movie(d: dict) -> dict:
    countries = d.get("origin_country") or [c["iso_3166_1"] for c in d.get("production_countries", [])]
    country = countries[0] if countries else None
    cert, cert_cc = pick_movie_cert(d.get("release_dates"), country)
    return {
        "tmdb": d.get("id"), "country": country, "lang": d.get("original_language"),
        "poster": d.get("poster_path"), "overview": (d.get("overview") or "").strip(),
        "cert": cert, "certCountry": cert_cc, "kind": "movie",
    }


def extract_tv(d: dict) -> dict:
    countries = d.get("origin_country") or [c["iso_3166_1"] for c in d.get("production_countries", [])]
    country = countries[0] if countries else None
    cert, cert_cc = pick_tv_cert(d.get("content_ratings"), country)
    return {
        "tmdb": d.get("id"), "country": country, "lang": d.get("original_language"),
        "poster": d.get("poster_path"), "overview": (d.get("overview") or "").strip(),
        "cert": cert, "certCountry": cert_cc, "kind": "tv",
    }


def enrich_one(tmdb: Tmdb, imdb_id: str, kind: int) -> dict | None:
    found = tmdb.get(f"/find/{imdb_id}", external_source="imdb_id")
    if not found:
        return None
    movies, tv = found.get("movie_results", []), found.get("tv_results", [])
    if (kind == 0 and movies) or (movies and not tv):
        d = tmdb.get(f"/movie/{movies[0]['id']}", append_to_response="release_dates")
        return extract_movie(d) if d else None
    if tv:
        d = tmdb.get(f"/tv/{tv[0]['id']}", append_to_response="content_ratings")
        return extract_tv(d) if d else None
    return None


class Cache:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS tmdb (imdb_id TEXT PRIMARY KEY, fetched_at REAL, found INTEGER, data TEXT)"
        )
        # Fast-changing details (where to watch, spoken languages, seasons) are refreshed on their own schedule.
        self.db.execute("CREATE TABLE IF NOT EXISTS extra (imdb_id TEXT PRIMARY KEY, fetched_at REAL, data TEXT)")

    def all_extra(self) -> dict[str, tuple[float, dict]]:
        rows = self.db.execute("SELECT imdb_id, fetched_at, data FROM extra")
        return {i: (f, json.loads(d)) for i, f, d in rows}

    def put_extra(self, imdb_id: str, data: dict) -> None:
        self.db.execute("INSERT OR REPLACE INTO extra VALUES (?, ?, ?)",
                        (imdb_id, time.time(), json.dumps(data, ensure_ascii=False, separators=(",", ":"))))

    def all(self) -> dict[str, tuple[float, int, dict | None]]:
        rows = self.db.execute("SELECT imdb_id, fetched_at, found, data FROM tmdb")
        return {i: (f, ok, json.loads(d) if d else None) for i, f, ok, d in rows}

    def put(self, imdb_id: str, data: dict | None) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO tmdb VALUES (?, ?, ?, ?)",
            (imdb_id, time.time(), 1 if data else 0, json.dumps(data, ensure_ascii=False) if data else None),
        )

    def commit(self) -> None:
        self.db.commit()


def enrich(titles: list[dict], cache: Cache, tmdb: Tmdb | None, args) -> dict[str, dict]:
    cached = cache.all()
    now = time.time()
    if tmdb:
        new = [t for t in titles if t["id"] not in cached]
        stale = [t for t in titles if t["id"] in cached and (
            now - cached[t["id"]][0] > (args.refresh_days if cached[t["id"]][1] else args.retry_missing_days) * 86400)]
        stale.sort(key=lambda t: cached[t["id"]][0])  # oldest first
        stale = stale[: args.max_refresh]
        todo = sorted(new, key=lambda t: -t["votes"]) + stale  # popular first
        if args.max_new is not None:
            todo = todo[: args.max_new + len(stale)]
        log(f"TMDB: {len(cached):,} cached, {len(new):,} new, {len(stale):,} to refresh -> {len(todo):,} lookups")
        done = failed = 0
        started = time.time()
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = {pool.submit(enrich_one, tmdb, t["id"], t["type"]): t["id"] for t in todo}
            for fut in as_completed(futs):
                imdb_id = futs[fut]
                try:
                    data = fut.result()
                    cache.put(imdb_id, data)
                    cached[imdb_id] = (time.time(), 1 if data else 0, data)
                except SystemExit:
                    pool.shutdown(cancel_futures=True)
                    cache.commit()
                    raise
                except Exception as e:  # keep going; it will be retried next run
                    failed += 1
                    if failed <= 5:
                        log(f"  {imdb_id}: {e}")
                done += 1
                if done % 500 == 0:
                    cache.commit()
                    rate = done / max(time.time() - started, 1e-6)
                    log(f"  {done:,}/{len(todo):,} ({rate:.0f}/s, ~{(len(todo) - done) / rate / 60:.0f} min left)")
        cache.commit()
        if failed:
            log(f"  {failed} lookups failed (will retry next run)")
    else:
        log("TMDB: skipped (--no-tmdb or no TMDB_API_KEY); using cached data only")
    return {i: d for i, (_, ok, d) in cached.items() if ok and d}


# --------------------------------------------------------------------------- languages below the vote threshold

def discover_language(tmdb: Tmdb, kind: str, lang: str) -> set[int]:
    """Every TMDB id of `kind` ("movie"/"tv") whose original language is `lang`.
    /discover stops at 500 pages, so a date range with more results than that is split in two."""
    date_key = "primary_release_date" if kind == "movie" else "first_air_date"
    ids: set[int] = set()

    def walk(lo: int, hi: int) -> None:
        params = {"with_original_language": lang, "sort_by": "popularity.desc", "include_adult": "false",
                  f"{date_key}.gte": f"{lo}-01-01", f"{date_key}.lte": f"{hi}-12-31"}
        first = tmdb.get(f"/discover/{kind}", page=1, **params) or {}
        pages = first.get("total_pages", 0)
        if pages > 500 and hi > lo:
            mid = (lo + hi) // 2
            walk(lo, mid)
            walk(mid + 1, hi)
            return
        ids.update(m["id"] for m in first.get("results", []))
        for page in range(2, min(pages, 500) + 1):
            ids.update(m["id"] for m in (tmdb.get(f"/discover/{kind}", page=page, **params) or {}).get("results", []))

    walk(1890, datetime.now(timezone.utc).year + 2)
    # Titles with no date at all are not matched by a date range: one undated pass, capped.
    params = {"with_original_language": lang, "sort_by": "popularity.desc", "include_adult": "false"}
    first = tmdb.get(f"/discover/{kind}", page=1, **params) or {}
    if first.get("total_pages", 0) <= 500:
        ids.update(m["id"] for m in first.get("results", []))
        for page in range(2, first.get("total_pages", 0) + 1):
            ids.update(m["id"] for m in (tmdb.get(f"/discover/{kind}", page=page, **params) or {}).get("results", []))
    return ids


def language_titles(tmdb: Tmdb | None, cache: Cache, langs: list[str], workers: int,
                    retry_days: float = 30, rediscover_days: float = 7) -> set[str]:
    """IMDb ids of every TMDB title in `langs`. Their TMDB details are stored in the main cache on the way,
    so enrich() does not look them up again. Mapping is cached; only new TMDB ids cost a detail call."""
    if not langs:
        return set()
    cache.db.execute("CREATE TABLE IF NOT EXISTS langmap (kind TEXT, tmdb_id INTEGER, lang TEXT, imdb_id TEXT, "
                     "fetched_at REAL, PRIMARY KEY (kind, tmdb_id))")
    cache.db.execute("CREATE TABLE IF NOT EXISTS langscan (lang TEXT, kind TEXT, at REAL, PRIMARY KEY (lang, kind))")
    scanned = {(lg, k): at for lg, k, at in cache.db.execute("SELECT lang, kind, at FROM langscan")}
    known = {(k, i): (lg, imdb, f) for k, i, lg, imdb, f in
             cache.db.execute("SELECT kind, tmdb_id, lang, imdb_id, fetched_at FROM langmap")}
    if tmdb:
        now = time.time()
        todo = []
        for lang in langs:
            for kind in ("movie", "tv"):
                if now - scanned.get((lang, kind), 0) < rediscover_days * 86400:
                    continue  # the full list is re-scanned weekly; new releases are picked up then
                found = discover_language(tmdb, kind, lang)
                cache.db.execute("INSERT OR REPLACE INTO langscan VALUES (?, ?, ?)", (lang, kind, now))
                fresh = [i for i in found if (kind, i) not in known
                         or (not known[(kind, i)][1] and now - known[(kind, i)][2] > retry_days * 86400)]
                log(f"Language {lang}/{kind}: {len(found):,} on TMDB, {len(fresh):,} to look up")
                todo += [(kind, i, lang) for i in fresh]

        def one(item):
            kind, tmdb_id, lang = item
            if kind == "movie":
                d = tmdb.get(f"/movie/{tmdb_id}", append_to_response="release_dates")
                return item, d, (d or {}).get("imdb_id"), extract_movie(d) if d else None
            d = tmdb.get(f"/tv/{tmdb_id}", append_to_response="content_ratings,external_ids")
            return item, d, ((d or {}).get("external_ids") or {}).get("imdb_id"), extract_tv(d) if d else None

        with ThreadPoolExecutor(max_workers=workers) as pool:
            for n, ((kind, tmdb_id, lang), d, imdb_id, data) in enumerate(pool.map(one, todo), 1):
                if d is None:
                    continue  # failed; retried next run
                imdb_id = imdb_id if imdb_id and imdb_id.startswith("tt") else None
                cache.db.execute("INSERT OR REPLACE INTO langmap VALUES (?, ?, ?, ?, ?)",
                                 (kind, tmdb_id, lang, imdb_id, time.time()))
                known[(kind, tmdb_id)] = (lang, imdb_id, time.time())
                if imdb_id and data:
                    cache.put(imdb_id, data)
                if n % 500 == 0:
                    cache.commit()
                    log(f"  {n:,}/{len(todo):,}")
        cache.commit()
    return {imdb for lg, imdb, _ in known.values() if imdb and lg in langs}


def log_language_report(titles: list[dict], extra: dict[str, dict], langs: list[str]) -> None:
    """A few lines in the build log to sanity-check language data."""
    for lang in langs:
        rows = [t for t in titles if (extra.get(t["id"]) or {}).get("lang") == lang]
        low = sum(1 for t in rows if t["votes"] < 1000)
        log(f"Language {lang}: {len(rows):,} titles in the catalog ({low:,} with fewer than 1,000 votes). Most voted:")
        for t in sorted(rows, key=lambda t: -t["votes"])[:12]:
            e = extra[t["id"]]
            log(f"  {t['title']!r} ({t['year']}) orig={t['orig']!r} country={e.get('country')} votes={t['votes']:,}")


# --------------------------------------------------------------------------- where to watch, languages, seasons

def extract_extra(d: dict, countries: list[str]) -> dict:
    """Spoken languages, season episode counts (TV) and streaming providers for `countries`."""
    out: dict = {"sl": [l["iso_639_1"] for l in d.get("spoken_languages") or [] if l.get("iso_639_1")]}
    seasons = sorted((s for s in d.get("seasons") or [] if (s.get("season_number") or 0) > 0 and s.get("episode_count")),
                     key=lambda s: s["season_number"])
    if seasons:
        out["ss"] = [s["episode_count"] for s in seasons]
    providers = ((d.get("watch/providers") or {}).get("results") or {})
    wp, meta = {}, {}
    for cc in countries:
        r = providers.get(cc)
        if not r:
            continue

        def ids(*kinds):
            seen = []
            for k in kinds:
                for p in r.get(k) or []:
                    meta[p["provider_id"]] = [p.get("provider_name"), p.get("logo_path"), p.get("display_priority", 999)]
                    if p["provider_id"] not in seen:
                        seen.append(p["provider_id"])
            return seen

        entry = {"s": ids("flatrate", "free", "ads"), "r": ids("rent"), "b": ids("buy")}
        if any(entry.values()):
            wp[cc] = entry
    if wp:
        out["wp"], out["pm"] = wp, {str(k): v for k, v in meta.items()}
    return out


def enrich_extra(titles: list[dict], extra: dict[str, dict], cache: Cache, tmdb: Tmdb | None, args) -> dict[str, dict]:
    cached = cache.all_extra()
    countries = args.watch_countries
    if tmdb and countries:
        now = time.time()
        known = [t for t in titles if extra.get(t["id"], {}).get("tmdb")]
        new = sorted((t for t in known if t["id"] not in cached), key=lambda t: -t["votes"])
        stale = sorted((t for t in known if t["id"] in cached and now - cached[t["id"]][0] > args.watch_refresh_days * 86400),
                       key=lambda t: cached[t["id"]][0])[: args.max_watch_refresh]
        todo = new + stale
        if args.max_new is not None:
            todo = todo[: args.max_new + len(stale)]
        log(f"Where-to-watch ({','.join(countries)}): {len(cached):,} cached, {len(new):,} new, "
            f"{len(stale):,} to refresh -> {len(todo):,} lookups")

        def one(t):
            e = extra[t["id"]]
            kind = e.get("kind") or ("movie" if t["type"] == 0 else "tv")
            d = tmdb.get(f"/{kind}/{e['tmdb']}", append_to_response="watch/providers")
            return extract_extra(d, countries) if d else {}

        done = failed = 0
        started = time.time()
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = {pool.submit(one, t): t["id"] for t in todo}
            for fut in as_completed(futs):
                imdb_id = futs[fut]
                try:
                    data = fut.result()
                    cache.put_extra(imdb_id, data)
                    cached[imdb_id] = (time.time(), data)
                except SystemExit:
                    pool.shutdown(cancel_futures=True)
                    cache.commit()
                    raise
                except Exception as e:
                    failed += 1
                    if failed <= 5:
                        log(f"  {imdb_id}: {e}")
                done += 1
                if done % 1000 == 0:
                    cache.commit()
                    rate = done / max(time.time() - started, 1e-6)
                    log(f"  {done:,}/{len(todo):,} ({rate:.0f}/s, ~{(len(todo) - done) / rate / 60:.0f} min left)")
        cache.commit()
        if failed:
            log(f"  {failed} lookups failed (will retry next run)")
    return {i: d for i, (_, d) in cached.items()}


# --------------------------------------------------------------------------- output

class Lookup:
    def __init__(self):
        self.items: list[str] = []
        self.index: dict[str, int] = {}

    def __call__(self, v):
        if v is None or v == "":
            return None
        if v not in self.index:
            self.index[v] = len(self.items)
            self.items.append(v)
        return self.index[v]


def write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False, separators=(",", ":"))
    tmp.replace(path)


def build_output(titles: list[dict], extra: dict[str, dict], out: Path, min_votes: int,
                 more: dict[str, dict] | None = None, watch_countries: list[str] | None = None) -> None:
    more = more or {}
    watch_countries = watch_countries or []
    genres, countries, langs, certs = Lookup(), Lookup(), Lookup(), Lookup()
    rows = []
    shards: list[dict[str, dict]] = [{} for _ in range(DETAIL_SHARDS)]
    watch = {cc: {"titles": {}, "count": {}} for cc in watch_countries}
    provider_meta: dict[str, list] = {}
    titles.sort(key=lambda t: -t["votes"])
    for t in titles:
        e = extra.get(t["id"], {})
        num = int(t["id"][2:])
        cert = f'{e["certCountry"]}:{e["cert"]}' if e.get("cert") else None
        rows.append([
            num, t["type"], t["title"], t["orig"], t["year"], t["end"], t["runtime"],
            [genres(g) for g in t["genres"]], t["rating"], t["votes"],
            countries(e.get("country")), langs(e.get("lang")), certs(cert), e.get("poster"),
        ])
        m = more.get(t["id"], {})
        detail = {}
        if e.get("overview"):
            detail["o"] = e["overview"]
        if e.get("tmdb"):
            detail["k"] = ("m" if (e.get("kind") or ("movie" if t["type"] == 0 else "tv")) == "movie" else "t") + str(e["tmdb"])
        if m.get("sl"):
            detail["sl"] = m["sl"]
        if m.get("ss") and t["type"] != 0:
            detail["ss"] = m["ss"]
        if detail:
            shards[num % DETAIL_SHARDS][str(num)] = detail
        provider_meta.update(m.get("pm") or {})
        for cc, entry in (m.get("wp") or {}).items():
            if cc in watch:
                watch[cc]["titles"][str(num)] = [entry.get("s", []), entry.get("r", []), entry.get("b", [])]
                for pid in entry.get("s", []):
                    watch[cc]["count"][pid] = watch[cc]["count"].get(pid, 0) + 1

    catalog = {
        "v": FORMAT_VERSION,
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "minVotes": min_votes,
        "fields": ["id", "type", "title", "orig", "year", "end", "runtime", "genres",
                   "rating", "votes", "country", "lang", "cert", "poster"],
        "types": ["movie", "tvSeries", "tvMiniSeries"],
        "genres": genres.items, "countries": countries.items, "langs": langs.items, "certs": certs.items,
        "shards": DETAIL_SHARDS,
        "watch": [cc for cc in watch_countries if watch[cc]["titles"]],
        "rows": rows,
    }
    write_json(out / "titles.json", catalog)
    for cc, w in watch.items():
        if not w["titles"]:
            continue
        used = {pid for entry in w["titles"].values() for part in entry for pid in part}
        providers = sorted(
            ([pid, *(provider_meta.get(str(pid)) or [str(pid), None, 999])[:2], w["count"].get(pid, 0)] for pid in used),
            key=lambda p: (-p[3], p[1] or ""))
        write_json(out / "watch" / f"{cc}.json", {
            "country": cc, "generated": catalog["generated"],
            "providers": providers,  # [id, name, logo_path, titles streaming]
            "titles": w["titles"],   # num -> [stream ids, rent ids, buy ids]
        })
        log(f"Wrote {out / 'watch' / (cc + '.json')}: {len(w['titles']):,} titles with providers, {len(providers)} services")
    for i, shard in enumerate(shards):
        write_json(out / "details" / f"{i:02d}.json", shard)
    size = (out / "titles.json").stat().st_size / 1e6
    with_country = sum(1 for r in rows if r[10] is not None)
    log(f"Wrote {out / 'titles.json'}: {len(rows):,} titles, {size:.1f} MB "
        f"({with_country:,} enriched from TMDB) + {DETAIL_SHARDS} detail shards")


# --------------------------------------------------------------------------- upcoming

UPCOMING_COUNTRIES = {  # origin country -> pages of 20 (most popular first)
    "IN": 8, "US": 6, "KR": 3, "GB": 3, "JP": 3, "CN": 3, "FR": 3, "ES": 3,
    "DE": 2, "IT": 2, "AU": 2, "MX": 2, "BR": 2, "HK": 2, "TW": 2, "TR": 1, "TH": 1,
}
GLOBAL_PAGES = 15


def build_upcoming(tmdb: Tmdb, out: Path, days: int = 365) -> None:
    """Popular movies releasing in the next `days` days -> <out>/upcoming.json."""
    today = datetime.now(timezone.utc).date()
    end = today.fromordinal(today.toordinal() + days)
    base = {"primary_release_date.gte": today.isoformat(), "primary_release_date.lte": end.isoformat(),
            "sort_by": "popularity.desc", "include_adult": "false", "include_video": "false"}
    genre_names = {g["id"]: g["name"] for g in (tmdb.get("/genre/movie/list") or {}).get("genres", [])}

    found: dict[int, dict] = {}
    queries = [({}, GLOBAL_PAGES)] + [({"with_origin_country": cc}, n) for cc, n in UPCOMING_COUNTRIES.items()]
    for extra, pages in queries:
        for page in range(1, pages + 1):
            res = tmdb.get("/discover/movie", page=page, **base, **extra) or {}
            for m in res.get("results", []):
                if m.get("poster_path") and m.get("release_date"):
                    found.setdefault(m["id"], m)
            if page >= res.get("total_pages", 0):
                break
    log(f"Upcoming: {len(found):,} candidate movies, fetching details ...")

    def detail(tmdb_id):
        return tmdb.get(f"/movie/{tmdb_id}", append_to_response="release_dates")

    items = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for m, d in zip(found.values(), pool.map(detail, list(found))):
            d = d or {}
            countries = d.get("origin_country") or [c["iso_3166_1"] for c in d.get("production_countries", [])]
            country = countries[0] if countries else None
            cert, cert_cc = pick_movie_cert(d.get("release_dates"), country)
            items.append({
                "tmdb": m["id"], "imdb": d.get("imdb_id") or None,
                "title": m.get("title"),
                "orig": m.get("original_title") if m.get("original_title") != m.get("title") else None,
                "date": d.get("release_date") or m["release_date"],
                "country": country, "lang": m.get("original_language"),
                "genres": [genre_names.get(g, "") for g in m.get("genre_ids", []) if g in genre_names],
                "runtime": d.get("runtime") or None,
                "poster": m["poster_path"], "overview": (m.get("overview") or "").strip(),
                "cert": f"{cert_cc}:{cert}" if cert else None,
                "pop": round(m.get("popularity") or 0, 1),
            })
    items = [i for i in items if today.isoformat() <= (i["date"] or "") <= end.isoformat()]
    items.sort(key=lambda i: (i["date"], -i["pop"]))
    write_json(out / "upcoming.json", {
        "v": 1, "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "from": today.isoformat(), "to": end.isoformat(), "items": items,
    })
    log(f"Wrote {out / 'upcoming.json'}: {len(items):,} upcoming movies")


def build_showcase(tmdb: Tmdb, out: Path) -> None:
    """Popular titles with backdrop art for the profile screen -> <out>/showcase.json (about 10 calls)."""
    sources = [("/trending/all/week", 3), ("/movie/popular", 2), ("/tv/popular", 1),
               ("/movie/top_rated", 1), ("/tv/top_rated", 1)]
    seen, items = set(), []
    for path, pages in sources:
        default_kind = "tv" if path.startswith("/tv/") else "movie"
        for page in range(1, pages + 1):
            for m in (tmdb.get(path, page=page) or {}).get("results", []):
                kind = m.get("media_type") or default_kind
                if kind not in ("movie", "tv") or m.get("adult") or not m.get("backdrop_path") or not m.get("poster_path"):
                    continue
                if (kind, m["id"]) in seen:
                    continue
                seen.add((kind, m["id"]))
                date = m.get("release_date") or m.get("first_air_date") or ""
                items.append({"k": f"{kind[0]}{m['id']}", "t": m.get("title") or m.get("name"),
                              "y": int(date[:4]) if date[:4].isdigit() else None,
                              "b": m["backdrop_path"], "p": m["poster_path"]})
    write_json(out / "showcase.json", {"v": 1, "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                                       "items": items})
    log(f"Wrote {out / 'showcase.json'}: {len(items)} titles with cover art")


# --------------------------------------------------------------------------- main

def main(argv=None) -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--out", type=Path, default=Path("web/data"), help="output dir (default web/data)")
    p.add_argument("--cache-dir", type=Path, default=Path(".cache"), help="IMDb downloads + TMDB cache")
    p.add_argument("--min-votes", type=int, default=int(os.environ.get("MIN_VOTES", 1000)))
    p.add_argument("--imdb-max-age-hours", type=float, default=20, help="re-download IMDb files older than this")
    p.add_argument("--no-tmdb", action="store_true", help="skip TMDB calls (use cache only)")
    p.add_argument("--workers", type=int, default=16)
    p.add_argument("--rate", type=float, default=35, help="max TMDB requests per second")
    p.add_argument("--max-new", type=int, default=None, help="cap new TMDB lookups this run (for testing / spreading the first run)")
    p.add_argument("--refresh-days", type=float, default=120, help="re-fetch TMDB data older than this")
    p.add_argument("--retry-missing-days", type=float, default=30, help="retry titles TMDB did not know after this")
    p.add_argument("--max-refresh", type=int, default=1500, help="max stale titles to re-fetch per run")
    p.add_argument("--upcoming-days", type=int, default=365, help="upcoming movies window (0 = skip)")
    p.add_argument("--all-votes-langs", default=os.environ.get("ALL_VOTES_LANGS", "mr"),
                   help="comma-separated original languages (ISO 639-1) kept whatever their vote count, "
                        "e.g. 'mr,gu' ('' = none)")
    p.add_argument("--all-votes-min", type=int, default=int(os.environ.get("ALL_VOTES_MIN", 1)),
                   help="minimum IMDb votes for titles in --all-votes-langs (default 1 = any rated title)")
    p.add_argument("--watch-countries", default=os.environ.get("WATCH_COUNTRIES", "IN,US,GB"),
                   help="comma-separated countries for where-to-watch data ('' = skip)")
    p.add_argument("--watch-refresh-days", type=float, default=10, help="re-fetch where-to-watch data older than this")
    p.add_argument("--max-watch-refresh", type=int, default=8000, help="max stale where-to-watch lookups per run")
    args = p.parse_args(argv)

    files = download_imdb(args.cache_dir / "imdb", args.imdb_max_age_hours)
    all_langs = [c.strip().lower() for c in args.all_votes_langs.split(",") if c.strip()]
    floor = min(args.min_votes, args.all_votes_min) if all_langs else args.min_votes
    titles = load_imdb(files["title.basics.tsv.gz"], files["title.ratings.tsv.gz"], floor)

    key = os.environ.get("TMDB_API_KEY", "").strip()
    tmdb = Tmdb(key, args.rate) if key and not args.no_tmdb else None
    if not key and not args.no_tmdb:
        log("WARNING: TMDB_API_KEY not set - building without countries/posters/certificates")
    cache = Cache(args.cache_dir / "tmdb_cache.sqlite")
    args.watch_countries = [c.strip().upper() for c in args.watch_countries.split(",") if c.strip()]
    if all_langs:
        keep = language_titles(tmdb, cache, all_langs, args.workers)
        titles = [t for t in titles if t["votes"] >= args.min_votes or t["id"] in keep]
        log(f"Kept {len(titles):,} titles: >= {args.min_votes:,} votes, plus {', '.join(all_langs)} titles "
            f"with >= {args.all_votes_min:,} votes")
    extra = enrich(titles, cache, tmdb, args)
    more = enrich_extra(titles, extra, cache, tmdb, args)
    build_output(titles, extra, args.out, args.min_votes, more, args.watch_countries)
    log_language_report(titles, extra, all_langs)
    if tmdb and args.upcoming_days > 0:
        try:
            build_upcoming(tmdb, args.out, args.upcoming_days)
        except SystemExit:
            raise
        except Exception as e:  # never lose the main catalog because of this
            log(f"WARNING: upcoming movies failed: {e}")
    if tmdb:
        try:
            build_showcase(tmdb, args.out)
        except Exception as e:
            log(f"WARNING: showcase art failed: {e}")


if __name__ == "__main__":
    main()
