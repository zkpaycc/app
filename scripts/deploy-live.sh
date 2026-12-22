#!/usr/bin/env bash
set -euo pipefail

REPO="${GITHUB_REPO:-zkpaycc/app}"
PROJECT_ID="${GCP_PROJECT_ID:-zkpay-518416}"
REGION="${GCP_REGION:-us-central1}"
AR_REPO="${LIVE_AR_REPO:-${REGION}-docker.pkg.dev/${PROJECT_ID}/zkpay-backend}"
API_HOST="${API_HOST:-api.zkpay.cc}"
export CLOUDSDK_CONFIG="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud-zkpay}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
APP_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd -P)"
CLOUD_AUTH="${APP_ROOT}/../.agents/skills/zkpay-cloud-auth/scripts/cloud-auth.sh"

ROLLBACK="false"
if [ "${1:-}" = "--rollback" ]; then
  ROLLBACK="true"
  shift
fi

TAG="${1:-}"
COMMIT_SHA=""

validate_tag() {
  local t="$1"
  if [ -z "$t" ] || [ "$t" = "latest" ] || printf '%s' "$t" | grep -qE '(@sha256:|:latest$)'; then
    echo "ERROR: Invalid immutable image tag '${t}'." >&2
    exit 2
  fi
}

build_and_wait_in_ci() {
  cd "$APP_ROOT"
  local branch
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "$branch" != "main" ]; then
    echo "ERROR: Switch to 'main' before deploying (current branch: ${branch})." >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "ERROR: Working tree is dirty; commit or stash changes before deploying." >&2
    exit 1
  fi

  git fetch --quiet origin main
  local local_sha origin_sha
  local_sha="$(git rev-parse HEAD)"
  origin_sha="$(git rev-parse origin/main)"
  if [ "$local_sha" != "$origin_sha" ]; then
    echo "ERROR: Local main (${local_sha:0:12}) does not match origin/main (${origin_sha:0:12}). Pull or push first." >&2
    exit 1
  fi
  COMMIT_SHA="$local_sha"

  echo "Verifying passing CI (ci.yml) on ${COMMIT_SHA:0:12}..."
  local ci_ok
  ci_ok="$(gh api "repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${COMMIT_SHA}&status=completed" \
    --jq '[.workflow_runs[] | select(.conclusion == "success")] | length')"
  if [ "${ci_ok:-0}" -lt 1 ]; then
    echo "ERROR: CI workflow (ci.yml) has no passing run on ${COMMIT_SHA:0:12}." >&2
    exit 1
  fi

  local before_id run_id=""
  before_id="$(gh run list --repo "$REPO" --workflow cd.yml --branch main --limit 1 --json databaseId --jq '.[0].databaseId // 0')"
  echo "Triggering artifact-only image build (cd.yml) on main (${COMMIT_SHA:0:12})..."
  gh workflow run cd.yml --repo "$REPO" --ref main

  for _ in $(seq 1 30); do
    sleep 2
    run_id="$(gh run list --repo "$REPO" --workflow cd.yml --branch main --limit 5 --json databaseId,headSha \
      --jq "[.[] | select(.databaseId > ${before_id} and .headSha == \"${COMMIT_SHA}\")][0].databaseId // empty")"
    if [ -n "$run_id" ]; then
      break
    fi
  done
  if [ -z "$run_id" ]; then
    echo "ERROR: Timed out waiting for cd.yml workflow run to appear for ${COMMIT_SHA:0:12}." >&2
    exit 1
  fi

  echo "Watching cd.yml run #${run_id}..."
  gh run watch "$run_id" --repo "$REPO" --exit-status

  local run_num
  run_num="$(gh run view "$run_id" --repo "$REPO" --json number --jq '.number')"
  TAG="v2.0.${run_num}-${COMMIT_SHA:0:12}"
  echo "Built and attested immutable image tag: ${TAG}"
}

record_git_and_github_deploy() {
  local deploy_tag="$1"
  local target_sha="$2"
  cd "$APP_ROOT"

  if [ -n "$target_sha" ]; then
    if ! git rev-parse -q --verify "refs/tags/${deploy_tag}" >/dev/null; then
      git tag -s "$deploy_tag" "$target_sha" -m "Deploy ${TAG} to https://${API_HOST}"
      git push origin "refs/tags/${deploy_tag}"
      echo "Signed and pushed git tag: ${deploy_tag}"
    fi

    local deploy_id
    deploy_id="$(
      printf '{"ref":"%s","environment":"production","auto_merge":false,"required_contexts":[],"description":"Deploy %s"}' \
        "$target_sha" "$TAG" \
      | gh api "repos/${REPO}/deployments" --method POST --input - --jq '.id'
    )"
    printf '{"state":"success","environment_url":"https://%s","description":"Live: %s"}' \
      "$API_HOST" "$TAG" \
    | gh api "repos/${REPO}/deployments/${deploy_id}/statuses" --method POST --input - >/dev/null
    echo "Recorded GitHub production deployment #${deploy_id} (${TAG})"
  fi
}

resolve_commit_from_tag() {
  local t="$1"
  if [[ "$t" =~ -([0-9a-f]{7,40})$ ]]; then
    git -C "$APP_ROOT" rev-parse --verify "${BASH_REMATCH[1]}^{commit}" 2>/dev/null || git -C "$APP_ROOT" rev-parse HEAD
  else
    git -C "$APP_ROOT" rev-parse HEAD
  fi
}

if [ "$ROLLBACK" = "true" ]; then
  if [ -z "$TAG" ]; then
    echo "Usage: $0 --rollback <previous-immutable-tag>" >&2
    exit 2
  fi
  validate_tag "$TAG"
  COMMIT_SHA="$(resolve_commit_from_tag "$TAG")"
elif [ -z "$TAG" ]; then
  build_and_wait_in_ci
else
  validate_tag "$TAG"
  COMMIT_SHA="$(resolve_commit_from_tag "$TAG")"
fi

IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"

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

echo "Running live smoke and version checks against https://${API_HOST}..."
READYZ_JSON="$(curl --fail --silent --show-error --max-time 15 "https://${API_HOST}/readyz")"
echo "$READYZ_JSON"
LIVE_VERSION="$(printf '%s' "$READYZ_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(String(d.version ?? ""));')"
if [ "$LIVE_VERSION" != "$TAG" ]; then
  echo "ERROR: Live /readyz version mismatch: expected '${TAG}', got '${LIVE_VERSION}'" >&2
  exit 1
fi
curl --fail --silent --show-error --max-time 15 -I "https://${API_HOST}/v2/registry" | grep -i '^x-zkpay-registry-sha256:'

if [ "$ROLLBACK" = "true" ]; then
  GIT_DEPLOY_TAG="deploy/rollback-${TAG}-$(date -u +%Y%m%dT%H%M%SZ)"
else
  GIT_DEPLOY_TAG="deploy/${TAG}"
fi
record_git_and_github_deploy "$GIT_DEPLOY_TAG" "$COMMIT_SHA"

echo "OK: Deployed and verified ${TAG} live on https://${API_HOST}"
