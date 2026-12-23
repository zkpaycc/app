# shellcheck shell=bash
# Sourced by the live scripts. Sets PROJECT_ID, REGION and STATE_BUCKET from the Google login.

export CLOUDSDK_CONFIG="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud-zkpay}"

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
if [ -z "$PROJECT_ID" ]; then
  echo "ERROR: The Google login has no project. Run: CLOUDSDK_CONFIG=${CLOUDSDK_CONFIG} gcloud config set project <project-id>" >&2
  unset PROJECT_ID
  return 1
fi

# The bootstrap stack creates one state bucket per project, in the region everything else runs in.
STATE_BUCKETS="$(gcloud storage buckets list --project="$PROJECT_ID" --filter='name~^zkpay-tfstate-' --format='value(name,location)')"
if [ -z "$STATE_BUCKETS" ] || [ "$(wc -l <<<"$STATE_BUCKETS")" -ne 1 ]; then
  echo "ERROR: Expected one zkpay-tfstate-* bucket in ${PROJECT_ID}. Check the project, or apply terraform/bootstrap first." >&2
  unset PROJECT_ID
  return 1
fi
STATE_BUCKET="$(cut -f1 <<<"$STATE_BUCKETS")"
REGION="$(cut -f2 <<<"$STATE_BUCKETS" | tr '[:upper:]' '[:lower:]')"
echo "Google Cloud: project ${PROJECT_ID}, region ${REGION}, state ${STATE_BUCKET}"
