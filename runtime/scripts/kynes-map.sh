#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

COMPOSE_FILE="docker-compose.kynes-map.yml"
KEY_FILE="runtime/secrets/kynes-map-api-key.txt"
CONTAINER="dune-kynes-map"

usage() {
  cat <<'EOF2'
Usage:
  kynes-map.sh enable   start the Kynes map from the pinned image in .env
  kynes-map.sh disable  stop it and remove its container
  kynes-map.sh status

Needs DUNE_KYNES_IMAGE and DUNE_KYNES_IMAGE_SHA256 in .env and a Console API key in
runtime/secrets/kynes-map-api-key.txt. The Live Map shows the map when
DUNE_KYNES_MAP=1 is set as well. See docs/console/kynes-map.md.
EOF2
}

fail() {
  echo "$1" >&2
  exit 1
}

# One value of .env, read as text and never run. The last line wins, as in Compose.
env_value() {
  [ -r .env ] || return 0
  sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r"' | tr -d "'" | sed 's/[[:space:]]*$//'
}

enable_map() {
  local owner
  DUNE_KYNES_IMAGE="$(env_value DUNE_KYNES_IMAGE)"
  DUNE_KYNES_IMAGE_SHA256="$(env_value DUNE_KYNES_IMAGE_SHA256)"
  [[ "$DUNE_KYNES_IMAGE" =~ ^[a-z0-9][a-z0-9._:/-]*$ ]] || fail "DUNE_KYNES_IMAGE in .env must be the image's name, without a digest."
  [[ "$DUNE_KYNES_IMAGE_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "DUNE_KYNES_IMAGE_SHA256 in .env must be the 64 hex digits of the image's sha256 digest. A tag is not accepted."
  [ -s "$KEY_FILE" ] || fail "$KEY_FILE is missing or empty. Create a Console API key with maps:read and realtime:read and save it there."
  owner="$(stat -c '%u' "$KEY_FILE")"
  [[ "$owner" =~ ^[1-9][0-9]*$ ]] || fail "$KEY_FILE must belong to a user other than root: the map runs as its owner."
  DUNE_KYNES_USER="$owner:$owner"
  export DUNE_KYNES_IMAGE DUNE_KYNES_IMAGE_SHA256 DUNE_KYNES_USER
  docker compose -f "$COMPOSE_FILE" up -d --force-recreate
  wait_for_map || fail "The map did not become healthy in time. Inspect it with: docker logs $CONTAINER"
  status_map
}

# Seconds to wait for the image's own health check (default 60).
wait_for_map() {
  local attempt=0 limit="${DUNE_KYNES_MAP_WAIT_SECONDS:-60}"
  case "$limit" in ''|*[!0-9]*) limit=60 ;; esac
  while [ "$attempt" -lt "$limit" ]; do
    [ "$(docker inspect "$CONTAINER" --format '{{.State.Health.Status}}' 2>/dev/null || true)" = "healthy" ] && return 0
    sleep 1
    attempt=$((attempt + 1))
  done
  return 1
}

status_map() {
  if ! docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    echo "State: not installed"
    return
  fi
  docker inspect "$CONTAINER" --format 'State: {{.State.Status}}, image {{.Config.Image}}'
}

case "${1:-status}" in
  enable) enable_map ;;
  disable)
    # Not compose down: that would ask for the image settings again.
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    docker network rm dune-kynes-map_default >/dev/null 2>&1 || true
    status_map
    ;;
  status) status_map ;;
  help|--help|-h) usage ;;
  *) usage >&2; exit 2 ;;
esac
