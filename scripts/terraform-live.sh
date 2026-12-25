#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-plan}"
if [ "$ACTION" != "plan" ] && [ "$ACTION" != "apply" ]; then
  echo "Usage: $0 <plan|apply> [extra-terraform-args...]" >&2
  exit 2
fi
shift || true

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
TF_DIR="${SCRIPT_DIR}/../terraform/live"

# shellcheck source=scripts/gcp-login.sh
source "${SCRIPT_DIR}/gcp-login.sh"
export GOOGLE_APPLICATION_CREDENTIALS="${GOOGLE_APPLICATION_CREDENTIALS:-$CLOUDSDK_CONFIG/application_default_credentials.json}"

if [ ! -f "$GOOGLE_APPLICATION_CREDENTIALS" ]; then
  echo "ERROR: Missing GCP ADC at ${GOOGLE_APPLICATION_CREDENTIALS}. Run: CLOUDSDK_CONFIG=${CLOUDSDK_CONFIG} gcloud auth application-default login" >&2
  exit 1
fi

CF_CLI=(env -u CF_API_TOKEN CLOUDFLARE_AUTH_USE_KEYRING=false npx --yes cf@1.3.0)
CF_PROFILE="${CF_PROFILE:-zkpay}"
CF_SCOPES=(account:read zone.read zone-settings.write config-settings.write dns.write zone-waf.write zone-transform-rules.write sanitize.write ssl-and-certificates.write pages:write workers_scripts:write dynamic-redirect.write email-routing-address.write email-routing-rule.write email-sending.write)
MIN_LOGIN_SECONDS=1200

fail_cloudflare_login() {
  echo "ERROR: $1 Log in again: ${CF_CLI[*]} auth create ${CF_PROFILE} --scopes ${CF_SCOPES[*]}" >&2
  exit 1
}

# cf has no command that prints its token, but it names the file it keeps the login in.
# With its keyring on, cf encrypts that file.
cloudflare_login_token() {
  local login_file missing
  login_file="$("${CF_CLI[@]}" --profile "$CF_PROFILE" auth whoami | jq -r '.authSource // "" | ltrimstr("OAuth token from ")')" || login_file=""
  [ -f "$login_file" ] || fail_cloudflare_login "Cannot find the cf login '${CF_PROFILE}'."

  missing="$(jq -r '.scopes as $granted | $ARGS.positional - $granted | join(" ")' "$login_file" --args "${CF_SCOPES[@]}" 2>/dev/null)" \
    || fail_cloudflare_login "Cannot read the cf login '${CF_PROFILE}'."
  [ -z "$missing" ] || fail_cloudflare_login "The cf login '${CF_PROFILE}' lacks: ${missing}."

  jq -e --argjson min "$MIN_LOGIN_SECONDS" '(.expiration_time | sub("\\.[0-9]+"; "") | fromdateiso8601) - now >= $min' "$login_file" >/dev/null \
    || fail_cloudflare_login "The cf login '${CF_PROFILE}' expires too soon for an apply."

  jq -r '.oauth_token' "$login_file"
}

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  CLOUDFLARE_API_TOKEN="$(cloudflare_login_token)" || exit 1
fi
export CLOUDFLARE_API_TOKEN

running_image_tag() {
  local image
  image="$(gcloud run worker-pools describe zkpay-monitor --project="$PROJECT_ID" --region="$REGION" --format='value(spec.template.spec.containers[0].image)')" || return 1
  [[ "$image" =~ ^[^@]+/zkpay-app:([A-Za-z0-9_.-]+)$ ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

if [ -z "${TF_VAR_bootstrap_app_image_tag:-}" ]; then
  if ! TF_VAR_bootstrap_app_image_tag="$(running_image_tag)"; then
    echo "ERROR: Cannot read the running release from zkpay-monitor. Set TF_VAR_bootstrap_app_image_tag to a release in Artifact Registry." >&2
    exit 1
  fi
fi
echo "New or replaced workloads start on ${TF_VAR_bootstrap_app_image_tag}"

terraform -chdir="$TF_DIR" init -input=false -reconfigure -backend-config="bucket=${STATE_BUCKET}"
exec terraform -chdir="$TF_DIR" "$ACTION" -var-file=live.tfvars -var="project_id=${PROJECT_ID}" -var="region=${REGION}" -var="bootstrap_app_image_tag=${TF_VAR_bootstrap_app_image_tag}" "$@"
