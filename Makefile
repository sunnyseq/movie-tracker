# Convenience targets (reads .env if present).
-include .env
export

.PHONY: catalog catalog-imdb-only sample serve test deploy-s3

catalog:            ## Full catalog: IMDb + TMDB enrichment (needs TMDB_API_KEY)
	python3 etl/build_catalog.py --out web/data --cache-dir .cache

catalog-imdb-only:  ## Quick catalog without TMDB (no countries/posters/age ratings)
	python3 etl/build_catalog.py --out web/data --cache-dir .cache --no-tmdb

sample:             ## Regenerate the small demo catalog
	python3 etl/make_sample.py

serve:              ## Serve the app on http://localhost:8080 (and your LAN IP)
	cd web && python3 -m http.server 8080 --bind 0.0.0.0

test:
	python3 -m unittest discover -s etl/tests -v

deploy-s3:
	deploy/deploy_s3.sh
