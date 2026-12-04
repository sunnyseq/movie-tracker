"""Offline tests for the ETL (no network): python -m unittest discover etl/tests"""
import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_catalog as bc  # noqa: E402

BASICS = [
    "tconst\ttitleType\tprimaryTitle\toriginalTitle\tisAdult\tstartYear\tendYear\truntimeMinutes\tgenres",
    "tt0111161\tmovie\tThe Shawshank Redemption\tThe Shawshank Redemption\t0\t1994\t\\N\t142\tDrama",
    "tt0112870\tmovie\tDilwale Dulhania Le Jayenge\tDilwale Dulhania Le Jayenge\t0\t1995\t\\N\t189\tDrama,Romance",
    "tt4786824\ttvSeries\tThe Crown\tThe Crown\t0\t2016\t2023\t58\tBiography,Drama,History",
    "tt9999998\tmovie\tObscure Film\tObscure Film\t0\t2001\t\\N\t90\tComedy",
    "tt9999997\tmovie\tMarathi Gem\tMarathi Gem\t0\t2019\t\\N\t120\tDrama",
    "tt9999999\ttvEpisode\tSome Episode\tSome Episode\t0\t2001\t\\N\t30\tComedy",
]
RATINGS = [
    "tconst\taverageRating\tnumVotes",
    "tt0111161\t9.3\t2900000",
    "tt0112870\t8.0\t75000",
    "tt4786824\t8.6\t250000",
    "tt9999998\t6.0\t12",
    "tt9999997\t7.9\t40",
    "tt9999999\t7.0\t5000",
]

MOVIE_DETAIL = {
    "id": 19404, "origin_country": ["IN"], "original_language": "hi", "poster_path": "/ddlj.jpg",
    "overview": "Raj and Simran...",
    "spoken_languages": [{"iso_639_1": "hi"}, {"iso_639_1": "en"}],
    "watch/providers": {"results": {
        "IN": {"flatrate": [{"provider_id": 8, "provider_name": "Netflix", "logo_path": "/n.jpg", "display_priority": 1}],
               "rent": [{"provider_id": 2, "provider_name": "Apple TV", "logo_path": "/a.jpg"}]},
        "FR": {"flatrate": [{"provider_id": 99, "provider_name": "Other", "logo_path": "/o.jpg"}]},
    }},
    "release_dates": {"results": [
        {"iso_3166_1": "US", "release_dates": [{"certification": "NR", "type": 3}]},
        {"iso_3166_1": "IN", "release_dates": [{"certification": "", "type": 1}, {"certification": "U", "type": 3}]},
    ]},
}
TV_DETAIL = {
    "id": 65494, "origin_country": ["GB"], "original_language": "en", "poster_path": "/crown.jpg",
    "overview": "The Queen...",
    "seasons": [{"season_number": 0, "episode_count": 3}, {"season_number": 1, "episode_count": 10},
                {"season_number": 2, "episode_count": 10}],
    "content_ratings": {"results": [{"iso_3166_1": "US", "rating": "TV-MA"}]},  # no GB rating -> US fallback
}


def fake_get(self, path, **params):
    if path == "/discover/movie" and params.get("with_original_language") == "mr":
        return {"total_pages": 1, "results": [{"id": 555}]}
    if path == "/movie/555":
        return {"id": 555, "imdb_id": "tt9999997", "origin_country": ["IN"], "original_language": "mr",
                "poster_path": "/gem.jpg", "overview": "A Marathi film."}
    if path == "/find/tt0112870":
        return {"movie_results": [{"id": 19404}], "tv_results": []}
    if path == "/find/tt4786824":
        return {"movie_results": [], "tv_results": [{"id": 65494}]}
    if path.startswith("/find/"):
        return {"movie_results": [], "tv_results": []}
    if path == "/movie/19404":
        return MOVIE_DETAIL
    if path == "/tv/65494":
        return TV_DETAIL
    return None


class EtlTest(unittest.TestCase):
    def test_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            imdb = tmp / "cache" / "imdb"
            imdb.mkdir(parents=True)
            for name, lines in (("title.basics.tsv.gz", BASICS), ("title.ratings.tsv.gz", RATINGS)):
                with gzip.open(imdb / name, "wt", encoding="utf-8") as fh:
                    fh.write("\n".join(lines) + "\n")
            with mock.patch.object(bc.Tmdb, "get", fake_get), mock.patch.dict("os.environ", {"TMDB_API_KEY": "x"}):
                bc.main(["--out", str(tmp / "out"), "--cache-dir", str(tmp / "cache"), "--imdb-max-age-hours", "1e9"])

            cat = json.loads((tmp / "out" / "titles.json").read_text())
            f = {name: i for i, name in enumerate(cat["fields"])}
            rows = {r[f["id"]]: r for r in cat["rows"]}
            # obscure + episode dropped; the 40-vote Marathi film is kept (ALL_VOTES_LANGS defaults to mr)
            self.assertEqual(set(rows), {111161, 112870, 4786824, 9999997})
            self.assertEqual(cat["langs"][rows[9999997][f["lang"]]], "mr")

            ddlj = rows[112870]
            self.assertEqual(cat["countries"][ddlj[f["country"]]], "IN")
            self.assertEqual(cat["certs"][ddlj[f["cert"]]], "IN:U")
            self.assertEqual(ddlj[f["poster"]], "/ddlj.jpg")
            self.assertEqual([cat["genres"][g] for g in ddlj[f["genres"]]], ["Drama", "Romance"])

            crown = rows[4786824]
            self.assertEqual(cat["types"][crown[f["type"]]], "tvSeries")
            self.assertEqual(cat["certs"][crown[f["cert"]]], "US:TV-MA")
            self.assertEqual(crown[f["end"]], 2023)

            shard = json.loads((tmp / "out" / "details" / f"{112870 % cat['shards']:02d}.json").read_text())
            self.assertEqual(shard["112870"], {"o": "Raj and Simran...", "k": "m19404", "sl": ["hi", "en"]})
            crown_detail = json.loads((tmp / "out" / "details" / f"{4786824 % cat['shards']:02d}.json").read_text())["4786824"]
            self.assertEqual((crown_detail["k"], crown_detail["ss"]), ("t65494", [10, 10]))  # specials skipped

            self.assertEqual(cat["watch"], ["IN"])
            watch = json.loads((tmp / "out" / "watch" / "IN.json").read_text())
            self.assertEqual(watch["titles"], {"112870": [[8], [2], []]})
            self.assertEqual(watch["providers"][0], [8, "Netflix", "/n.jpg", 1])

            # Second run: everything cached, so TMDB must not be called again.
            with mock.patch.object(bc.Tmdb, "get", side_effect=AssertionError("no calls")), \
                    mock.patch.dict("os.environ", {"TMDB_API_KEY": "x"}):
                bc.main(["--out", str(tmp / "out"), "--cache-dir", str(tmp / "cache"), "--imdb-max-age-hours", "1e9"])

    def test_upcoming(self):
        from datetime import date, timedelta
        soon = (date.today() + timedelta(days=30)).isoformat()
        late = (date.today() + timedelta(days=500)).isoformat()

        def get(self, path, **params):
            if path == "/genre/movie/list":
                return {"genres": [{"id": 28, "name": "Action"}]}
            if path == "/discover/movie":
                if params.get("page") != 1:
                    return {"results": [], "total_pages": 1}
                return {"total_pages": 1, "results": [
                    {"id": 1, "title": "Big Film", "original_title": "Big Film", "release_date": soon,
                     "poster_path": "/a.jpg", "genre_ids": [28], "original_language": "hi", "popularity": 50.0},
                    {"id": 2, "title": "No Poster", "release_date": soon, "poster_path": None},
                    {"id": 3, "title": "Too Late", "release_date": late, "poster_path": "/c.jpg"},
                ]}
            if path == "/movie/1":
                return {"imdb_id": "tt1234567", "origin_country": ["IN"], "release_date": soon, "runtime": 150,
                        "release_dates": {"results": [{"iso_3166_1": "IN", "release_dates": [{"certification": "UA", "type": 3}]}]}}
            if path == "/movie/3":
                return {"release_date": late}
            return None

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(bc.Tmdb, "get", get):
            bc.build_upcoming(bc.Tmdb("x", 1000), Path(tmp))
            items = json.loads((Path(tmp) / "upcoming.json").read_text())["items"]
        self.assertEqual(len(items), 1)
        it = items[0]
        self.assertEqual((it["imdb"], it["country"], it["cert"], it["genres"], it["orig"]),
                         ("tt1234567", "IN", "IN:UA", ["Action"], None))

    def test_showcase(self):
        def get(self, path, **params):
            if path == "/trending/all/week" and params["page"] == 1:
                return {"results": [
                    {"id": 1, "media_type": "movie", "title": "A", "release_date": "2026-01-02", "backdrop_path": "/b1", "poster_path": "/p1"},
                    {"id": 2, "media_type": "tv", "name": "B", "first_air_date": "2025-05-01", "backdrop_path": "/b2", "poster_path": "/p2"},
                    {"id": 3, "media_type": "person", "name": "C", "backdrop_path": "/b3", "poster_path": "/p3"},
                    {"id": 4, "media_type": "movie", "title": "No art", "backdrop_path": None, "poster_path": "/p4"}]}
            if path == "/movie/popular":
                return {"results": [{"id": 1, "title": "A", "backdrop_path": "/b1", "poster_path": "/p1"}]}
            return {"results": []}

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(bc.Tmdb, "get", get):
            bc.build_showcase(bc.Tmdb("x", 1000), Path(tmp))
            items = json.loads((Path(tmp) / "showcase.json").read_text())["items"]
        self.assertEqual([(i["k"], i["t"], i["y"]) for i in items], [("m1", "A", 2026), ("t2", "B", 2025)])

    def test_cert_fallback(self):
        self.assertEqual(bc.pick_tv_cert({"results": [{"iso_3166_1": "KR", "rating": "15"}]}, "KR"), ("15", "KR"))
        self.assertEqual(bc.pick_movie_cert({"results": []}, "FR"), (None, None))


if __name__ == "__main__":
    unittest.main()
