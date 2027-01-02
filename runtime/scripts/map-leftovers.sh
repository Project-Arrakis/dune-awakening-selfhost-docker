#!/usr/bin/env bash
# dune db leftovers: what a deleted copy of a map leaves in the game database.
#
# Removing a second Deep Desert or a sietch deletes its dune.world_partition
# row. Rows of other tables that carry the number of that copy stay. This
# script shows them, and with --apply deletes one kind only:
#
#   fields         spice and flour sand fields (dune.resourcefield_state), no
#                  player owns one. Deleted with --apply. For the Deep Desert
#                  coriolis-data-cleanup.sh already deletes all of them when the
#                  game's own wipe is off; for other maps nobody has checked
#                  that the game makes new ones.
#   spawn points   dune.actor_spawners. Counted, never deleted: the game can make
#                  a missing one again, but it has not been checked whether
#                  something else still refers to the old ones.
#   player things  dune.actors and dune.markers. Counted, never changed.
#
# A copy is called deleted only when its map still has at least one row in
# world_partition and none of these rows has its number. A stopped copy still
# has its row. A map that cannot be matched is "not known" and never cleaned.
#
# world_partition uses the server's map names (DeepDesert_1), the other tables
# the game's (DeepDesert). dune.upgrade_map_name(), the game's own function, is
# the only translation used here; do not add a list of names.
set -euo pipefail

cd "$(dirname "$0")/../.."

# POSTGRES_PORT, DUNE_PSQL_TRANSPORT and DUNE_DB_PASSWORD configure the
# Postgres seam; DUNE_SURVIVAL_PARTITION_ID names the first sietch's container.
# shellcheck disable=SC1091
[ -f .env ] && . ./.env

# shellcheck source=runtime/scripts/lib/postgres.sh disable=SC1091
source runtime/scripts/lib/postgres.sh
# shellcheck source=runtime/scripts/game-server-roster.sh disable=SC1091
source runtime/scripts/game-server-roster.sh

DB_RESTORE_MAINTENANCE_FILE="${DUNE_DB_RESTORE_MAINTENANCE_FILE:-runtime/generated/db-restore-maintenance}"

usage() {
  cat <<'EOF'
Usage:
  dune db leftovers [--map <map-name>] [--copy <number>]
  dune db leftovers --apply [--yes] [--map <map-name>] [--copy <number>]

Shows what deleted copies of a map (a second Deep Desert, a sietch) left in the
game database. Without --apply it only reads.

  --apply   Delete the spice and flour sand fields of deleted copies. Makes a
            database backup first and checks it. Nothing else is deleted:
            spawn points and everything that may belong to a player stay.
  --yes     Do not ask before deleting.
  --map     Only this map, for example DeepDesert_1.
  --copy    Only this copy. The game counts from 0, so 1 is the second copy.
            Needs --map.

No server is stopped or restarted, and none needs to be.
EOF
}

refuse() {
  printf 'Refused: %s\n' "$1" >&2
  printf 'Nothing was deleted.\n' >&2
  exit 1
}

# --- reading ----------------------------------------------------------------

# Every read runs in a session that cannot write, with short limits, because
# the game uses this database at the same time. It runs as the application
# role, not as the superuser.
leftovers_read() {
  local seconds="$1" sql="$2"
  DUNE_PSQL_TIMEOUT_SECONDS="$((seconds + 5))" dune_psql_app -X -q -At -F '|' -v ON_ERROR_STOP=1 \
    -c "set default_transaction_read_only = on; set lock_timeout = '3s'; set statement_timeout = '${seconds}s';" \
    -c "$sql"
}

declare -A DB_HAS=()

# What this version of the game database offers. Names a column as
# table.column, and a few facts that decide whether --apply is safe.
read_schema() {
  local seconds="$1" rows item
  rows="$(leftovers_read "$seconds" "
    select c.relname || '.' || a.attname
    from pg_catalog.pg_attribute a
    join pg_catalog.pg_class c on c.oid = a.attrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'dune' and a.attnum > 0 and not a.attisdropped
      and c.relname in ('world_partition', 'resourcefield_state', 'actor_spawners', 'actors', 'vehicles',
                        'buildings', 'placeables', 'totems', 'encrypted_player_state', 'markers', 'map_names')
    union all
    select 'function.upgrade_map_name'
    where to_regprocedure('dune.upgrade_map_name(text)') is not null
    union all
    select 'fields.may_delete'
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'dune' and c.relname = 'resourcefield_state' and has_table_privilege(c.oid, 'delete')
    union all
    select 'fields.delete_reaches_further'
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'dune' and c.relname = 'resourcefield_state'
      and (exists (select 1 from pg_catalog.pg_constraint k where k.contype = 'f' and k.confrelid = c.oid)
        or exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal)
        or exists (select 1 from pg_catalog.pg_rewrite r where r.ev_class = c.oid));
  ")" || return 1
  DB_HAS=()
  while IFS= read -r item; do
    [ -z "$item" ] || DB_HAS["$item"]=1
  done <<< "$rows"
}

has_all() {
  local item
  for item in "$@"; do
    [ -n "${DB_HAS[$item]:-}" ] || return 1
  done
}

# What can be counted in this version of the game database.
fields_known() { has_all resourcefield_state.field_id resourcefield_state.map resourcefield_state.dimension_index; }
spawns_known() { has_all actor_spawners.map actor_spawners.dimension_index; }
actors_known() { has_all actors.id actors.map actors.dimension_index; }
markers_known() { has_all markers.map_name_id markers.dimension_index map_names.map_name_id map_names.map_name; }

# The name a map has in the game's tables, for an SQL expression.
map_key_sql() {
  printf 'lower(coalesce(dune.upgrade_map_name(%s), %s))' "$1" "$1"
}

copies_cte() {
  printf 'copies as materialized (
    select partition_id, map as server_map, %s as map_key, coalesce(dimension_index, 0) as copy
    from dune.world_partition
  )' "$(map_key_sql map)"
}

# Limits a read or a delete to one map and its copies. MAP_FILTER and
# COPY_FILTER are checked when the arguments are read, so they can stand here.
MAP_FILTER=""
COPY_FILTER=""
scope_sql() {
  local map_sql="$1" copy_sql="$2"
  [ -z "$MAP_FILTER" ] || printf ' and %s = %s' "$(map_key_sql "$map_sql")" "$(map_key_sql "'$MAP_FILTER'::text")"
  [ -z "$COPY_FILTER" ] || printf ' and %s in (%s)' "$copy_sql" "$COPY_FILTER"
}

# True for a row of a copy that was deleted: the map is known, the number is a
# copy number, and no row of world_partition has both.
deleted_copy_sql() {
  local map_sql="$1" copy_sql="$2" key
  key="$(map_key_sql "$map_sql")"
  printf '(%s >= 0 and exists (select 1 from copies c where c.map_key = %s) and not exists (select 1 from copies c where c.map_key = %s and c.copy = %s))' \
    "$copy_sql" "$key" "$key" "$copy_sql"
}

# Count and fingerprint of fields. The delete has to match both, so a field
# that was swapped for another one is noticed too.
field_mark_sql() {
  printf "count(*), coalesce(md5(string_agg(map || '/' || dimension_index || '/' || field_id, ',' order by (map || '/' || dimension_index || '/' || field_id) collate \"C\")), '')"
}

copies_mark_sql() {
  printf "select count(*), coalesce(md5(string_agg(partition_id || '/' || map_key || '/' || copy, ',' order by partition_id)), '') from copies"
}

counted_sql() {
  local kind parts=()
  local players="from dune.encrypted_player_state where"
  if fields_known; then
    parts+=("select 1 as part, 'spice and flour sand fields' as kind, map, dimension_index as copy, count(*) as n
      from dune.resourcefield_state group by map, dimension_index")
  fi
  if spawns_known; then
    parts+=("select 2, 'spawn points', map, dimension_index, count(*)
      from dune.actor_spawners group by map, dimension_index")
  fi
  # An actor without a map belongs to no copy.
  # A character is up to three actors: its body (the pawn) and two that only
  # hold data. Only the body counts as a character.
  if actors_known; then
    kind="case"
    ! has_all encrypted_player_state.player_pawn_id \
      || kind="$kind when a.id in (select player_pawn_id $players player_pawn_id is not null) then 'characters'"
    ! has_all encrypted_player_state.player_controller_id \
      || kind="$kind when a.id in (select player_controller_id $players player_controller_id is not null) then 'character data records (belong to a character)'"
    ! has_all encrypted_player_state.player_state_id \
      || kind="$kind when a.id in (select player_state_id $players player_state_id is not null) then 'character data records (belong to a character)'"
    ! has_all vehicles.id || kind="$kind when a.id in (select id from dune.vehicles) then 'vehicles'"
    ! has_all buildings.id || kind="$kind when a.id in (select id from dune.buildings) then 'buildings'"
    ! has_all totems.id || kind="$kind when a.id in (select id from dune.totems) then 'buildings'"
    ! has_all placeables.id || kind="$kind when a.id in (select id from dune.placeables) then 'placed objects (containers included)'"
    if [ "$kind" = "case" ]; then kind="'things in the world'"; else kind="$kind else 'other things' end"; fi
    parts+=("select 3, kind, map, dimension_index, count(*)
      from (select $kind as kind, a.map, a.dimension_index from dune.actors a where a.map is not null) things group by kind, map, dimension_index")
  fi
  # Markers that belong to no copy in particular can have a number below 0.
  if markers_known; then
    parts+=("select 3, 'map markers (home markers included)', mn.map_name, m.dimension_index, count(*)
      from dune.markers m left join dune.map_names mn on mn.map_name_id = m.map_name_id
      where m.dimension_index >= 0 group by mn.map_name, m.dimension_index")
  fi
  [ "${#parts[@]}" -gt 0 ] || { printf "select 0 as part, '' as kind, ''::text as map, 0 as copy, 0::bigint as n where false"; return 0; }
  local sql="${parts[0]}" part
  for part in "${parts[@]:1}"; do sql="$sql union all $part"; done
  printf '%s' "$sql"
}

# Text out of the database is shown on a terminal: letters, digits and a few
# signs only, which also keeps the separator out of it.
shown_text_sql() {
  printf "left(regexp_replace(coalesce(%s, 'no name'), '[^A-Za-z0-9_. -]', '?', 'g'), 60)" "$1"
}

# Everything in one statement, so that all numbers are of the same moment.
snapshot_sql() {
  local field_mark="select 0::bigint, ''"
  if fields_known; then
    field_mark="select $(field_mark_sql) from dune.resourcefield_state f
      where $(deleted_copy_sql f.map f.dimension_index)$(scope_sql f.map f.dimension_index)"
  fi
  cat <<SQL
with $(copies_cte),
counted(part, kind, map, copy, n) as ($(counted_sql)),
judged as (
  select counted.*, $(map_key_sql counted.map) as map_key,
    case
      when map is null or copy is null or copy < 0
        or not exists (select 1 from copies c where c.map_key = $(map_key_sql counted.map)) then 'unknown'
      when $(deleted_copy_sql counted.map counted.copy) then 'deleted'
      else 'existing'
    end as state
  from counted
),
copies_mark(n, mark) as ($(copies_mark_sql)),
field_mark(n, mark) as ($field_mark),
answer as (
  select 0 as block, 'chosen' as line, '' as map_key, 0 as copy, 0 as part, '' as text, count(*) as n, '' as shown
  from copies where true$(COPY_FILTER="" scope_sql server_map copy)
  union all
  select 1, 'copies', '', 0, 0, mark, n, '' from copies_mark
  union all
  select 2, 'fields', '', 0, 0, mark, n, '' from field_mark
  union all
  select 3, 'copy', $(shown_text_sql map_key), copy, 0, $(shown_text_sql server_map), partition_id, '' from copies
  union all
  select 4, state, $(shown_text_sql map_key), coalesce(copy, -1), part, kind, sum(n), min($(shown_text_sql map))
  from judged where true$(scope_sql map copy)
  group by state, map_key, copy, part, kind
  union all
  select 5, 'gone', '', copy, 0, map, n, '' from judged
  where state = 'deleted' and part = 1 and map ~ '^[A-Za-z0-9_]+$'$(scope_sql map copy)
)
select line, map_key, copy, part, text, n, shown from answer
order by block, map_key, copy, part,
  case when text = 'characters' then 0 when text like 'character data%' then 1 else 2 end, text;
SQL
}

CHOSEN_COPIES=0
COPIES_COUNT=0
COPIES_MARK=""
FIELDS_COUNT=0
FIELDS_MARK=""
COPY_LINES=()
LEFT_LINES=()
# The deleted copies that left fields, as "DeepDesert/1 HaggaBasin/3 ", with the
# names the fields carry.
GONE_COPIES=""

read_snapshot() {
  local seconds="$1" rows line map_key copy part text n shown
  rows="$(leftovers_read "$seconds" "$(snapshot_sql)")" || return 1
  COPIES_COUNT=""; COPIES_MARK=""; FIELDS_COUNT=""; FIELDS_MARK=""
  COPY_LINES=(); LEFT_LINES=(); GONE_COPIES=""
  while IFS='|' read -r line map_key copy part text n shown; do
    case "$line" in
      chosen) CHOSEN_COPIES="$n" ;;
      copies) COPIES_COUNT="$n"; COPIES_MARK="$text" ;;
      fields) FIELDS_COUNT="$n"; FIELDS_MARK="$text" ;;
      copy) COPY_LINES+=("$map_key|$copy|$text|$n") ;;
      gone) GONE_COPIES+="$text/$copy " ;;
      deleted|existing|unknown) LEFT_LINES+=("$line|$map_key|$copy|$part|$text|$n|$shown") ;;
    esac
  done <<< "$rows"
  # An answer without these two lines is not an answer. They go into SQL later.
  [[ "$COPIES_COUNT" =~ ^[0-9]+$ && "$FIELDS_COUNT" =~ ^[0-9]+$ ]] || return 1
  [[ "$COPIES_MARK" =~ ^[0-9a-f]*$ && "$FIELDS_MARK" =~ ^[0-9a-f]*$ ]] || return 1
}

# --- showing ----------------------------------------------------------------

map_title() {
  case "${1,,}" in
    deepdesert|deepdesert_1) echo "Deep Desert" ;;
    haggabasin|survival_1) echo "Hagga Basin" ;;
    polarcap_1) echo "Polar Sink" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# "1 building", "2 buildings".
count_of() {
  local kind="$2"
  if [ "$1" = "1" ]; then
    case "$kind" in
      "spice and flour sand fields") kind="spice or flour sand field" ;;
      "character data records "*) kind="character data record (belongs to a character)" ;;
      "placed objects "*) kind="placed object ${kind#placed objects }" ;;
      "map markers "*) kind="map marker ${kind#map markers }" ;;
      "things "*) kind="thing ${kind#things }" ;;
      *s) kind="${kind%s}" ;;
    esac
  fi
  printf '%s %s\n' "$1" "$kind"
}

existing_copies_of() {
  local wanted="$1" entry map_key copy rest numbers=""
  for entry in "${COPY_LINES[@]}"; do
    IFS='|' read -r map_key copy rest <<< "$entry"
    if [ "$map_key" = "$wanted" ] && [[ ", $numbers, " != *", copy $copy, "* ]]; then
      numbers="${numbers:+$numbers, }copy $copy"
    fi
  done
  printf '%s\n' "$numbers"
}

show_leftovers() {
  local entry state map_key copy part kind n shown label
  local last_map="" last_copy="" unknown=() spawns=0 things=0 found=0

  cat <<'EOF'
Leftovers of deleted map copies

The game counts the copies of a map from 0: Deep Desert copy 0 is the first
one, copy 1 the second. A copy that is only stopped still exists: it is not
listed here, and nothing of it is touched.
EOF

  for entry in "${LEFT_LINES[@]}"; do
    IFS='|' read -r state map_key copy part kind n shown <<< "$entry"
    if [ "$state" = "unknown" ]; then
      unknown+=("$shown, copy $copy, $kind: $n")
      continue
    fi
    [ "$state" = "deleted" ] || continue
    found=1
    if [ "$map_key" != "$last_map" ]; then
      printf '\n%s (still exists: %s)\n' "$(map_title "$shown")" "$(existing_copies_of "$map_key")"
      last_map="$map_key"; last_copy=""
    fi
    if [ "$copy" != "$last_copy" ]; then
      printf '  Copy %s was deleted. Left behind:\n' "$copy"
      last_copy="$copy"
    fi
    case "$part" in
      1) label="can be cleaned" ;;
      2) label="kept"; spawns=$((spawns + n)) ;;
      *) label="kept, may belong to players"; things=$((things + n)) ;;
    esac
    kind="$(count_of "$n" "$kind")"
    printf '    %-28s %7s  %s\n' "$label" "$n" "${kind#* }"
  done
  if [ "$found" = "0" ]; then
    if fields_known && spawns_known && actors_known && markers_known; then
      printf '\nNo deleted copy left anything behind.\n'
    else
      printf '\nNothing of a deleted copy was found in what could be read.\n'
    fi
  fi

  if [ "${#unknown[@]}" -gt 0 ]; then
    printf '\nNot known, never cleaned (the map or the copy number cannot be matched):\n'
    printf '    %s\n' "${unknown[@]}"
  fi

  echo
  fields_known \
    || echo "Fields were not read: this version of the game database stores them differently."
  spawns_known \
    || echo "Spawn points were not read: this version of the game database stores them differently."
  actors_known \
    || echo "Player things were not read: this version of the game database stores them differently."
  markers_known \
    || echo "Map markers were not read: this version of the game database stores them differently."
  if [ "$spawns" -gt 0 ]; then
    echo "Spawn points are kept: it has not been checked whether something else in the"
    echo "database still refers to them."
  fi
  if [ "$things" -gt 0 ]; then
    echo "What may belong to players is never deleted or changed by this command."
  fi
  echo "Travel records, respawn places and other history can name deleted copies too."
  echo "They are never touched and are not counted here."
  echo
}

# --- applying ---------------------------------------------------------------

# A deleted copy has no partition row, so its server can only be recognised as
# a running server of that map that belongs to none of the existing copies.
servers_without_a_copy() {
  local running name entry copy_line state map_key copy part kind n shown server_map partition_id
  local expected=$'\n' prefixes=$'\n' prefix
  running="$(docker ps --format '{{.Names}}' 2>/dev/null)" || return 1

  for entry in "${COPY_LINES[@]}"; do
    IFS='|' read -r map_key copy server_map partition_id <<< "$entry"
    expected+="$(game_server_container_name "$server_map" "$partition_id")"$'\n'
  done
  for entry in "${LEFT_LINES[@]}"; do
    IFS='|' read -r state map_key copy part kind n shown <<< "$entry"
    if [ "$state" != "deleted" ] || [ "$part" != "1" ]; then continue; fi
    for copy_line in "${COPY_LINES[@]}"; do
      [ "${copy_line%%|*}" = "$map_key" ] || continue
      IFS='|' read -r _ _ server_map _ <<< "$copy_line"
      prefix="$(game_server_container_name "$server_map" x)"
      prefixes+="${prefix%-x}"$'\n'
    done
  done

  while IFS= read -r name; do
    if [ -z "$name" ] || [[ "$expected" == *$'\n'"$name"$'\n'* ]]; then continue; fi
    prefix="$name"
    [[ ! "$name" =~ ^(.+)-[0-9]+$ ]] || prefix="${BASH_REMATCH[1]}"
    if [[ "$prefixes" == *$'\n'"$name"$'\n'* || "$prefixes" == *$'\n'"$prefix"$'\n'* ]]; then
      printf '%s\n' "$name"
    fi
  done <<< "$running"
}

require_quiet_server() {
  local names
  [ ! -e "$DB_RESTORE_MAINTENANCE_FILE" ] || refuse "a database restore is running."
  names="$(servers_without_a_copy)" \
    || refuse "Docker did not answer, so it is not known whether a server of a deleted copy still runs."
  [ -z "$names" ] \
    || refuse "a game server that belongs to no existing copy still runs: $(paste -sd ' ' <<< "$names"). Stop it first."
}

COPIES_CHANGED_TEXT="a map copy was added or removed in the meantime. Run the command again."
BACKUP_FILE=""
BACKUP_COPY_IN_CONTAINER=""
remove_backup_copy() {
  [ -n "$BACKUP_COPY_IN_CONTAINER" ] || return 0
  docker exec dune-postgres rm -f "$BACKUP_COPY_IN_CONTAINER" >/dev/null 2>&1 || true
  BACKUP_COPY_IN_CONTAINER=""
}

# The fields of the deleted copies in the backup. Fields of copies that exist do
# not count: there can be enough of them to hide that the others are missing.
gone_fields_in_backup() {
  docker exec dune-postgres pg_restore --data-only -n dune -t resourcefield_state -f - "$BACKUP_COPY_IN_CONTAINER" \
    | GONE_COPIES="$GONE_COPIES" awk -F '\t' '
      BEGIN { n = split(ENVIRON["GONE_COPIES"], copies, " "); for (i = 1; i <= n; i++) wanted[copies[i]] = 1 }
      /^COPY / {
        names = $0; sub(/^[^(]*\(/, "", names); sub(/\).*$/, "", names); gsub(/[" ]/, "", names)
        n = split(names, columns, ","); map = copy = 0
        for (i = 1; i <= n; i++) { if (columns[i] == "map") map = i; if (columns[i] == "dimension_index") copy = i }
        inside = map && copy; next
      }
      /^\\\.$/ { inside = 0 }
      inside && (($map "/" $copy) in wanted) { rows++ }
      END { print rows + 0 }'
}

# db.sh checks the table of contents of its archive. That is not enough before
# a delete: a file that was cut off still has one. So the whole file is read
# back, and it has to hold at least as many fields as are about to go.
make_checked_backup() {
  local output saved now
  echo "Making a database backup first..."
  # Autostart off: this command starts nothing.
  if ! output="$(DB_BACKUP_ORIGIN=restore-safety DUNE_DB_AUTOSTART_POSTGRES=0 runtime/scripts/db.sh backup 2>&1)"; then
    printf '%s\n' "$output" >&2
    refuse "the database backup failed."
  fi
  BACKUP_FILE="$(sed -n '/^Backup written:/{n;s/^[[:space:]]*//;p;q;}' <<< "$output")"
  [ -s "$BACKUP_FILE" ] || refuse "the database backup was not found after it was made."

  trap remove_backup_copy EXIT
  BACKUP_COPY_IN_CONTAINER="/tmp/dune-leftovers-check-$$-$RANDOM.backup"
  if ! docker cp "$BACKUP_FILE" "dune-postgres:$BACKUP_COPY_IN_CONTAINER" >/dev/null \
    || ! docker exec dune-postgres pg_restore -f /dev/null "$BACKUP_COPY_IN_CONTAINER"; then
    refuse "the database backup $BACKUP_FILE cannot be read back."
  fi
  saved="$(gone_fields_in_backup)" \
    || refuse "the fields cannot be read from the database backup $BACKUP_FILE."
  remove_backup_copy
  # Another run may have deleted them since the list was shown, and then the
  # backup rightly holds fewer.
  now="$(read_snapshot 30 && printf '%s|%s|%s' "$FIELDS_COUNT" "$FIELDS_MARK" "$COPIES_MARK")" \
    || refuse "the game database could not be read again after the backup. It may be busy. Try again in a minute."
  if [ "${now%%|*}" = "0" ]; then
    # None left can also mean that the copy exists again.
    [ "${now##*|}" = "$COPIES_MARK" ] || refuse "$COPIES_CHANGED_TEXT"
    if [[ "$saved" =~ ^[0-9]+$ ]] && [ "$saved" -ge "$FIELDS_COUNT" ]; then end_already_gone; fi
    end_already_gone without-them
  fi
  if [[ ! "$saved" =~ ^[0-9]+$ ]] || [ "$saved" -lt "$FIELDS_COUNT" ]; then
    [ "${now%|*}" = "$FIELDS_COUNT|$FIELDS_MARK" ] \
      || refuse "the fields are not the ones that were shown any more. Run the command again."
    refuse "the database backup $BACKUP_FILE does not hold the fields that would be deleted."
  fi
  echo "Backup made and checked: $BACKUP_FILE"
}

# end_already_gone [without-them]: the backup was made too late to hold them.
end_already_gone() {
  echo "These fields are already gone, for example because the command ran twice at the"
  echo "same time. There is nothing left to do."
  if [ "${1:-}" = "without-them" ]; then
    echo "Backup: $BACKUP_FILE"
    echo "This backup was made after they were deleted and does not hold them. To go back,"
    echo "use the backup of the run that deleted them."
  else
    echo "The backup stays: $BACKUP_FILE"
  fi
  exit 0
}

# One transaction. The lock on world_partition keeps anybody from adding or
# removing a copy until it ends, and a second run of this command waits for it;
# reading the table stays possible. A server that starts at that moment gives up
# on the same lock after 5 seconds (spawn-server.sh), so the delete has to end
# before that. Fields need no table lock: the running servers write other rows.
delete_sql() {
  cat <<SQL
begin isolation level read committed;
set local lock_timeout = '3s';
set local statement_timeout = '4s';
set local idle_in_transaction_session_timeout = '4s';
lock table dune.world_partition in share row exclusive mode;
do \$leftovers\$
declare
  found_count bigint;
  found_mark text;
begin
  with $(copies_cte) $(copies_mark_sql) into found_count, found_mark;
  if found_count = 0 or found_count <> $COPIES_COUNT or found_mark <> '$COPIES_MARK' then
    raise exception 'DUNE_LEFTOVERS_COPIES_CHANGED';
  end if;

  with $(copies_cte)
  select $(field_mark_sql) into found_count, found_mark
  from dune.resourcefield_state f
  where $(deleted_copy_sql f.map f.dimension_index)$(scope_sql f.map f.dimension_index);
  if found_count = 0 then
    raise exception 'DUNE_LEFTOVERS_ALREADY_GONE';
  end if;
  if found_count <> $FIELDS_COUNT or found_mark <> '$FIELDS_MARK' then
    raise exception 'DUNE_LEFTOVERS_FIELDS_CHANGED';
  end if;

  with $(copies_cte), removed as (
    delete from dune.resourcefield_state f
    where $(deleted_copy_sql f.map f.dimension_index)$(scope_sql f.map f.dimension_index)
    returning f.map, f.dimension_index, f.field_id
  )
  select $(field_mark_sql) into found_count, found_mark from removed;
  if found_count <> $FIELDS_COUNT or found_mark <> '$FIELDS_MARK' then
    raise exception 'DUNE_LEFTOVERS_COUNT_WRONG';
  end if;
end
\$leftovers\$;
commit;
SQL
}

delete_fields() {
  local output
  if output="$(DUNE_PSQL_TIMEOUT_SECONDS=60 dune_psql_app -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -c "$(delete_sql)" 2>&1)"; then
    return 0
  fi
  # An error from the server means that it rolled the transaction back.
  case "$output" in
    *DUNE_LEFTOVERS_ALREADY_GONE*) end_already_gone ;;
    *DUNE_LEFTOVERS_COPIES_CHANGED*) refuse "$COPIES_CHANGED_TEXT" ;;
    *DUNE_LEFTOVERS_FIELDS_CHANGED*) refuse "the fields are not the ones that were shown any more. Run the command again." ;;
    *DUNE_LEFTOVERS_COUNT_WRONG*) refuse "the database would have deleted something else than what was shown." ;;
    *"ERROR:  55P03"*) refuse "the database was busy. Try again in a minute." ;;
    *"ERROR:  57014"*) refuse "the delete took longer than 4 seconds, and the database undid it. Try again when fewer players are online." ;;
    *"ERROR:  "*) printf '%s\n' "$output" >&2; refuse "the database reported an error." ;;
  esac
  # Anything else: the answer was lost, and the database may have finished.
  printf '%s\n' "$output" >&2
  echo "The connection to the database was lost, and it is not certain whether the fields were deleted." >&2
  echo "Run dune db leftovers to see what is there now. The backup is $BACKUP_FILE" >&2
  exit 1
}

run_leftovers() {
  local apply=0 assume_yes=0 scope="" answer count
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --apply) apply=1; shift ;;
      --yes|-y) assume_yes=1; shift ;;
      --map)
        [[ "${2:-}" =~ ^[A-Za-z0-9_]{1,80}$ ]] || { echo "--map needs a map name, for example DeepDesert_1." >&2; exit 2; }
        MAP_FILTER="$2"; shift 2 ;;
      --copy)
        [[ "${2:-}" =~ ^[0-9]{1,6}$ ]] || { echo "--copy needs the number of a copy, for example 1." >&2; exit 2; }
        COPY_FILTER="$((10#$2))"; shift 2 ;;
      help|--help|-h) usage; exit 0 ;;
      *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
  done
  [ -z "$COPY_FILTER" ] || [ -n "$MAP_FILTER" ] || { echo "--copy needs --map as well." >&2; exit 2; }
  [ -z "$MAP_FILTER" ] || scope=" --map $MAP_FILTER"
  [ -z "$COPY_FILTER" ] || scope="$scope --copy $COPY_FILTER"

  read_schema 30 || refuse "the game database could not be read."
  has_all world_partition.partition_id world_partition.map world_partition.dimension_index \
    || refuse "the list of map copies (dune.world_partition) is missing or has changed."
  has_all function.upgrade_map_name \
    || refuse "this game database has no dune.upgrade_map_name(), which is needed to match map names."
  read_snapshot 30 || refuse "the game database could not be read."
  # Without this list every copy would look deleted.
  [ "$COPIES_COUNT" -gt 0 ] || refuse "the list of map copies is empty, so nothing can be said about deleted copies."

  # A mistyped name must not look like a map without leftovers.
  if [ "$CHOSEN_COPIES" = "0" ]; then
    echo "This server has no map called $MAP_FILTER. To see the names: dune maps list" >&2
    exit 2
  fi

  show_leftovers
  count="$FIELDS_COUNT"
  if ! fields_known; then
    [ "$apply" != "1" ] || refuse "the fields could not be read, so it is not known whether there is something to clean."
    echo "The fields could not be read, so it is not known whether there is something to clean. Nothing was changed."
    return 0
  fi
  if [ "$count" -eq 0 ]; then
    echo "There is nothing to clean. Nothing was changed."
    return 0
  fi
  if [ "$apply" != "1" ]; then
    echo "Fields that can be cleaned: $count. Nothing was changed."
    echo "To clean them: dune db leftovers --apply$scope"
    return 0
  fi

  has_all fields.may_delete || refuse "the database role '$DUNE_PG_APP_ROLE' may not delete fields."
  ! has_all fields.delete_reaches_further \
    || refuse "in this version of the game database, deleting a field can change other data too."
  require_quiet_server

  if [ "$assume_yes" != "1" ]; then
    [ -t 0 ] || refuse "nobody can be asked here. Add --yes to delete without a question."
    read -r -p "Delete $(count_of "$count" "spice and flour sand fields") of deleted copies? Everything else stays. [y/N]: " answer || answer=""
    case "$answer" in y|Y|yes|YES) ;; *) echo "Cancelled. Nothing was deleted."; return 0 ;; esac
  fi

  make_checked_backup
  # The backup can take minutes, so this may have changed since.
  require_quiet_server
  # Ctrl-C would end this script but not the delete, which the database finishes
  # by itself. So it is ignored until the result is on the screen.
  echo "Deleting. This takes a moment and cannot be interrupted."
  trap '' INT TERM
  delete_fields

  echo "Deleted $(count_of "$count" "spice and flour sand fields") of deleted copies."
  echo "Nothing else was changed, and no restart is needed."
  echo "To go back, restore the backup. That returns the whole database to that moment, so"
  echo "everything players did since is lost: dune db restore $BACKUP_FILE"
  trap - INT TERM
  if ! read_snapshot 30 || [ "$FIELDS_COUNT" != "0" ]; then
    echo "A check afterwards did not confirm this. Run dune db leftovers to see what is there now." >&2
    exit 1
  fi
}

# --- when a copy is removed -------------------------------------------------

# Called by deepdesert.sh and sietches.sh. Only tells; the callers ignore the
# result, so a database that does not answer never stops a removal. What could
# not be read is never reported as nothing.
#   before-removal <map> <copy>...   what players have in these copies
#   after-removal <map> <copy>...    what was left behind by those that are gone
tell_about_removal() {
  local when="$1" map="$2" title copy
  shift 2
  [[ "$map" =~ ^[A-Za-z0-9_]{1,80}$ ]] || { usage >&2; exit 2; }
  for copy in "$@"; do [[ "$copy" =~ ^[0-9]{1,6}$ ]] || { usage >&2; exit 2; }; done
  title="$(map_title "$map")"
  MAP_FILTER="$map"
  COPY_FILTER="$(IFS=,; printf '%s' "$*")"
  if ! read_schema 10 2>/dev/null \
    || ! has_all world_partition.partition_id world_partition.map world_partition.dimension_index function.upgrade_map_name \
    || ! read_snapshot 10 2>/dev/null \
    || [ "$CHOSEN_COPIES" = "0" ]; then
    echo "Could not read what is stored for the $title copies that are removed. To look later: dune db leftovers"
    return 0
  fi
  for copy in "$@"; do
    if [ "$when" = "before-removal" ]; then
      tell_before_removal "$map" "$title" "$copy"
    else
      tell_after_removal "$map" "$title" "$copy"
    fi
  done
}

copy_exists() {
  local entry copy server_map
  for entry in "${COPY_LINES[@]}"; do
    IFS='|' read -r _ copy server_map _ <<< "$entry"
    if [ "${server_map,,}" = "${1,,}" ] && [ "$copy" = "$2" ]; then return 0; fi
  done
  return 1
}

tell_before_removal() {
  local map="$1" title="$2" copy="$3" entry entry_copy part kind n list="" note=""
  for entry in "${LEFT_LINES[@]}"; do
    IFS='|' read -r _ _ entry_copy part kind n _ <<< "$entry"
    if [ "$entry_copy" = "$copy" ] && [ "$part" = "3" ]; then
      list="${list:+$list, }$(count_of "$n" "$kind")"
    fi
  done
  if ! actors_known || ! markers_known; then note=" Not everything could be read."; fi
  if [ -n "$list" ]; then
    echo "$title copy $copy (the game counts from 0) holds things that may belong to players: $list.$note"
    echo "They stay in the database, but nobody can reach them while this copy is gone."
  elif [ -z "$note" ] && copy_exists "$map" "$copy"; then
    echo "$title copy $copy (the game counts from 0) holds nothing that may belong to players."
  else
    echo "What players have in $title copy $copy (the game counts from 0) could not be read."
  fi
}

tell_after_removal() {
  local map="$1" title="$2" copy="$3" entry state entry_copy part n
  local fields=0 spawns=0 things=0 list="" note=""
  # Still there: the removal did not take it away, so it left nothing behind.
  ! copy_exists "$map" "$copy" || return 0
  for entry in "${LEFT_LINES[@]}"; do
    IFS='|' read -r state _ entry_copy part _ n _ <<< "$entry"
    if [ "$entry_copy" != "$copy" ] || [ "$state" != "deleted" ]; then continue; fi
    case "$part" in
      1) fields=$((fields + n)) ;;
      2) spawns=$((spawns + n)) ;;
      *) things=$((things + n)) ;;
    esac
  done
  [ "$fields" = "0" ] || list="$(count_of "$fields" "spice and flour sand fields")"
  [ "$spawns" = "0" ] || list="${list:+$list, }$(count_of "$spawns" "spawn points")"
  [ "$things" = "0" ] || list="${list:+$list, }$(count_of "$things" "things that may belong to players")"
  if ! actors_known || ! markers_known || ! fields_known || ! spawns_known; then
    note=" Not everything could be read."
    if [ "$things" = "0" ] && { ! actors_known || ! markers_known; }; then
      note=" What may belong to players could not be read."
    fi
  fi
  if [ -n "$list" ]; then
    echo "$title copy $copy left this in the database: $list.$note"
  elif [ -n "$note" ]; then
    echo "What $title copy $copy left in the database could not all be read."
  else
    echo "$title copy $copy left nothing in the database."
    return 0
  fi
  echo "To see what is left (changes nothing): dune db leftovers --map $map --copy $copy"
}

case "${1:-}" in
  before-removal|after-removal)
    [ "$#" -ge 3 ] || { usage >&2; exit 2; }
    tell_about_removal "$@"
    ;;
  *)
    run_leftovers "$@"
    ;;
esac
