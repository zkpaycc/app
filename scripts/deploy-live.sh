#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:-zkpay-518416}"
REGION="${GCP_REGION:-us-central1}"
AR_REPO="${LIVE_AR_REPO:-${REGION}-docker.pkg.dev/${PROJECT_ID}/zkpay-backend}"
API_HOST="${API_HOST:-api.zkpay.cc}"
export CLOUDSDK_CONFIG="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud-zkpay}"

ROLLBACK="false"
if [ "${1:-}" = "--rollback" ]; then
  ROLLBACK="true"
  shift
fi

TAG="${1:-}"
if [ -z "$TAG" ] || [ "$TAG" = "latest" ] || printf '%s' "$TAG" | grep -qE '(@sha256:|:latest$)'; then
  echo "Usage: $0 [--rollback] <immutable-image-tag>" >&2
  echo "Example: $0 v2.0.12-a1b2c3d4e5f6" >&2
  exit 2
fi

IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
CLOUD_AUTH="${SCRIPT_DIR}/../../.agents/skills/zkpay-cloud-auth/scripts/cloud-auth.sh"
if [ -x "$CLOUD_AUTH" ]; then
  "$CLOUD_AUTH" gcp
fi

ACTIVE_ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)')"
if [ -z "$ACTIVE_ACCOUNT" ]; then
  echo "ERROR: No active gcloud account in CLOUDSDK_CONFIG=${CLOUDSDK_CONFIG}. Run gcloud auth login first." >&2
  exit 1
fi
echo "Authenticated as: ${ACTIVE_ACCOUNT} (project=${PROJECT_ID}, region=${REGION})"

echo "Verifying immutable image exists in Artifact Registry: ${IMAGE_REF}"
gcloud artifacts docker images describe "$IMAGE_REF" --project="$PROJECT_ID" --format='value(image_summary.digest)' >/dev/null

PREV_MONITOR="$(gcloud run worker-pools describe zkpay-monitor --project="$PROJECT_ID" --region="$REGION" --format='value(template.containers[0].image)' || true)"
PREV_SWEEPER="$(gcloud run worker-pools describe zkpay-sweeper --project="$PROJECT_ID" --region="$REGION" --format='value(template.containers[0].image)' || true)"
PREV_RELAY="$(gcloud run worker-pools describe zkpay-relay --project="$PROJECT_ID" --region="$REGION" --format='value(template.containers[0].image)' || true)"

if [ "$ROLLBACK" != "true" ]; then
  echo "Running expand-only database migrations (zkpay-migrate)..."
  gcloud run jobs update zkpay-migrate --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
  gcloud run jobs execute zkpay-migrate --project="$PROJECT_ID" --region="$REGION" --wait
else
  echo "Rollback mode: skipping expand-only database migrations."
fi

echo "Updating zkpay-api service..."
gcloud run services update zkpay-api --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"

for role in monitor sweeper relay; do
  echo "Updating zkpay-${role} worker pool..."
  gcloud run worker-pools update "zkpay-${role}" --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
done

echo "Verifying worker Redis heartbeats (zkpay-check-readiness)..."
gcloud run jobs update zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --image="$IMAGE_REF"
if ! gcloud run jobs execute zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --wait; then
  echo "ERROR: Worker readiness verification failed; rolling back worker pools..." >&2
  [ -n "$PREV_MONITOR" ] && gcloud run worker-pools update zkpay-monitor --project="$PROJECT_ID" --region="$REGION" --image="$PREV_MONITOR" || true
  [ -n "$PREV_SWEEPER" ] && gcloud run worker-pools update zkpay-sweeper --project="$PROJECT_ID" --region="$REGION" --image="$PREV_SWEEPER" || true
  [ -n "$PREV_RELAY" ] && gcloud run worker-pools update zkpay-relay --project="$PROJECT_ID" --region="$REGION" --image="$PREV_RELAY" || true
  exit 1
fi

echo "Running live smoke checks against https://${API_HOST}..."
curl --fail --silent --show-error --max-time 15 "https://${API_HOST}/readyz"
echo ""
curl --fail --silent --show-error --max-time 15 -I "https://${API_HOST}/v2/registry" | grep -i '^x-zkpay-registry-sha256:'
echo "OK: Deployed ${IMAGE_REF} cleanly to ${API_HOST}"
