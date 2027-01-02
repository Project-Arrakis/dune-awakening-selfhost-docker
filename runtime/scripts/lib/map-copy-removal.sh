#!/usr/bin/env bash
# What has to happen before a copy of a map (a second Deep Desert, a sietch) is
# removed. Sourced by deepdesert.sh and sietches.sh, so that both do the same:
#
#   1. look     nobody may be there, and what players have in the copies
#   2. ask      if there is something, or if it could not be read
#   3. back up  the database, once, and read the backup back
#   4. look     again: nobody and nothing may have been added in the meantime
#   5. remove   (the caller)
#
# Whatever stops this before step 5 says why in a line that starts with
# "Refused: " and then "Nothing was removed.". The Console reads both.
#
# A person is asked. Where nobody can be asked, the removal needs the option
# --abandon-player-things with what was shown; --yes and --force do not count.
# A server start is never stopped: there the copy is removed after the backup,
# with a line in the log, and stays when the backup fails.

REMOVAL_CONFIRMED=""
REMOVAL_UNATTENDED=0
REMOVAL_MEMORY=""
# The copies that may go now, as " 1 2 ".
REMOVAL_APPROVED=" "

# True when the argument is one of the two options here.
removal_option() {
  case "$1" in
    --unattended) REMOVAL_UNATTENDED=1 ;;
    --abandon-player-things=*)
      REMOVAL_CONFIRMED="${1#*=}"
      if [[ ! "$REMOVAL_CONFIRMED" =~ ^[0-9]{1,6}:([0-9]{1,12}|unread)(,[0-9]{1,6}:([0-9]{1,12}|unread))*$ ]]; then
        echo "--abandon-player-things needs the value that the refusal showed, for example 1:13." >&2
        exit 2
      fi
      ;;
    *) return 1 ;;
  esac
}

removal_helper() {
  if [ ! -x runtime/scripts/map-leftovers.sh ]; then
    echo "Refused: runtime/scripts/map-leftovers.sh is missing, so it is not known what players have in this copy." >&2
    echo "Nothing was removed." >&2
    return 1
  fi
  runtime/scripts/map-leftovers.sh "$@"
}

players_are() {
  if [ "$1" = "1" ]; then echo "1 player is"; else echo "$1 players are"; fi
}

# removal_player_rows <map> [<copy>...]
# How many players are in these copies, or in all of them, and then
# <partition>|<players> for each one with a server. Fails when that cannot be
# read. A sietch is counted as despawn-server.sh does it, which also protects
# players who left in the last minutes and may come back. The Deep Desert is
# stopped with --force after its own check of the connected players.
removal_player_rows() {
  local map="$1" others="select 0 as effective_players" copies="" copy answer
  shift
  [[ "$map" =~ ^[A-Za-z0-9_]{1,80}$ ]] || return 1
  for copy in "$@"; do
    [[ "$copy" =~ ^[0-9]{1,6}$ ]] || return 1
    copies="${copies:+$copies,}$copy"
  done
  [ -z "$copies" ] || copies="and wp.dimension_index in ($copies)"
  if [ "${map,,}" != "deepdesert_1" ]; then
    # shellcheck source=runtime/scripts/lib/game-presence.sh disable=SC1091
    source runtime/scripts/lib/game-presence.sh || return 1
    others="$(dune_game_player_count_sql "${DUNE_AUTOSCALER_IDLE_SECONDS:-300}")" || return 1
  fi
  answer="$(DUNE_PSQL_TIMEOUT_SECONDS=10 dune_psql -q -At -v ON_ERROR_STOP=1 -c "set default_transaction_read_only = on;" -c "
    select concat_ws(' ', coalesce(sum(there.players), 0),
      string_agg(wp.partition_id || '|' || there.players, ' ' order by wp.partition_id))
    from dune.world_partition wp
    left join dune.farm_state fs on fs.server_id = wp.server_id
    cross join lateral ($others) ep
    cross join lateral (select greatest(coalesce(fs.connected_players, 0), ep.effective_players) as players) there
    where wp.map = '$map' and coalesce(wp.server_id, '') <> '' $copies;
  " 2>/dev/null)" || return 1
  [[ "$answer" =~ ^[0-9]+(\ [0-9]+\|[0-9]+)*$ ]] || return 1
  printf '%s\n' "$answer"
}

# removal_players_online <map> [<copy>...]
# Only how many players are there. Fails when that cannot be read.
removal_players_online() {
  local answer
  answer="$(removal_player_rows "$@")" || return 1
  printf '%s\n' "${answer%% *}"
}

# removal_tell_left_over <map> [<copy>...]
# A server that crashed leaves its number of players behind, and "try again
# later" never comes true. The way out is the one command that does not look at
# players, so it is named only for a server that Docker knows and does not run.
removal_tell_left_over() {
  local rows row partition name known running
  # The first word is the sum.
  rows="$(removal_player_rows "$@")" || return 0
  known="$(docker ps -a --format '{{.Names}}' 2>/dev/null)" || return 0
  running="$(docker ps --format '{{.Names}}' 2>/dev/null)" || return 0
  for row in ${rows#* }; do
    [[ "$row" == *"|"* ]] || continue
    partition="${row%%|*}"
    name="${1,,}"
    name="dune-server-${name//_/-}-$partition"
    [ "${row#*|}" != "0" ] && [[ $'\n'"$known"$'\n' == *$'\n'"$name"$'\n'* ]] \
      && [[ $'\n'"$running"$'\n' != *$'\n'"$name"$'\n'* ]] || continue
    echo "The server of partition $partition is not running, so nobody can be there: the number is left over. To clear it, as long as that server is not running: dune despawn $partition --force" >&2
  done
}

# removal_tell_stopped <map> [<partition>...]
# The servers that were stopped before something else stopped the removal.
removal_tell_stopped() {
  local map="$1" partition
  shift
  for partition in "$@"; do
    echo "The server of $map partition $partition was already stopped. To start it again: dune spawn $partition" >&2
  done
}

# removal_nobody_there <map> [<copy>...]
removal_nobody_there() {
  local online
  if ! online="$(removal_players_online "$@")"; then
    echo "Refused: it could not be read whether players are online there. Try again in a minute." >&2
    echo "Nothing was removed." >&2
    return 1
  fi
  [ "$online" != "0" ] || return 0
  echo "Refused: $(players_are "$online") online there or left a few minutes ago. Try again later." >&2
  removal_tell_left_over "$@"
  echo "Nothing was removed." >&2
  return 1
}

# removal_ask <command to repeat> <map> <copy>...
# Looks and asks. Changes nothing. Fails when the copies have to stay.
removal_ask() {
  local command="$1" map="$2"
  shift 2
  [ "$#" -gt 0 ] || return 0
  [ "$REMOVAL_UNATTENDED" != "1" ] || return 0
  REMOVAL_MEMORY="$(mktemp)"
  trap removal_forget EXIT
  if ! removal_helper ask-removal "$REMOVAL_MEMORY" "$REMOVAL_CONFIRMED" "$command" "$map" "$@"; then
    removal_forget
    return 1
  fi
  # What was confirmed, for a script that is called from here.
  REMOVAL_CONFIRMED="$(sed -n 's/^confirmed //p' "$REMOVAL_MEMORY")"
}

# removal_backup <map> <copy>...
# Makes the backup and looks again. Fails when the copies have to stay.
removal_backup() {
  local map="$1" status=0
  shift
  [ "$#" -gt 0 ] || return 0
  if [ "$REMOVAL_UNATTENDED" = "1" ]; then
    removal_helper unattended-removal "$map" "$@" || return 1
  else
    removal_helper backup-removal "$REMOVAL_MEMORY" "$map" "$@" || status=$?
    removal_forget
    [ "$status" = "0" ] || return 1
  fi
  REMOVAL_APPROVED=" $* "
}

removal_forget() {
  [ -z "$REMOVAL_MEMORY" ] || rm -f -- "$REMOVAL_MEMORY"
  REMOVAL_MEMORY=""
}

removal_approved() {
  local copy
  for copy in "$@"; do
    [[ "$REMOVAL_APPROVED" == *" $copy "* ]] || return 1
  done
}

# Says what stayed in the database. Never stops anything.
removal_tell_after() {
  [ "$#" -gt 1 ] && [ -x runtime/scripts/map-leftovers.sh ] || return 0
  runtime/scripts/map-leftovers.sh after-removal "$@" || true
}
