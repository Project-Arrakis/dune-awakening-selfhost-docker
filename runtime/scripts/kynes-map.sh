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

# Not while Docker starts it again and again: between two tries such a container "runs" too.
runs() {
  [ "$(docker inspect "$CONTAINER" --format '{{.State.Running}} {{.State.Restarting}}' 2>/dev/null || true)" = "true false" ]
}

# Docker makes a folder in the place of a file that is missing when it mounts it.
refuse_folder() {
  [ ! -d "$1" ] || fail "$1 is a folder, not a file: Docker may have made it. Remove it (sudo rmdir, when it belongs to root), then save the file."
}

# The container enable found, if any, and whether it ran.
PREVIOUS_ID=""
PREVIOUS_RAN=""

# For a failure from the start on: a map that does not work is not left running. Only
# a container this run made is removed: one that was there before may still work. The
# network stays, so the next try gets an address of the same range.
give_up() {
  local id next="No map runs now."
  [ -z "$PREVIOUS_ID" ] || next="$next Put back what was changed in .env, or in the key file, and run enable again; until then the Console's own map still works."
  id="$(container_id)"
  if [ -n "$id" ] && [ "$id" != "$PREVIOUS_ID" ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    fail "$1 The new container was removed. $next"
  fi
  [ -z "$id" ] || fail "$1 The container that was there before was left as it is."
  fail "$1 $next"
}

# For a Console that does not answer: it may only be restarting. A map that ran before is
# not given up for that; it goes on asking by itself. A container that has stopped asks nobody.
console_away() {
  if ! runs; then
    docker logs --tail 20 "$CONTAINER" >&2 || true
    give_up "The map stopped after its start; what it said is above."
  fi
  [ -n "$PREVIOUS_RAN" ] || give_up "$1"
  fail "$1 The map is left running and goes on asking. If it still shows nothing in a few minutes, put back what was changed in .env and run enable again."
}

# After the start, because the Console judges the container's own address and key.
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
    2) console_away "The map could not reach the Console. Check ADMIN_BIND_HOST and the host's firewall, or set DUNE_KYNES_CONSOLE_URL." ;;
    5) give_up "The Console refused the key in $KEY_FILE. It may be revoked or incomplete." ;;
    6) give_up "The key in $KEY_FILE may not read the maps. It needs maps:read and realtime:read." ;;
    *) console_away "The Console did not answer the map as expected. Check that the Console and its database are running." ;;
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

# The feed reader's address from .env, without a closing slash. Empty without one.
feed_url() {
  local url
  url="$(env_value DUNE_KYNES_FEED_URL)"
  printf '%s' "${url%/}"
}

# The optional feed reader: its address from .env, its token only from a file. Sets
# DUNE_KYNES_FEED_URL, empty without one. As strict as the map, which does not start with
# an address or a token it cannot use. A value that is refused is not repeated, because an
# address can carry a password.
read_feed_settings() {
  local owner="$1" scheme host port label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?' octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])' addresses
  DUNE_KYNES_FEED_URL="$(feed_url)"
  [ -n "$DUNE_KYNES_FEED_URL" ] || return 0
  [[ "$DUNE_KYNES_FEED_URL" =~ ^(https?)://([A-Za-z0-9.-]{1,253})(:([0-9]+))?$ ]] \
    || fail "DUNE_KYNES_FEED_URL must be an address such as http://172.17.0.1:18088, without a user name, a path or anything after it."
  scheme="${BASH_REMATCH[1]}"
  host="${BASH_REMATCH[2],,}"
  port="${BASH_REMATCH[4]}"
  case "$host" in
    0.0.0.0) fail "DUNE_KYNES_FEED_URL needs the address of the feed reader. 0.0.0.0 is where a program listens, not where it is found." ;;
    127.*|localhost|*.localhost) fail "DUNE_KYNES_FEED_URL is a loopback address, where a container finds only itself. Let the feed reader listen on Docker's own address on this host (see \"The feed reader\" in docs/console/kynes-map.md)." ;;
  esac
  # A last part that starts with a digit is never a name: such an address must be a whole IPv4 one.
  if [[ "${host##*.}" =~ ^[0-9] ]]; then
    [[ "$host" =~ ^$octet\.$octet\.$octet\.$octet$ ]] || fail "The address in DUNE_KYNES_FEED_URL is not an IPv4 address: it needs four numbers from 0 to 255, without leading zeros."
  else
    [[ "$host" =~ ^$label(\.$label)*$ ]] || fail "DUNE_KYNES_FEED_URL must be an address such as http://172.17.0.1:18088 or https://feed.example."
  fi
  if [ -n "$port" ]; then
    { [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ]; } || fail "The port in DUNE_KYNES_FEED_URL must be a number from 1 to 65535."
  fi
  if [ "$scheme" = http ]; then
    [[ "$host" =~ ^(10\.[0-9]+|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]+\.[0-9]+$ ]] \
      || fail "DUNE_KYNES_FEED_URL must be a private IPv4 address with http, because http sends the token unencrypted. Anything else needs https."
    # Nothing is said on a host that does not tell its addresses.
    addresses="$(hostname -I 2>/dev/null || true)"
    case " $addresses " in
      *[0-9]*) [[ " $addresses " == *" $host "* ]] || echo "Warning: DUNE_KYNES_FEED_URL is not an address of this host, and http sends the token unencrypted: anyone on the way can read it. Use https for a feed reader on another computer." >&2 ;;
    esac
  fi
  refuse_folder "$FEED_TOKEN_FILE"
  [ ! -L "$FEED_TOKEN_FILE" ] || fail "$FEED_TOKEN_FILE must be a file, not a link to one."
  { [ -f "$FEED_TOKEN_FILE" ] && [ -s "$FEED_TOKEN_FILE" ]; } || fail "$FEED_TOKEN_FILE is missing or empty. Save the feed reader's token there, or clear DUNE_KYNES_FEED_URL."
  [ "$(stat -c '%u' "$FEED_TOKEN_FILE")" = "$owner" ] || fail "$FEED_TOKEN_FILE must have the same owner as $KEY_FILE (user $owner): the map runs as that user."
  if [ ! -r "$FEED_TOKEN_FILE" ]; then
    echo "Warning: you may not read $FEED_TOKEN_FILE, so its content was not checked. Run this as its owner (user $owner) or as root to check it." >&2
    return 0
  fi
  # One line, as the map takes it.
  { [ "$(grep -c '' "$FEED_TOKEN_FILE")" -eq 1 ] && tr -d '\r' < "$FEED_TOKEN_FILE" | LC_ALL=C grep -Eqx '[A-Za-z0-9._~+/=-]{16,256}'; } \
    || fail "$FEED_TOKEN_FILE must hold the token alone: one line of 16 to 256 letters, digits and . _ ~ + / = -"
}

# Says whether the map gets what the feed reader sends. The map's own word comes first,
# because it holds one of the reader's few places. Only when it is not connected the reader
# is asked from inside the container, with the token, for the reason; the script there
# prints one word, never the token. The map keeps trying, so this stops nothing.
check_feed() {
  local answer why
  [ -n "$DUNE_KYNES_FEED_URL" ] || return 0
  answer="$(docker exec "$CONTAINER" node -e '
    const say = (word) => { process.stdout.write(word); process.exit(0); };
    const status = "http://127.0.0.1:" + (process.env.KYNES_PORT || 3102) + (process.env.KYNES_BASE_PATH || "") + "/api/map/status";
    (async () => {
      let own;
      for (let tries = 0; tries < 10; tries += 1) {
        own = await fetch(status, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).then((body) => body.feed).catch(() => undefined);
        if (own?.connected) say("connected");
        if (own?.reason !== "starting") break;
        await new Promise((done) => setTimeout(done, 500));
      }
      let token;
      try { token = require("node:fs").readFileSync(process.env.KYNES_FEED_TOKEN_FILE, "utf8").trim(); } catch { say("token"); }
      setTimeout(() => say("silent"), 5000);
      let answer;
      try {
        answer = await fetch(process.env.KYNES_FEED_URL.replace(/\/+$/, "") + "/feed/v1/stream?split=partition", { headers: { authorization: "Bearer " + token }, redirect: "manual" });
      } catch (error) { say("failed:" + String(error?.cause?.code || "no reason given").replace(/[^A-Za-z0-9_ ]/g, "")); }
      if (answer.status !== 200) say((answer.status === 429 && !own ? "maybe" : "") + answer.status);
      say(!String(answer.headers.get("content-type")).startsWith("text/event-stream") ? "page" : own ? "later" : "stream");
    })();
  ' 2>/dev/null || true)"
  case "$answer" in
    connected) echo "The map is connected to the feed reader."; return 0 ;;
    later) echo "The feed reader answers. The map connects to it within a minute."; return 0 ;;
    stream) echo "The feed reader answers."; return 0 ;;
    401|403) why="the feed reader refused the token in $FEED_TOKEN_FILE (HTTP $answer). Save the reader's present token there and run enable again" ;;
    503) why="the feed reader answers, but it has no fresh data yet (HTTP 503). The layers come by themselves once it has" ;;
    429) why="the feed reader already serves as many readers as it takes (HTTP 429). Stop one that is not needed, or let it take more" ;;
    maybe429) why="the feed reader serves as many readers as it takes (HTTP 429), and this map may be one of them. Look at the map" ;;
    page) why="what answers at DUNE_KYNES_FEED_URL is not a feed reader (HTTP 200, but no stream)" ;;
    5??) why="the feed reader answers with an error (HTTP $answer). Look at its log" ;;
    [1-4]??) why="what answers at DUNE_KYNES_FEED_URL is not a feed reader (HTTP $answer)" ;;
    token) why="the map may not read its token file. Check the owner and mode of $FEED_TOKEN_FILE" ;;
    silent|failed:*TIMEOUT*) why="the feed reader did not answer within 5 seconds. Check the address and port in DUNE_KYNES_FEED_URL, and that the host's firewall lets the map's network reach it" ;;
    failed:ENOTFOUND|failed:EAI_AGAIN) why="the name in DUNE_KYNES_FEED_URL is not known here. Check its spelling and this host's DNS" ;;
    failed:CERT_HAS_EXPIRED) why="the certificate of the feed reader has expired. Renew it there; the map then connects by itself" ;;
    failed:CERT_NOT_YET_VALID) why="the certificate of the feed reader is not valid yet. Check the clocks of both computers" ;;
    failed:ERR_TLS_CERT_ALTNAME_INVALID) why="the certificate of the feed reader is for another name. Use the name that is in it in DUNE_KYNES_FEED_URL" ;;
    failed:*CERT*|failed:*SIGNATURE*|failed:*ISSUER*) why="the certificate of the feed reader is not trusted. It must be one that is publicly trusted; one of your own is not supported here yet" ;;
    failed:ERR_SSL*|failed:EPROTO) why="there is no https at DUNE_KYNES_FEED_URL" ;;
    failed:*) why="the feed reader could not be reached (${answer#failed:}). Check that it runs, that it listens on the address in DUNE_KYNES_FEED_URL, and that the host's firewall lets the map's network reach it" ;;
    *) echo "Warning: whether the feed reader answers could not be checked. Look at the map: it says so itself when it has no feed." >&2; return 0 ;;
  esac
  echo "Warning: the map does not show what the feed reader knows: $why." >&2
}

# Starts the map from the given Compose files and waits until it is healthy. Sets
# START_PROBLEM when it does not get there.
START_PROBLEM=""
start_map() {
  # -p, because a COMPOSE_PROJECT_NAME in .env would win over the name in the file.
  if ! docker compose -p "$PROJECT" "$@" up -d --force-recreate; then
    START_PROBLEM="The map could not be started."
    return 1
  fi
  wait_for_map && return 0
  docker logs --tail 20 "$CONTAINER" >&2 || true
  START_PROBLEM="The map did not become healthy in time."
  return 1
}

enable_map() {
  local owner secrets_owner image before id
  DUNE_KYNES_IMAGE="$(env_value DUNE_KYNES_IMAGE)"
  DUNE_KYNES_IMAGE_SHA256="$(env_value DUNE_KYNES_IMAGE_SHA256)"
  [[ "$DUNE_KYNES_IMAGE" =~ ^[a-z0-9][a-z0-9._:/-]*$ ]] || fail "DUNE_KYNES_IMAGE in .env must be the image's name, without a digest."
  [[ "$DUNE_KYNES_IMAGE_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "DUNE_KYNES_IMAGE_SHA256 in .env must be the 64 hex digits of the image's sha256 digest. A tag is not accepted."
  refuse_folder "$KEY_FILE"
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
  # Before anything is replaced. An image that is here is used as it is: it may have been
  # loaded from a file, and its digest says that it is the right one.
  image="$DUNE_KYNES_IMAGE@sha256:$DUNE_KYNES_IMAGE_SHA256"
  docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" \
    || fail "The image could not be pulled. Check DUNE_KYNES_IMAGE and DUNE_KYNES_IMAGE_SHA256 in .env and the sign-in to its registry. Nothing was changed."
  PREVIOUS_ID="$(container_id)"
  if [ -n "$PREVIOUS_ID" ]; then
    before="$(docker inspect "$CONTAINER" --format '{{.Config.Image}}' 2>/dev/null || true)"
    if runs; then
      PREVIOUS_RAN=1
      echo "The map that runs now: $before"
    else
      echo "The container from before, which does not run: $before"
    fi
  fi
  if [ -n "$DUNE_KYNES_FEED_URL" ]; then
    export DUNE_KYNES_FEED_URL
    if ! start_map -f "$COMPOSE_FILE" -f "$FEED_COMPOSE_FILE"; then
      id="$(container_id)"
      # The old container was not replaced: it is left as it is.
      if [ -n "$id" ] && [ "$id" = "$PREVIOUS_ID" ]; then give_up "$START_PROBLEM"; fi
      # The reader is optional: whatever is wrong with it must not cost the map.
      echo "The map did not start. Trying once without the feed reader." >&2
      DUNE_KYNES_FEED_URL=""
      start_map -f "$COMPOSE_FILE" || give_up "$START_PROBLEM"
      echo "Warning: the map did not start with the feed reader, and runs without it. What it said is above. Check DUNE_KYNES_FEED_URL and $FEED_TOKEN_FILE, then run enable again." >&2
    fi
  else
    start_map -f "$COMPOSE_FILE" || give_up "$START_PROBLEM"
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
  status_feed
}

# Whether a feed reader is set and whether the running map has it. Never the address.
status_feed() {
  local set used
  set="$(feed_url)"
  used="$(docker inspect "$CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^KYNES_FEED_URL=//p' || true)"
  if [ -z "$set" ] && [ -z "$used" ]; then
    echo "Feed reader: not set"
  elif [ -z "$set" ]; then
    echo "Feed reader: cleared in .env, but the running map still uses it. Run enable again."
  elif [ -z "$used" ]; then
    echo "Feed reader: set in .env, but the running map does not use it. Run enable again."
  elif [ "$set" != "$used" ]; then
    echo "Feed reader: set, but the running map uses another address. Run enable again."
  else
    echo "Feed reader: set, and the running map uses it"
  fi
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
