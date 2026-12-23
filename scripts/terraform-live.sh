#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-plan}"
if [ "$ACTION" != "plan" ] && [ "$ACTION" != "apply" ]; then
  echo "Usage: $0 <plan|apply> [extra-terraform-args...]" >&2
  exit 2
fi
shift || true

STATE_BUCKET="${TF_STATE_BUCKET:-zkpay-tfstate-518416}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
TF_DIR="${SCRIPT_DIR}/../terraform/live"

export CLOUDSDK_CONFIG="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud-zkpay}"
export GOOGLE_APPLICATION_CREDENTIALS="${GOOGLE_APPLICATION_CREDENTIALS:-$CLOUDSDK_CONFIG/application_default_credentials.json}"

if [ ! -f "$GOOGLE_APPLICATION_CREDENTIALS" ]; then
  echo "ERROR: Missing GCP ADC at ${GOOGLE_APPLICATION_CREDENTIALS}. Run: CLOUDSDK_CONFIG=${CLOUDSDK_CONFIG} gcloud auth application-default login" >&2
  exit 1
fi

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "ERROR: CLOUDFLARE_API_TOKEN is required in the environment for Terraform Cloudflare provider." >&2
  exit 1
fi

terraform -chdir="$TF_DIR" init -input=false -backend-config="bucket=${STATE_BUCKET}"
exec terraform -chdir="$TF_DIR" "$ACTION" -var-file=live.tfvars "$@"
