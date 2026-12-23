#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-}"
PROJECT_ID="${2:-}"
REGION="${3:-}"
INTEGRATION_NAME="${4:-}"

if [[ -z "$ACTION" || -z "$PROJECT_ID" || -z "$REGION" || -z "$INTEGRATION_NAME" ]]; then
  echo "Usage: $0 <apply|destroy> <project_id> <region> <integration_name>" >&2
  exit 1
fi

TOKEN="$(gcloud auth print-access-token)"
BASE_URL="https://${REGION}-integrations.googleapis.com/v1/projects/${PROJECT_ID}/locations/${REGION}/integrations/${INTEGRATION_NAME}"

export TOKEN BASE_URL PROJECT_ID ACTION

python3 - <<'PY'
import json
import os
import sys
import time
import urllib.error
import urllib.request

token = os.environ["TOKEN"]
base_url = os.environ["BASE_URL"]
project_id = os.environ["PROJECT_ID"]
action = os.environ["ACTION"]


def request(method: str, url: str, body=None, allow_404: bool = False):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "x-goog-user-project": project_id,
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        if allow_404 and exc.code == 404:
            return None
        raise RuntimeError(f"{method} {url} -> HTTP {exc.code}: {err_body}") from exc


def list_versions():
    resp = request("GET", f"{base_url}/versions?pageSize=50", allow_404=True)
    if not resp:
        return []
    return resp.get("integrationVersions", [])


if action == "apply":
    spec = json.loads(os.environ["SPEC_JSON"])
    created = request("POST", f"{base_url}/versions", body=spec)
    version_name = created["name"]
    version_id = version_name.rsplit("/", 1)[-1]

    publish_err = None
    for attempt in range(1, 5):
        try:
            request("POST", f"{base_url}/versions/{version_id}:publish", body={})
            publish_err = None
            break
        except RuntimeError as exc:
            publish_err = exc
            if attempt < 4:
                time.sleep(attempt * 5)
    if publish_err is not None:
        raise publish_err

    for ver in list_versions():
        if ver["name"] == version_name:
            continue
        state = ver.get("state", "")
        old_id = ver["name"].rsplit("/", 1)[-1]
        if state == "ACTIVE":
            request("POST", f"{base_url}/versions/{old_id}:unpublish", body={}, allow_404=True)
        request("DELETE", f"{base_url}/versions/{old_id}", allow_404=True)

    print(f"Published Application Integration version: {version_name}")

elif action == "destroy":
    for ver in list_versions():
        ver_id = ver["name"].rsplit("/", 1)[-1]
        if ver.get("state") == "ACTIVE":
            request("POST", f"{base_url}/versions/{ver_id}:unpublish", body={}, allow_404=True)
    request("DELETE", base_url, allow_404=True)
    print(f"Deleted Application Integration: {base_url}")

else:
    print(f"Unknown action: {action}", file=sys.stderr)
    sys.exit(1)
PY
