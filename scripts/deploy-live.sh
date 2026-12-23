#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"

SKIP_MIGRATIONS="false"
if [ "${1:-}" = "--rollback" ]; then
  SKIP_MIGRATIONS="true"
  shift
fi

TAG="${1:-}"
if [ -z "$TAG" ] || [ "$TAG" = "latest" ] || grep -qE '(@sha256:|:latest$)' <<<"$TAG"; then
  echo "Usage: $0 [--rollback] <immutable-image-tag>" >&2
  echo "Normal deploys trigger automatically in GCP Cloud Build on main push (approve via Google 2FA)." >&2
  exit 2
fi

for cmd in gcloud curl grep jq; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: Required command '${cmd}' not found in PATH." >&2
    exit 1
  fi
done

# shellcheck source=scripts/gcp-login.sh
source "${SCRIPT_DIR}/gcp-login.sh"
AR_REPO="${LIVE_AR_REPO:-${REGION}-docker.pkg.dev/${PROJECT_ID}/zkpay-backend}"

ACTIVE_ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)')"
if [ -z "$ACTIVE_ACCOUNT" ]; then
  echo "ERROR: No active gcloud account in CLOUDSDK_CONFIG=${CLOUDSDK_CONFIG}. Run gcloud auth login first." >&2
  exit 1
fi
echo "Authenticated as: ${ACTIVE_ACCOUNT}"

API_HOST="$(gcloud run services describe zkpay-api --project="$PROJECT_ID" --region="$REGION" --format=json \
  | jq -r '.spec.template.spec.containers[0].env[]? | select(.name == "JWT_ISSUER").value | ltrimstr("https://")')"
if [ -z "$API_HOST" ]; then
  echo "ERROR: Cannot read the public API host from JWT_ISSUER on zkpay-api." >&2
  exit 1
fi

IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"
echo "Verifying immutable image exists in Artifact Registry: ${IMAGE_REF}"
gcloud artifacts docker images describe "$IMAGE_REF" --project="$PROJECT_ID" --format='value(image_summary.digest)' >/dev/null

export PROJECT_ID REGION AR_REPO API_HOST SKIP_MIGRATIONS
export IMAGE_TAG="$TAG"
export API_SERVICE="zkpay-api"
export MONITOR_POOL="zkpay-monitor"
export WORKER_POOL="zkpay-worker"
export MIGRATE_JOB="zkpay-migrate"
export CHECK_READINESS_JOB="zkpay-check-readiness"
exec bash "${SCRIPT_DIR}/../terraform/modules/gcp/cloudbuild/scripts/rollout-and-verify.sh"
