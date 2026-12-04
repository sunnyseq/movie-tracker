#!/usr/bin/env python3
"""Write web/data/sample.json: a tiny demo catalog (same format as titles.json) so the
app works before the real ETL has run. Ratings/votes are approximate snapshots."""
import json
from pathlib import Path

# (imdb, type, title, original, year, end, runtime, genres, rating, votes, country, lang, cert, overview)
S = [
    ("tt0111161", 0, "The Shawshank Redemption", None, 1994, None, 142, "Drama", 9.3, 2900000, "US", "en", "US:R",
     "Two imprisoned men bond over a number of years, finding solace and eventual redemption through acts of common decency."),
    ("tt0468569", 0, "The Dark Knight", None, 2008, None, 152, "Action,Crime,Drama", 9.0, 2900000, "US", "en", "US:PG-13",
     "Batman faces the Joker, a criminal mastermind who wants to plunge Gotham City into anarchy."),
    ("tt1375666", 0, "Inception", None, 2010, None, 148, "Action,Adventure,Sci-Fi", 8.8, 2600000, "US", "en", "US:PG-13",
     "A thief who steals corporate secrets through dream-sharing technology is given the inverse task of planting an idea."),
    ("tt0112870", 0, "Dilwale Dulhania Le Jayenge", None, 1995, None, 189, "Drama,Romance", 8.0, 75000, "IN", "hi", "IN:U",
     "Raj and Simran fall in love on a trip across Europe, but Simran's father has already promised her to another man."),
    ("tt1187043", 0, "3 Idiots", None, 2009, None, 170, "Comedy,Drama", 8.4, 430000, "IN", "hi", "IN:UA",
     "Two friends search for their long-lost college companion, who inspired them to think differently."),
    ("tt8178634", 0, "RRR", None, 2022, None, 187, "Action,Drama", 7.8, 170000, "IN", "te", "IN:UA",
     "A fictional story about two legendary revolutionaries and their journey away from home before they began fighting for their country."),
    ("tt15097216", 0, "Jai Bhim", None, 2021, None, 164, "Crime,Drama,Mystery", 8.7, 210000, "IN", "ta", "IN:A",
     "A lawyer fights for justice for a tribal woman whose husband goes missing after police custody."),
    ("tt6751668", 0, "Parasite", "Gisaengchung", 2019, None, 132, "Drama,Thriller", 8.5, 1000000, "KR", "ko", "KR:15",
     "Greed and class discrimination threaten the newly formed symbiotic relationship between the wealthy Park family and the destitute Kim clan."),
    ("tt10919420", 1, "Squid Game", "Ojingeo geim", 2021, 2025, 55, "Action,Drama,Thriller", 8.0, 600000, "KR", "ko", "KR:18",
     "Hundreds of cash-strapped players accept a strange invitation to compete in children's games with deadly stakes."),
    ("tt0364569", 0, "Oldboy", "Oldeuboi", 2003, None, 101, "Action,Drama,Mystery", 8.3, 640000, "KR", "ko", "KR:18",
     "After being kidnapped and imprisoned for fifteen years, Oh Dae-Su is released, only to find he must find his captor in five days."),
    ("tt0211915", 0, "Amélie", "Le fabuleux destin d'Amélie Poulain", 2001, None, 122, "Comedy,Romance", 8.3, 800000, "FR", "fr", "FR:U",
     "A shy Parisian waitress decides to change the lives of those around her for the better, while struggling with her own isolation."),
    ("tt1675434", 0, "The Intouchables", "Intouchables", 2011, None, 112, "Biography,Comedy,Drama", 8.5, 920000, "FR", "fr", "FR:U",
     "After he becomes a quadriplegic from a paragliding accident, an aristocrat hires a young man from the projects to be his caregiver."),
    ("tt0457430", 0, "Pan's Labyrinth", "El laberinto del fauno", 2006, None, 118, "Drama,Fantasy,War", 8.2, 720000, "ES", "es", "ES:16",
     "In the Falangist Spain of 1944, a bookish young girl escapes into an eerie but captivating fantasy world."),
    ("tt6468322", 1, "Money Heist", "La casa de papel", 2017, 2021, 70, "Action,Crime,Drama", 8.2, 540000, "ES", "es", "ES:16",
     "An unusual group of robbers attempt to carry out the most perfect robbery in Spanish history."),
    ("tt4786824", 1, "The Crown", None, 2016, 2023, 58, "Biography,Drama,History", 8.6, 250000, "GB", "en", "US:TV-MA",
     "Follows the political rivalries and romance of Queen Elizabeth II's reign and the events that shaped the second half of the twentieth century."),
    ("tt2442560", 1, "Peaky Blinders", None, 2013, 2022, 60, "Crime,Drama", 8.8, 680000, "GB", "en", "GB:15",
     "A gangster family epic set in 1900s England, centring on a gang who sew razor blades in the peaks of their caps."),
    ("tt0475784", 1, "Westworld", None, 2016, 2022, 62, "Drama,Mystery,Sci-Fi", 8.5, 540000, "US", "en", "US:TV-MA",
     "At the intersection of the near future and the reimagined past, explore a world in which every human appetite can be indulged."),
    ("tt0903747", 1, "Breaking Bad", None, 2008, 2013, 49, "Crime,Drama,Thriller", 9.5, 2200000, "US", "en", "US:TV-MA",
     "A chemistry teacher diagnosed with inoperable lung cancer turns to manufacturing and selling methamphetamine."),
    ("tt7678620", 1, "Bluey", None, 2018, None, 7, "Animation,Comedy,Family", 9.3, 32000, "AU", "en", "AU:G",
     "The slice-of-life adventures of an energetic Blue Heeler puppy who lives with her mum, dad and little sister."),
    ("tt1392190", 0, "Mad Max: Fury Road", None, 2015, None, 120, "Action,Adventure,Sci-Fi", 8.1, 1100000, "AU", "en", "AU:MA15+",
     "In a post-apocalyptic wasteland, a woman rebels against a tyrannical ruler in search of her homeland with the help of a drifter."),
    ("tt0245429", 0, "Spirited Away", "Sen to Chihiro no kamikakushi", 2001, None, 125, "Animation,Adventure,Family", 8.6, 880000, "JP", "ja", "JP:G",
     "During her family's move to the suburbs, a sullen 10-year-old girl wanders into a world ruled by gods, witches and spirits."),
    ("tt0299977", 0, "Hero", "Ying xiong", 2002, None, 120, "Action,Adventure,Drama", 7.9, 190000, "CN", "zh", "US:PG-13",
     "A defense officer tells the king of Qin of his legendary acts of defeating three assassins."),
    ("tt0190332", 0, "Crouching Tiger, Hidden Dragon", "Wo hu cang long", 2000, None, 120, "Action,Adventure,Drama", 7.9, 280000, "TW", "zh", "US:PG-13",
     "A young Chinese warrior steals a sword from a famed swordsman and then escapes into a world of romantic adventure with a mysterious man."),
    ("tt5074352", 0, "Dangal", None, 2016, None, 161, "Action,Biography,Drama", 8.3, 210000, "IN", "hi", "IN:U",
     "Former wrestler Mahavir Singh Phogat trains his daughters to become world-class wrestlers."),
    ("tt7019842", 0, "Drishyam 2", None, 2021, None, 152, "Crime,Drama,Thriller", 8.3, 45000, "IN", "ml", "IN:UA",
     "A gripping tale of an investigation and a family threatened by it, six years after the events of the first film."),
    ("tt4154796", 0, "Avengers: Endgame", None, 2019, None, 181, "Action,Adventure,Drama", 8.4, 1300000, "US", "en", "US:PG-13",
     "After the devastating events of Infinity War, the Avengers assemble once more to reverse Thanos' actions."),
    ("tt2085059", 1, "Black Mirror", None, 2011, None, 60, "Crime,Drama,Mystery", 8.7, 650000, "GB", "en", "GB:15",
     "An anthology series exploring a twisted, high-tech near-future where humanity's greatest innovations and darkest instincts collide."),
    ("tt5753856", 1, "Dark", None, 2017, 2020, 60, "Crime,Drama,Mystery", 8.7, 480000, "DE", "de", "DE:16",
     "A family saga with a supernatural twist, set in a German town where the disappearance of two children exposes relationships among four families."),
]


def main():
    lookups = {k: [] for k in ("genres", "countries", "langs", "certs")}

    def idx(table, v):
        if v is None:
            return None
        lst = lookups[table]
        if v not in lst:
            lst.append(v)
        return lst.index(v)

    rows, overviews = [], {}
    for (tid, typ, title, orig, year, end, rt, genres, rating, votes, cc, lang, cert, ov) in S:
        num = int(tid[2:])
        rows.append([num, typ, title, orig, year, end, rt, [idx("genres", g) for g in genres.split(",")],
                     rating, votes, idx("countries", cc), idx("langs", lang), idx("certs", cert), None])
        overviews[str(num)] = ov
    rows.sort(key=lambda r: -r[9])
    out = {
        "v": 1, "sample": True, "generated": None, "minVotes": None,
        "fields": ["id", "type", "title", "orig", "year", "end", "runtime", "genres",
                   "rating", "votes", "country", "lang", "cert", "poster"],
        "types": ["movie", "tvSeries", "tvMiniSeries"], **lookups, "shards": 64,
        "rows": rows, "overviews": overviews,
    }
    path = Path(__file__).resolve().parents[1] / "web" / "data" / "sample.json"
    path.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {path} ({len(rows)} titles)")


if __name__ == "__main__":
    main()
