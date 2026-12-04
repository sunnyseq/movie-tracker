#!/usr/bin/env bash
# Upload web/ to S3 (+ optional CloudFront invalidation). Needs the AWS CLI configured.
#   S3_BUCKET=my-bucket [CLOUDFRONT_DISTRIBUTION_ID=E123] deploy/deploy_s3.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && set -a && . ./.env && set +a
: "${S3_BUCKET:?Set S3_BUCKET}"
[ -f web/data/titles.json ] || { echo "web/data/titles.json missing - run the ETL first"; exit 1; }

# App shell + icons: short cache so updates arrive quickly.
aws s3 sync web/ "s3://$S3_BUCKET/" --delete --exclude "data/*" --cache-control "public,max-age=300"
# Catalog: always revalidate.
aws s3 sync web/data/ "s3://$S3_BUCKET/data/" --delete --cache-control "no-cache" --content-type "application/json"
aws s3 cp web/manifest.webmanifest "s3://$S3_BUCKET/manifest.webmanifest" --content-type "application/manifest+json" --cache-control "public,max-age=300"

if [ -n "${CLOUDFRONT_DISTRIBUTION_ID:-}" ]; then
  aws cloudfront create-invalidation --distribution-id "$CLOUDFRONT_DISTRIBUTION_ID" --paths "/*" >/dev/null
  echo "CloudFront invalidation requested"
fi
echo "Deployed to s3://$S3_BUCKET"
