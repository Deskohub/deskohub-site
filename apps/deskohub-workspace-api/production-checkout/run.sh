#!/usr/bin/env bash
# Runs the production image as its four services on a network without a way
# out, with stand-ins at the providers' addresses, and drives checkouts of one
# surface through them.
# Usage: run.sh <image> <migrations directory> <website|app> <output directory>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="$1"
migrations="$(cd "$2" && pwd)"
surface="$3"
output="$4"
postgres_image="ghcr.io/fboulnois/pg_uuidv7:1.7.0@sha256:88a8329b8414de7bc8c82b8f26c1749a7055e6b02e08f8656a079b4b7188fb3d"
roles=(api webhooks tasks-worker scheduler-worker)

run="production-checkout-$$-${RANDOM}"
work="$(mktemp -d)"
containers=()

cleanup() {
  for role in "${roles[@]}"; do
    docker logs "$run-$role" >"$output/$role.log" 2>&1 || true
  done
  if (( ${#containers[@]} > 0 )); then
    docker rm --force --volumes "${containers[@]}" >/dev/null 2>&1 || true
  fi
  docker network rm "$run" >/dev/null 2>&1 || true
  rm -rf -- "${work:?}"
}
trap cleanup EXIT

start() {
  local name="$1"
  shift
  containers+=("$run-$name")
  docker run --detach --name "$run-$name" --network "$run" \
    --network-alias "$name" "$@" >/dev/null
}

docker network create --internal "$run" >/dev/null

(cd "$here" && bun settings.ts "$work")
bun build "$here/scenarios.ts" --target node --format esm \
  --outfile "$work/harness.mjs" >/dev/null

# A certificate only these containers trust, for the stand-ins' addresses.
mapfile -t hosts <"$work/hosts"
names="$(printf 'DNS:%s,' "${hosts[@]}")"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj "/CN=production-checkout" -addext "subjectAltName=${names%,}" \
  -keyout "$work/providers.key" -out "$work/providers.crt" 2>/dev/null
# The image's own user reads these made-up files.
chmod 755 "$work"
chmod 644 "$work"/*

start postgres -e POSTGRES_PASSWORD=postgres \
  --mount "type=bind,src=$migrations,dst=/migrations,readonly" \
  --tmpfs /var/lib/postgresql "$postgres_image"
for _ in $(seq 60); do
  docker exec "$run-postgres" pg_isready --host 127.0.0.1 --username postgres \
    >/dev/null 2>&1 && break
  sleep 0.5
done
docker exec "$run-postgres" sh -euc '
  for file in $(ls /migrations/*/migration.sql | sort); do
    PGOPTIONS="-c client_min_messages=warning" psql --quiet \
      --username postgres --set ON_ERROR_STOP=1 \
      --single-transaction --file "$file" >/dev/null
  done
'

aliases=()
for host in "${hosts[@]}"; do aliases+=(--network-alias "$host"); done
containers+=("$run-harness")
docker create --name "$run-harness" --network "$run" "${aliases[@]}" \
  --env-file "$work/production.env" -e "SURFACE=$surface" \
  -e NODE_EXTRA_CA_CERTS=/harness/providers.crt \
  --mount "type=bind,src=$work,dst=/harness,readonly" \
  --entrypoint node "$image" /harness/harness.mjs >/dev/null

for role in "${roles[@]}"; do
  start "$role" --memory 1g --env-file "$work/production.env" \
    -e "WORKSPACE_SERVICE_ROLE=$role" \
    -e NODE_EXTRA_CA_CERTS=/harness/providers.crt \
    --mount "type=bind,src=$work/providers.crt,dst=/harness/providers.crt,readonly" \
    "$image"
done

docker start --attach "$run-harness" >"$output/findings.json"
