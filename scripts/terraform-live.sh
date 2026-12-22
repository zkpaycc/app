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
CLOUD_AUTH="${SCRIPT_DIR}/../../.agents/skills/zkpay-cloud-auth/scripts/cloud-auth.sh"

run_tf() {
  terraform -chdir="$TF_DIR" init -input=false -backend-config="bucket=${STATE_BUCKET}"
  terraform -chdir="$TF_DIR" "$ACTION" -var-file=live.tfvars "$@"
}

if [ -x "$CLOUD_AUTH" ]; then
  "$CLOUD_AUTH" gcp cloudflare
  "$CLOUD_AUTH" exec --with-cf-token -- terraform -chdir="$TF_DIR" init -input=false -backend-config="bucket=${STATE_BUCKET}"
  exec "$CLOUD_AUTH" exec --with-cf-token -- terraform -chdir="$TF_DIR" "$ACTION" -var-file=live.tfvars "$@"
fi

export CLOUDSDK_CONFIG="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud-zkpay}"
export GOOGLE_APPLICATION_CREDENTIALS="${GOOGLE_APPLICATION_CREDENTIALS:-$CLOUDSDK_CONFIG/application_default_credentials.json}"
run_tf "$@"
