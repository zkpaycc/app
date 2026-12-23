#!/usr/bin/env sh
set -eu

TAG="$(cat /workspace/.zkpay-image-tag)"
IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"
REGISTRY_URL="https://${REGION}-docker.pkg.dev"

cleanup() {
  rm -f /workspace/.ar-token /workspace/image.tar
  docker logout "$REGISTRY_URL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker login -u oauth2accesstoken --password-stdin "$REGISTRY_URL" < /workspace/.ar-token
rm -f /workspace/.ar-token /workspace/image.tar
docker push "$IMAGE_REF"
