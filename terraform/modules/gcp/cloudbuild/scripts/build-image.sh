#!/usr/bin/env sh
set -eu

SHORT_SHA="$(printf '%s' "$COMMIT_SHA" | cut -c1-12)"
SHORT_BUILD="$(printf '%s' "$BUILD_ID" | tr -d '-' | cut -c1-6)"
TAG="v2.0.$(date -u +%Y%m%d)-${SHORT_SHA}-${SHORT_BUILD}"
IMAGE_REF="${AR_REPO}/zkpay-app:${TAG}"

printf '%s\n' "$TAG" > /workspace/.zkpay-image-tag
echo "Building immutable backend image: ${IMAGE_REF}"

docker build \
  --target runtime \
  --build-arg "APP_IMAGE_TAG=${TAG}" \
  -t "$IMAGE_REF" \
  -f Dockerfile \
  .

docker save -o /workspace/image.tar "$IMAGE_REF"
