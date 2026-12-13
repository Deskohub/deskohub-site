#!/bin/sh
set -eu

# The accounting renderer resolves its fonts relative to the Workspace root.
cd "$(dirname "$0")/../deskohub-workspace"
exec env -i PATH="$PATH" \
  VERCEL_ENV=development \
  NODE_ENV=development \
  WORKSPACE_SERVICE_ROLE=api \
  WORKSPACE_DEPLOYMENT_STAGE=development \
  WORKSPACE_PUBLIC_ORIGIN=http://localhost:3000 \
  PORT=8080 \
  node --env-file=../deskohub-workspace-api/.env.development.local \
  ../deskohub-workspace-api/dist/workspace-api.mjs
