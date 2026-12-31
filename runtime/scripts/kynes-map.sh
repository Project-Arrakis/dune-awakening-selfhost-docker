#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

COMPOSE_FILE="docker-compose.kynes-map.yml"
KEY_FILE="runtime/secrets/kynes-map-api-key.txt"
CONTAINER="dune-kynes-map"
PROJECT="dune-kynes-map"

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

# Sets DUNE_KYNES_CONSOLE_ADDRESS: where the container finds the Console. An address
# of the operator's own (DUNE_KYNES_CONSOLE_URL) is used as it is.
resolve_console_address() {
  local host url
  DUNE_KYNES_CONSOLE_ADDRESS="host-gateway"
  [ -z "$(env_value DUNE_KYNES_CONSOLE_URL)" ] || return 0
  host="$(env_value ADMIN_BIND_HOST)"
  case "$host" in
    ''|0.0.0.0|::) return 0 ;;
    auto)
      # The same choice as the Console's: the first private address of this host.
      url="$(python3 runtime/scripts/tls-front-config.py)" || fail "The address of ADMIN_BIND_HOST=auto could not be worked out."
      host="${url#http://}"
      host="${host%:*}"
      ;;
  esac
  case "$host" in
    127.*|localhost|::1) fail "The Console listens on loopback only (ADMIN_BIND_HOST), where a container cannot reach it. Let it listen on a private address, or set DUNE_KYNES_CONSOLE_URL to one that reaches it." ;;
  esac
  [[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "ADMIN_BIND_HOST is not an IPv4 address. Set DUNE_KYNES_CONSOLE_URL to the Console's address."
  DUNE_KYNES_CONSOLE_ADDRESS="$host"
}

remove_map() {
  # Not compose down: that would ask for the image settings again.
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$PROJECT" >/dev/null 2>&1 || true
}

# For a failure after the start: a map that does not work is not left running.
give_up() {
  remove_map
  fail "$1 The container was removed."
}

# Asks the Console for its health from inside the container.
check_console() {
  local rc=0
  docker exec "$CONTAINER" node -e '
    fetch(process.env.KYNES_CONSOLE_URL.replace(/\/+$/, "") + "/api/health", { signal: AbortSignal.timeout(5000) })
      .then((r) => process.exit(r.ok ? 0 : r.status === 403 ? 3 : 4), () => process.exit(2));
  ' || rc=$?
  case "$rc" in
    0) ;;
    3) give_up "The Console refused the map's address: ADMIN_ALLOWED_IPS does not have it." ;;
    2) give_up "The map could not reach the Console. Check ADMIN_BIND_HOST and the host's firewall, or set DUNE_KYNES_CONSOLE_URL." ;;
    *) give_up "The Console did not answer the map as expected." ;;
  esac
}

enable_map() {
  local owner secrets_owner
  DUNE_KYNES_IMAGE="$(env_value DUNE_KYNES_IMAGE)"
  DUNE_KYNES_IMAGE_SHA256="$(env_value DUNE_KYNES_IMAGE_SHA256)"
  [[ "$DUNE_KYNES_IMAGE" =~ ^[a-z0-9][a-z0-9._:/-]*$ ]] || fail "DUNE_KYNES_IMAGE in .env must be the image's name, without a digest."
  [[ "$DUNE_KYNES_IMAGE_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "DUNE_KYNES_IMAGE_SHA256 in .env must be the 64 hex digits of the image's sha256 digest. A tag is not accepted."
  [ -s "$KEY_FILE" ] || fail "$KEY_FILE is missing or empty. Create a Console API key with maps:read and realtime:read and save it there."
  owner="$(stat -c '%u' "$KEY_FILE")"
  [[ "$owner" =~ ^[1-9][0-9]*$ ]] || fail "$KEY_FILE must belong to a user other than root: the map runs as its owner."
  # A system backup copies runtime/secrets whole and stops at a file it cannot read.
  # It is made by the owner of that folder, or by root, who reads everything.
  secrets_owner="$(stat -c '%u' runtime/secrets)"
  if [ "$secrets_owner" != 0 ] && [ "$owner" != "$secrets_owner" ]; then
    fail "$KEY_FILE must belong to the owner of runtime/secrets (user $secrets_owner), or the system backup cannot read it."
  fi
  resolve_console_address
  DUNE_KYNES_USER="$owner:$owner"
  export DUNE_KYNES_IMAGE DUNE_KYNES_IMAGE_SHA256 DUNE_KYNES_USER DUNE_KYNES_CONSOLE_ADDRESS
  # -p, because a COMPOSE_PROJECT_NAME in .env would win over the name in the file.
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up -d --force-recreate || give_up "The map could not be started."
  if ! wait_for_map; then
    docker logs --tail 20 "$CONTAINER" >&2 || true
    give_up "The map did not become healthy in time."
  fi
  check_console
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
    remove_map
    status_map
    ;;
  status) status_map ;;
  help|--help|-h) usage ;;
  *) usage >&2; exit 2 ;;
esac
