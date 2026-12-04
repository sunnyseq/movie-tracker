# Movie & TV Tracker

A personal, IMDb-style catalog of well-known movies and TV shows from every region
(Hollywood, Bollywood/Tollywood/Kollywood…, Korea, Spain, France, UK, Australia, China, Japan…),
with filters, your own 1–10 rating and a "watched" flag. It is a mobile-first PWA you can install on your phone.

- **Catalog**: built nightly from the IMDb non-commercial datasets and enriched from TMDB
  (home country, language, poster, overview, home-country age rating).
- **Your data** (ratings, watched, watched date) stays in your browser's `localStorage`, separate from
  the catalog, so a catalog refresh never overwrites it. Use **⋮ → Export** to back it up, and
  **Import** to restore it or copy it to another device.
- **Hosting**: GitHub Pages, rebuilt every day by GitHub Actions. No server and no cost.
  `deploy/deploy_s3.sh` covers S3 + CloudFront, and `docker-compose.yml` covers self-hosting.

```
etl/build_catalog.py     IMDb download → filter → TMDB enrichment (SQLite cache) → web/data/titles.json + details/
etl/make_sample.py       regenerates the 28-title demo catalog (web/data/sample.json)
etl/tests/               offline tests (no network needed)
web/                     the app: index.html, app.js, styles.css, sw.js, manifest, icons
.github/workflows/       nightly build + GitHub Pages deploy
deploy/                  S3 script, nginx config
```

---

## 1. Get a TMDB API key (free, about 5 minutes)

1. Create an account at https://www.themoviedb.org/signup.
2. Go to **Settings → API** (https://www.themoviedb.org/settings/api) and request a **Developer** key.
   Choose personal/non-commercial use and describe it as "personal movie catalog".
3. Copy either the **API Key** (v3, a short hex string) or the **API Read Access Token** (v4, starts with `eyJ`).
   Both work.

Without a key the app still works, but titles have no posters, countries, overviews or age ratings.

## 2. Put it on your phone with GitHub Pages (recommended)

This repo is **public**, so GitHub Pages is free.

1. **Merge this branch into `main`**: open a PR from `claude/movie-tracker-setup-8e5j74` and merge it.
   The workflow only deploys from `main`.
2. **Add the key as a secret**: Repo → **Settings → Secrets and variables → Actions → New repository secret**
   - Name: `TMDB_API_KEY`, Value: your key.
   - Optional: under the **Variables** tab add `MIN_VOTES` (default `1000`; use `5000` for a smaller, faster catalog)
     and `WATCH_COUNTRIES` (default `IN,US,GB`) for where-to-watch data, and `ALL_VOTES_LANGS` (default `mr`):
     original languages whose titles are all kept, whatever their vote count (e.g. `mr,gu,bn`).
3. **Turn on Pages**: Repo → **Settings → Pages → Build and deployment → Source: GitHub Actions**.
4. **Run the first build**: Repo → **Actions → "Build catalog & deploy to GitHub Pages" → Run workflow**.
   - The **first run takes about 1.5–2 hours**, because it looks up about 90k titles on TMDB. Progress
     is cached, so if the run is cut short, the next run picks up where it stopped.
   - After that it runs **every night**, and only new titles (plus a small batch of stale ones) hit TMDB,
     so nightly runs take a few minutes.
5. **Open the app**: `https://sunnyseq.github.io/movie-tracker/`. The link is also shown on the workflow run.
6. **Install it on your phone**:
   - **Android (Chrome)**: open the link, then **⋮ → Add to Home screen / Install app**.
   - **iPhone (Safari)**: open the link, then **Share → Add to Home Screen**.

> The site URL is public, like the repo, but it only contains the catalog. Your ratings and watched list
> stay on your device and are never uploaded.

## 3. Run it locally (WSL / Docker Desktop)

### Option A: plain Python (no dependencies)
```bash
git clone https://github.com/sunnyseq/movie-tracker.git && cd movie-tracker
cp .env.example .env                 # put your TMDB_API_KEY in .env
make test                            # offline tests
make catalog                         # full build (first run 1.5–2 h; later runs are incremental)
#   or quick test run:  set -a; . ./.env; set +a; python3 etl/build_catalog.py --max-new 500
#   or IMDb only:       make catalog-imdb-only        (about 5 minutes, no posters or countries)
make serve                           # http://localhost:8080
```
Without a built catalog the app shows the 28-title **demo catalog**, so you can try it straight away
with just `make serve`.

**From your phone on the same Wi-Fi:** WSL2 sits behind NAT, so either use Docker (Option B) or run
`make serve` and forward the port in PowerShell (as Admin):
`netsh interface portproxy add v4tov4 listenport=8080 connectport=8080 connectaddress=$(wsl hostname -I)`.
Then browse to `http://<your-PC-LAN-IP>:8080`. Over plain HTTP on a LAN the app works, but "Install"
and offline mode need HTTPS (GitHub Pages gives you that).

### Option B: Docker Desktop
```bash
cp .env.example .env                       # add TMDB_API_KEY
docker compose run --rm etl                # builds web/data/ (add --max-new 500 for a quick test)
docker compose up -d web                   # http://localhost:8080, also reachable from your LAN
```
For a nightly refresh on your own machine, add a cron entry (or an Airflow `BashOperator`) that runs
`docker compose run --rm etl` at, say, 05:00.

## 4. Alternative hosting: S3 + CloudFront
```bash
make catalog
S3_BUCKET=my-tracker-bucket CLOUDFRONT_DISTRIBUTION_ID=E123ABC deploy/deploy_s3.sh
```
Use a private bucket with CloudFront Origin Access Control and HTTPS. Schedule both commands nightly.
Cloudflare Pages also works: point it at this repo with no build command and `web` as the output
directory, but you then need to build `web/data` yourself (for example from the GitHub Action).

## Using the app
The bottom bar has four sections:
- **Browse**: the full catalog with search, filters and sorting (details below).
- **Upcoming**: popular movies releasing in the next 12 months, from every major industry, grouped by month,
  with a countdown. Filter by industry, or tap **On my watchlist**.
- **Watchlist**: everything you bookmarked, including upcoming movies. Filter by Movies, Series, Upcoming
  or Released, and sort by date added, IMDb rating, release date or title. Marking a title watched removes
  it from the watchlist.
- **Watched**: everything you've watched, with **your rating** and the watched date, plus totals (watched,
  this year, your average). Filter Rated or Not rated, and sort by watched date, your rating, IMDb rating,
  year or title.

**Start-up and profiles**: the splash screen stays until you tap **Tap to continue**. Then a full-screen
**"Who's watching?"** screen (like Netflix) shows your profiles over cover art of popular titles that changes every few
seconds. Tap a profile to start, **＋ Add profile** to create one, or **Manage profiles** to edit or delete one (name,
avatar, colour and where-to-watch country). The round avatar at the top brings this screen back. Each profile has its
own ratings, watched list, series progress and watchlist. Profiles are stored on the device.

**Where to watch**: each title shows the services that **stream**, **rent** or **sell** it in your profile's country,
plus its original spoken **languages**. Per-service dubs and subtitles are not published by any free data source.
In Browse, filter by **Streaming on** (e.g. Netflix, JioHotstar) and by **Original language**. Data comes from
JustWatch via TMDB, refreshed about every 10 days. Countries are set with the `WATCH_COUNTRIES` repo variable
(default `IN,US,GB`).

**Series progress**: open a series and pick season + last episode (or use +1 / Season done / All done).
A progress bar shows on its card, it appears under **Watched → Watching**, and finishing the last episode marks
the series watched.

**Views and pages** (all sections):
- Switch between **List** (cards with details), **Grid** (posters) and **Compact** (dense rows; a sortable-looking
  table on desktop) with the three icons next to the sort menu. The choice is remembered.
- Results come in **pages** (40 cards, 60 posters or 100 rows). Use Prev/Next, the page numbers, or type a page number.
  When sorted by **Title**, an **A–Z bar** jumps straight to a letter.

**Phone, tablet and desktop**: on phones the sections are at the bottom and filters slide up. On tablets, details open
in a centred window. On desktops (≥ 1100 px wide) the sections move to a left rail and the **filters stay open in a
sidebar**, applying as you click. Keyboard: `/` focuses search, `Esc` closes a window.

In Browse:
- **Search** by title (accents ignored; the original-language title matches too).
- **Quick chips**: Movies / Series / Not watched / Watched / Rated by me.
- **Filters** (⚙ button): type, industry/country (India is split into Bollywood, Tollywood, Kollywood,
  Mollywood…), genres (match any or all), year range, minimum IMDb rating, minimum votes, runtime,
  home-country age rating, watched, my rating.
- **Sort** by IMDb rating, votes, year, my rating, watched date or title. ↓/↑ flips the order.
- **Tap a title** to see details and the overview, set your rating (tap the same number again to
  clear it), mark it watched, change the watched date, add it to your **watchlist**, or open it on IMDb or TMDB.
- **⋮ menu**: stats, **export/import backup** (do this now and then, because clearing browser data
  erases ratings), and loading a `titles.json` file by hand.
- Filters and sort are remembered. The app works offline after the first visit, and posters you
  have already seen are cached.
- **Updates**: every deploy gets a new build number, and an open app reloads itself once the new version is
  installed (it checks when you switch back to the tab and every 30 minutes). If a desktop browser still shows an old
  version from before this was added, press **Ctrl+Shift+R** (Mac: **Cmd+Shift+R**) once.

## How the catalog is built
- IMDb `title.basics` + `title.ratings`: keeps `movie`, `tvSeries`, `tvMiniSeries`, non-adult, `numVotes ≥ MIN_VOTES`.
  Titles whose original language is in `ALL_VOTES_LANGS` (default Marathi) are kept with any number of votes: TMDB's
  full list for that language is fetched weekly with `/discover` and matched to IMDb ids.
- TMDB `/find/{imdb_id}` → `/movie/{id}?append_to_response=release_dates` or
  `/tv/{id}?append_to_response=content_ratings`.
- **Age rating** = the certificate of the title's home country (`origin_country`, else the first production
  country). If that country has none, the US rating is used and the app says which country it came from.
- TMDB results are cached in `.cache/tmdb_cache.sqlite` by IMDb ID. Titles TMDB doesn't know are
  retried after 30 days, and known ones are refreshed after 120 days (at most 1,500 per run).
  The request rate is capped at 35/s and 429s are retried.
- **Upcoming**: TMDB `/discover/movie` for the next 365 days, sorted by popularity, both globally and per
  origin country (India, US, Korea, UK, Japan, China, France, Spain, …), plus one detail call each for the
  IMDb id, home country and age rating. Written to `upcoming.json` (about 1,000 movies) on every run.
  `--upcoming-days 0` skips it.
- **Cover art** for the profile screen: TMDB trending and popular movies/series (about 10 calls) → `showcase.json`.
- Output: `titles.json` (array-of-arrays + lookup tables, about 8 MB raw / about 3 MB gzipped for about
  90k titles) and 64 `details/NN.json` shards with overviews, loaded only when you open a title.

Useful flags: `--min-votes`, `--max-new N` (cap TMDB lookups per run), `--no-tmdb`, `--rate`, `--workers`,
`--refresh-days`. Run `python3 etl/build_catalog.py -h` for all of them.

## Notes and limits
- Personal, non-commercial use only, under the IMDb dataset terms and TMDB API terms.
  *This product uses the TMDB API but is not endorsed or certified by TMDB.*
- Ratings are stored per browser and per device. Moving them across devices is manual (export/import).
  Automatic cross-device sync (for example Lambda + DynamoDB) can be added later.
- No Rotten Tomatoes scores (decided in `CLAUDE.md`).
