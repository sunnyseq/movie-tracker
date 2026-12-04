# ETL image: standard-library Python only.
FROM python:3.12-slim
WORKDIR /app
COPY etl/ etl/
ENTRYPOINT ["python", "etl/build_catalog.py", "--out", "/app/web/data", "--cache-dir", "/app/.cache"]
