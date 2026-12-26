#!/usr/bin/env bash
# Builds the production image as a release does and tests checkouts through it.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
image="workspace-api-production-checkout:$$-${RANDOM}"
trap 'docker image rm "$image" >/dev/null 2>&1 || true' EXIT

docker buildx build --load --tag "$image" --target production \
  --file "$repo_root/apps/deskohub-workspace-api/Dockerfile" "$repo_root"
cd "$repo_root"
PRODUCTION_CHECKOUT_IMAGE="$image" \
  bun test apps/deskohub-workspace-api/production-checkout
