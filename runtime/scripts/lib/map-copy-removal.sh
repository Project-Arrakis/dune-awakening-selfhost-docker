#!/usr/bin/env bash
# What has to happen before a copy of a map (a second Deep Desert, a sietch) is
# removed. Sourced by deepdesert.sh and sietches.sh, so that both do the same:
#
#   1. look     what players have in the copies that would go
#   2. ask      if there is something, or if it could not be read
#   3. back up  the database, once, and read the backup back
#   4. look     again: nothing may have been added in the meantime
#   5. remove   (the caller)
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
    echo "runtime/scripts/map-leftovers.sh is missing, so it is not known what players have in this copy." >&2
    echo "Nothing was removed." >&2
    return 1
  fi
  runtime/scripts/map-leftovers.sh "$@"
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
