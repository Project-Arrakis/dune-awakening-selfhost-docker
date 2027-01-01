#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

COMPOSE_FILE="docker-compose.kynes-map.yml"
KEY_FILE="runtime/secrets/kynes-map-api-key.txt"
FEED_COMPOSE_FILE="docker-compose.kynes-map-feed.yml"
FEED_TOKEN_FILE="runtime/secrets/kynes-map-feed-token.txt"
DATA_DIR="runtime/generated/kynes-map"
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
DUNE_KYNES_MAP=1 is set as well. A feed reader is optional: DUNE_KYNES_FEED_URL in
.env and its token in runtime/secrets/kynes-map-feed-token.txt.
See docs/console/kynes-map.md.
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

container_id() {
  docker inspect "$CONTAINER" --format '{{.Id}}' 2>/dev/null || true
}

# The container enable found, if any.
PREVIOUS_ID=""

# For a failure from the start on: a map that does not work is not left running. Only
# a container this run made is removed: one that was there before may still work. The
# network stays, so the next try gets an address of the same range.
give_up() {
  local id
  id="$(container_id)"
  if [ -n "$id" ] && [ "$id" != "$PREVIOUS_ID" ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    fail "$1 The new container was removed."
  fi
  [ -z "$id" ] || fail "$1 The container that was there before was left as it is."
  fail "$1"
}

# Asks the Console from inside the container: its health first, which needs no key, then
# the maps with the map's key. The key is read in the container and never printed.
check_console() {
  local rc=0 address
  docker exec "$CONTAINER" node -e '
    const ask = (path, headers) => fetch(process.env.KYNES_CONSOLE_URL.replace(/\/+$/, "") + path, { headers, redirect: "error", signal: AbortSignal.timeout(5000) })
      .then((r) => r.status, () => process.exit(2));
    (async () => {
      const health = await ask("/api/health", {});
      if (health !== 200) process.exit(health === 403 ? 3 : 4);
      const key = require("node:fs").readFileSync(process.env.KYNES_API_KEY_FILE, "utf8").trim();
      const maps = await ask("/api/map/partitions", { authorization: "Bearer " + key });
      process.exit({ 200: 0, 401: 5, 403: 6 }[maps] ?? 4);
    })().catch(() => process.exit(4));
  ' || rc=$?
  case "$rc" in
    0) ;;
    3)
      address="$(docker inspect "$CONTAINER" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' 2>/dev/null || true)"
      give_up "The Console refused the map's address, ${address:-unknown}: ADMIN_ALLOWED_IPS does not have it."
      ;;
    2) give_up "The map could not reach the Console. Check ADMIN_BIND_HOST and the host's firewall, or set DUNE_KYNES_CONSOLE_URL." ;;
    5) give_up "The Console refused the key in $KEY_FILE. It may be revoked or incomplete." ;;
    6) give_up "The key in $KEY_FILE may not read the maps. It needs maps:read and realtime:read." ;;
    *) give_up "The Console did not answer the map as expected. Check that the Console and its database are running." ;;
  esac
}

# Says so when the map cannot use the places file. Asked inside the container, because a link
# that works on the host can lead nowhere there. The map runs without the file, so this stops nothing.
check_places() {
  local rc=0 why
  [ -n "$DUNE_KYNES_PLACES" ] || return 0
  docker exec "$CONTAINER" node -e '
    const fs = require("node:fs"), file = process.env.KYNES_PLACES_FILE;
    let text;
    try {
      if (fs.statSync(file).size > 16_000_000) process.exit(3);
      text = fs.readFileSync(file, "utf8");
    } catch { process.exit(2); }
    try { const places = JSON.parse(text); process.exit(places && typeof places === "object" && !Array.isArray(places) ? 0 : 5); } catch { process.exit(4); }
  ' || rc=$?
  case "$rc" in
    0) return 0 ;;
    2) why="it cannot be read. It must be a file in that folder, not a link to another place, and user ${DUNE_KYNES_USER%%:*} must be allowed to read it" ;;
    3) why="it is larger than 16 MB" ;;
    4) why="it is not valid JSON" ;;
    5) why="it is not a list of places for each map" ;;
    *) why="it could not be checked" ;;
  esac
  echo "Warning: the map cannot use $DATA_DIR/places.json: $why. The map runs without the hazard areas and places of this file." >&2
}

# The optional feed reader: its address from .env, its token only from a file. Sets
# DUNE_KYNES_FEED_URL, empty without one. A value that is refused is not repeated, because
# an address can carry a password.
read_feed_settings() {
  local owner="$1" host
  DUNE_KYNES_FEED_URL="$(env_value DUNE_KYNES_FEED_URL)"
  [ -n "$DUNE_KYNES_FEED_URL" ] || return 0
  [[ "$DUNE_KYNES_FEED_URL" =~ ^(https?)://([A-Za-z0-9.-]+)(:[0-9]{1,5})?/?$ ]] \
    || fail "DUNE_KYNES_FEED_URL must be an address such as http://172.17.0.1:18088, without a user name, a path or anything after it."
  host="${BASH_REMATCH[2]}"
  case "$host" in
    127.*|localhost|*.localhost) fail "DUNE_KYNES_FEED_URL is a loopback address, where a container finds only itself. Let the feed reader listen on Docker's own address on this host (see \"The feed reader\" in docs/console/kynes-map.md)." ;;
  esac
  if [ "${BASH_REMATCH[1]}" = http ] && ! [[ "$host" =~ ^(10\.[0-9]+|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]+\.[0-9]+$ ]]; then
    fail "DUNE_KYNES_FEED_URL must be a private IPv4 address with http, because the token travels in it. Anything else needs https."
  fi
  DUNE_KYNES_FEED_URL="${DUNE_KYNES_FEED_URL%/}"
  [ -f "$FEED_TOKEN_FILE" ] && [ -s "$FEED_TOKEN_FILE" ] || fail "$FEED_TOKEN_FILE is missing or empty. Save the feed reader's token there, or clear DUNE_KYNES_FEED_URL."
  [ "$(stat -c '%u' "$FEED_TOKEN_FILE")" = "$owner" ] || fail "$FEED_TOKEN_FILE must have the same owner as $KEY_FILE (user $owner): the map runs as that user."
  # One line, as the map takes it. Only looked at when this user may read it.
  if [ -r "$FEED_TOKEN_FILE" ]; then
    { [ "$(grep -c '' "$FEED_TOKEN_FILE")" -eq 1 ] && tr -d '\r' < "$FEED_TOKEN_FILE" | LC_ALL=C grep -Eqx '[A-Za-z0-9._~+/=-]{16,256}'; } \
      || fail "$FEED_TOKEN_FILE must hold the token alone: one line of 16 to 256 letters, digits and . _ ~ + / = -"
  fi
}

# Asks the feed reader from inside the container, with the token, and hangs up once it has
# answered. The token is read in the container and never printed. The map runs without the
# reader and keeps trying to reach it, so this stops nothing.
check_feed() {
  local rc=0 why
  [ -n "$DUNE_KYNES_FEED_URL" ] || return 0
  docker exec "$CONTAINER" node -e '
    const end = new AbortController();
    setTimeout(() => process.exit(2), 5000).unref();
    (async () => {
      const token = require("node:fs").readFileSync(process.env.KYNES_FEED_TOKEN_FILE, "utf8").trim();
      let answer;
      try {
        answer = await fetch(process.env.KYNES_FEED_URL.replace(/\/+$/, "") + "/feed/v1/stream?split=partition", { headers: { authorization: "Bearer " + token }, redirect: "manual", signal: end.signal });
      } catch (error) { process.exit(/CERT|SIGNATURE|SELF_SIGNED|ISSUER/.test(String(error?.cause?.code)) ? 7 : 2); }
      const stream = String(answer.headers.get("content-type")).startsWith("text/event-stream");
      end.abort();
      process.exit(answer.status === 200 ? (stream ? 0 : 6) : ({ 401: 3, 503: 4, 429: 5 }[answer.status] ?? 6));
    })().catch(() => process.exit(6));
  ' || rc=$?
  case "$rc" in
    0) echo "The feed reader answers."; return 0 ;;
    2) why="the feed reader could not be reached. Check that it runs, that it listens on the address in DUNE_KYNES_FEED_URL, and that the host's firewall lets the map's network reach it" ;;
    3) why="the feed reader refused the token in $FEED_TOKEN_FILE" ;;
    4) why="the feed reader answers, but it has no fresh data yet. The layers come by themselves once it has" ;;
    5) why="the feed reader already serves as many readers as it takes" ;;
    7) why="the certificate of the feed reader is not trusted. A certificate of your own is not supported here yet" ;;
    *) why="what answers at DUNE_KYNES_FEED_URL is not a feed reader" ;;
  esac
  echo "Warning: the map does not show what the feed reader knows: $why." >&2
}

enable_map() {
  local owner secrets_owner files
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
  read_feed_settings "$owner"
  resolve_console_address
  DUNE_KYNES_USER="$owner:$owner"
  # Made here: Docker would make a missing folder as root. The map is told of a places
  # file only when there is one, because it logs a missing one on every read.
  mkdir -p "$DATA_DIR"
  DUNE_KYNES_PLACES=""
  # A link that leads nowhere counts as one, so that check_places can say what is wrong with it.
  { [ ! -e "$DATA_DIR/places.json" ] && [ ! -L "$DATA_DIR/places.json" ]; } || DUNE_KYNES_PLACES="/data/places.json"
  export DUNE_KYNES_IMAGE DUNE_KYNES_IMAGE_SHA256 DUNE_KYNES_USER DUNE_KYNES_CONSOLE_ADDRESS DUNE_KYNES_PLACES
  files=(-f "$COMPOSE_FILE")
  if [ -n "$DUNE_KYNES_FEED_URL" ]; then
    export DUNE_KYNES_FEED_URL
    files+=(-f "$FEED_COMPOSE_FILE")
  fi
  PREVIOUS_ID="$(container_id)"
  # -p, because a COMPOSE_PROJECT_NAME in .env would win over the name in the file.
  docker compose -p "$PROJECT" "${files[@]}" up -d --force-recreate || give_up "The map could not be started."
  if ! wait_for_map; then
    docker logs --tail 20 "$CONTAINER" >&2 || true
    give_up "The map did not become healthy in time."
  fi
  check_console
  check_places
  check_feed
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
    docker network rm "$PROJECT" >/dev/null 2>&1 || true
    status_map
    ;;
  status) status_map ;;
  help|--help|-h) usage ;;
  *) usage >&2; exit 2 ;;
esac
