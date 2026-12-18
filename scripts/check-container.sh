#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/check-container.sh IMAGE}
container="abwa-smoke-$$-$RANDOM"
cleanup() {
  docker rm -fv "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Do not inherit Compose, .env, or any existing WhatsApp auth volume.
docker run -d --name "$container" \
  --mount type=volume,dst=/app/sessions \
  --mount type=volume,dst=/app/media \
  --mount type=volume,dst=/app/logs \
  --mount type=volume,dst=/app/data \
  -p 127.0.0.1::3000 \
  -e NODE_ENV=production -e REDIS_ENABLED=false -e AUTH_STATE_BACKEND=file \
  "$image" >/dev/null
endpoint="http://$(docker port "$container" 3000/tcp)"
for _ in {1..40}; do
  if curl -fsS "$endpoint/status" >/dev/null; then break; fi
  sleep .25
done
curl -fsS "$endpoint/status" >/dev/null || { docker logs "$container"; exit 1; }
curl -fsS "$endpoint/dashboard/" | grep -F '/dashboard/vendor/purify.min.js' >/dev/null
curl -fsS "$endpoint/dashboard/vendor/chart.umd.js" -o /dev/null

docker exec "$container" sh -ec '
  test "$(id -u)" -ne 0
  test ! -e /app/.env
  test -s /app/data/auth-state-backend.json
  for dir in sessions media logs data; do
    touch "/app/$dir/.smoke-write"
    rm "/app/$dir/.smoke-write"
  done
'
printf '%s: non-root runtime, health, dashboard and writable fresh volumes OK\n' "$image"
