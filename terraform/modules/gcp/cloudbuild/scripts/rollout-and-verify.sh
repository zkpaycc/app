#!/usr/bin/env bash
set -euo pipefail

TAG="$(cat /workspace/.zkpay-image-tag)"
IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"

PREV_MONITOR="$(gcloud run worker-pools describe "$MONITOR_POOL" --project="$PROJECT_ID" --region="$REGION" --format='value(template.containers[0].image)' || true)"
PREV_SWEEPER="$(gcloud run worker-pools describe "$SWEEPER_POOL" --project="$PROJECT_ID" --region="$REGION" --format='value(template.containers[0].image)' || true)"
PREV_RELAY="$(gcloud run worker-pools describe "$RELAY_POOL" --project="$PROJECT_ID" --region="$REGION" --format='value(template.containers[0].image)' || true)"

echo "Running expand-only database migrations (${MIGRATE_JOB})..."
gcloud run jobs update "$MIGRATE_JOB" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
gcloud run jobs execute "$MIGRATE_JOB" --project="$PROJECT_ID" --region="$REGION" --wait

echo "Updating ${API_SERVICE} service..."
gcloud run services update "$API_SERVICE" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"

for pool in "$MONITOR_POOL" "$SWEEPER_POOL" "$RELAY_POOL"; do
  echo "Updating ${pool} worker pool..."
  gcloud run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
done

echo "Verifying worker Redis heartbeats (${CHECK_READINESS_JOB})..."
gcloud run jobs update "$CHECK_READINESS_JOB" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
if ! gcloud run jobs execute "$CHECK_READINESS_JOB" --project="$PROJECT_ID" --region="$REGION" --wait; then
  echo "ERROR: Worker readiness verification failed; rolling back worker pools..." >&2
  [ -n "$PREV_MONITOR" ] && gcloud run worker-pools update "$MONITOR_POOL" --project="$PROJECT_ID" --region="$REGION" --image="$PREV_MONITOR" || true
  [ -n "$PREV_SWEEPER" ] && gcloud run worker-pools update "$SWEEPER_POOL" --project="$PROJECT_ID" --region="$REGION" --image="$PREV_SWEEPER" || true
  [ -n "$PREV_RELAY" ] && gcloud run worker-pools update "$RELAY_POOL" --project="$PROJECT_ID" --region="$REGION" --image="$PREV_RELAY" || true
  exit 1
fi

echo "Verifying live https://${API_HOST}/readyz reports version ${TAG}..."
TAG_ESCAPED="${TAG//./\\.}"
MATCHED="false"
LAST_BODY=""
for _ in $(seq 1 15); do
  LAST_BODY="$(curl --fail --silent --show-error --max-time 15 "https://${API_HOST}/readyz" || true)"
  if printf '%s' "$LAST_BODY" | grep -qE "\"version\"[[:space:]]*:[[:space:]]*\"${TAG_ESCAPED}\""; then
    echo "$LAST_BODY"
    MATCHED="true"
    break
  fi
  sleep 2
done
if [ "$MATCHED" != "true" ]; then
  echo "ERROR: Live /readyz version mismatch (expected '${TAG}'): ${LAST_BODY}" >&2
  exit 1
fi

curl --fail --silent --show-error --max-time 15 -I "https://${API_HOST}/v2/registry" | grep -i '^x-zkpay-registry-sha256:'
echo "OK: Deployed and verified ${TAG} live on https://${API_HOST}"
