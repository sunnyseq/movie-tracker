# Movie & TV Tracker — project brief

Personal, IMDb-style catalog of well-known movies and TV shows from all regions
(Hollywood, Bollywood, Spain, France, UK, Australia, Korea, China, etc.) with filters,
my own rating, and a "watched" flag. Personal, non-commercial use only. Used mainly on my phone.

## Decisions made
- **No Rotten Tomatoes scores** (no public API; OMDb's free tier is too slow to cover the catalog).
- **Skip obscure titles**: keep only titles with at least ~1,000 IMDb votes (adjustable; 5,000 = smaller catalog).
  Exception: original languages in `ALL_VOTES_LANGS` (default `mr`, Marathi) keep every IMDb-rated title. They are
  found via TMDB `/discover/{movie,tv}?with_original_language=` (re-scanned weekly, mapping cached in `langmap`).
- **Language filter = TMDB original language only** (never streaming/dub languages); cards show it when the industry
  name doesn't already imply it.
- **Censor/age rating = each title's home-country certificate** (CBFC for India, MPA for US, BBFC for UK,
  KMRB for Korea, ...). If that country has none, fall back to the US rating and show which country it came from.
- **TV shows**: a "watched" toggle for the whole show, plus optional season/episode progress (see below).
- Dev environment: WSL on Windows + Docker Desktop, Python available.
- **Git workflow (owner's decision, 2026-12-04): commit and push directly to `main`, no pull requests.**
  Each push to `main` that touches `web/`, `etl/` or the workflow redeploys the site (about 3 minutes).

## Data sources
1. **IMDb non-commercial datasets** (https://datasets.imdbws.com/, refreshed daily):
   - `title.basics.tsv.gz` → tconst, titleType, primaryTitle, originalTitle, startYear, endYear, runtimeMinutes, genres
   - `title.ratings.tsv.gz` → averageRating, numVotes
   - Keep titleType in {movie, tvSeries, tvMiniSeries}, isAdult = 0, numVotes >= threshold.
2. **TMDB API** (free key, non-commercial):
   - `/find/{imdb_id}?external_source=imdb_id` → TMDB id
   - Movies: `/movie/{id}?append_to_response=release_dates` → origin_country / production_countries,
     original_language, poster_path, overview; certification from release_dates for the origin country.
   - TV: `/tv/{id}?append_to_response=content_ratings` → origin_country, poster_path, overview, rating.
   - Respect rate limits; cache by IMDb ID; only enrich new titles on each run.

## Filters / features
- Text search by title
- Country / industry, year range, genre (multi), movie vs series
- IMDb rating (min), minimum votes, runtime, home-country age rating
- My rating, watched / not watched
- Sort by IMDb rating, votes, year, my rating, title
- Tap a title: details, set my rating (1–10), toggle watched
- Mobile-first UI: cards, slide-up filter panel, installable (PWA)
- Profiles (device-local): each has its own user data (`mt.user.v1` for the first, `mt.user.v1.<id>` for others),
  avatar, colour and where-to-watch country.
- Start-up: splash screen that stays until tapped ("Tap to continue"), then a full-screen Netflix-style "Who's watching?"
  picker (always shown; add / manage profiles there) over cycling cover art from `data/showcase.json`
  (TMDB trending/popular backdrops, refreshed each build; falls back to catalog posters). The avatar button reopens it.
- Updates: the deploy workflow stamps a build number into `index.html` (`?v=` on app.js/styles.css) and `sw.js`;
  the service worker revalidates (`cache: "no-cache"`) and the page reloads once when a new worker takes over.
- Where to watch: TMDB watch/providers (JustWatch) for `WATCH_COUNTRIES` → `data/watch/<CC>.json`; spoken languages
  in detail shards (per-service dub/subtitle languages are not available from any free source). Filters: original
  language, streaming service.
- Series progress: season/episode picker using TMDB season episode counts (detail shards `ss`), progress bar on cards,
  "Watching" filter; finishing marks the series watched.
- Paged results (no infinite scroll): 40/60/100 per page by view; A–Z jump bar when sorted by title.
- View modes: list / grid (posters) / compact (table on desktop), remembered in localStorage.
- Responsive: phone = bottom tabs + slide-up sheets; ≥760px = centred dialogs; ≥1100px = left nav rail + docked
  filter sidebar with live filtering.
- Bottom tabs: Browse | Upcoming (movies releasing in the next 12 months, TMDB discover → `upcoming.json`)
  | Watchlist | Watched (list with my rating + watched date, totals).
- Watchlist flag per title (also for upcoming movies, keyed `tm<tmdbId>` until an IMDb id exists); marking watched
  removes it from the watchlist.
- User data (my rating, watched, watched date, watchlist + date added, plus a small title snapshot so lists still
  render if a title leaves the catalog) stored separately from the catalog so refreshes never overwrite it.

## Hosting — decided
- **B, on GitHub Pages** (repo is public, so Pages is free): `.github/workflows/build-and-deploy.yml` runs the
  ETL nightly (TMDB cache persisted with actions/cache) and deploys `web/`. Needs the `TMDB_API_KEY` repo secret.
- Ratings live in browser localStorage per device, with export/import backup. Lambda + DynamoDB sync could come later.
- Alternatives kept working: `deploy/deploy_s3.sh` (S3 + CloudFront) and `docker-compose.yml` (local nginx).

## Build plan
1. `etl/build_catalog.py` — download IMDb files, filter, enrich via TMDB, write compact `titles.json`
   (array-of-arrays + lookup tables to keep size small). Runnable via cron, Docker, or an Airflow DAG.
2. `web/` — static mobile-first app (vanilla JS or lightweight framework) that loads `titles.json`,
   filters client-side, and stores user data.
3. Deploy script for the chosen host.
