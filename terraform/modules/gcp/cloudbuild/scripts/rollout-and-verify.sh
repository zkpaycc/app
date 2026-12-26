#!/usr/bin/env bash
set -euo pipefail

TAG="${IMAGE_TAG:-$(cat /workspace/.zkpay-image-tag)}"
IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"

current_pool_image() {
  gcloud run worker-pools describe "$1" --project="$PROJECT_ID" --region="$REGION" --format='value(spec.template.spec.containers[0].image)'
}

update_pool_image() {
  gcloud run worker-pools update "$1" --project="$PROJECT_ID" --region="$REGION" --image="$2"
}

run_migrations() {
  echo "Running expand-only database migrations (${MIGRATE_JOB})..."
  gcloud run jobs update "$MIGRATE_JOB" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
  gcloud run jobs execute "$MIGRATE_JOB" --project="$PROJECT_ID" --region="$REGION" --wait
}

# Runs as an `if` condition, where `set -e` does not apply, so every step returns its own failure.
roll_out_pools() {
  local pool
  for pool in "$MONITOR_POOL" "$WORKER_POOL"; do
    echo "Updating ${pool} worker pool..."
    update_pool_image "$pool" "$IMAGE_REF" || return 1
  done
  echo "Verifying worker Redis heartbeats (${CHECK_READINESS_JOB})..."
  gcloud run jobs update "$CHECK_READINESS_JOB" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF" || return 1
  gcloud run jobs execute "$CHECK_READINESS_JOB" --project="$PROJECT_ID" --region="$REGION" --wait
}

roll_back_pool() {
  update_pool_image "$1" "$2" || echo "ERROR: Rollback of ${1} to ${2} failed." >&2
}

PREVIOUS_MONITOR_IMAGE="$(current_pool_image "$MONITOR_POOL")"
PREVIOUS_WORKER_IMAGE="$(current_pool_image "$WORKER_POOL")"
if [ -z "$PREVIOUS_MONITOR_IMAGE" ] || [ -z "$PREVIOUS_WORKER_IMAGE" ]; then
  echo "ERROR: Cannot read the running image of ${MONITOR_POOL} and ${WORKER_POOL}; refusing to deploy without a rollback target." >&2
  exit 1
fi

if [ "${SKIP_MIGRATIONS:-false}" = "true" ]; then
  echo "Skipping database migrations."
else
  run_migrations
fi

if ! roll_out_pools; then
  echo "ERROR: Worker rollout failed; rolling back worker pools..." >&2
  roll_back_pool "$MONITOR_POOL" "$PREVIOUS_MONITOR_IMAGE"
  roll_back_pool "$WORKER_POOL" "$PREVIOUS_WORKER_IMAGE"
  exit 1
fi

# Last, because a payment on a network that the monitor does not watch yet would be missed.
echo "Updating ${API_SERVICE} service..."
gcloud run services update "$API_SERVICE" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"

echo "Verifying live https://${API_HOST}/readyz reports version ${TAG}..."
TAG_ESCAPED="${TAG//./\\.}"
MATCHED="false"
LAST_BODY=""
for _ in $(seq 1 15); do
  LAST_BODY="$(curl --fail --silent --show-error --max-time 15 "https://${API_HOST}/readyz" || true)"
  if grep -qE "\"version\"[[:space:]]*:[[:space:]]*\"${TAG_ESCAPED}\"" <<<"$LAST_BODY"; then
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
