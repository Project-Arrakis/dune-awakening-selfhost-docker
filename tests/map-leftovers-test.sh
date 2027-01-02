#!/usr/bin/env bash
# dune db leftovers, against a throw-away PostgreSQL with an invented schema and
# invented rows, over both ways the scripts reach the database: the psql client
# (tcp) and a psql inside the container (exec).
#
# After every run, whatever it was, this checks that no row of any table other
# than the fields has changed, and that no field of an existing or unknown copy
# has. That is the promise the command makes.
set -euo pipefail

cd "$(dirname "$0")/.."

test_root="$(mktemp -d)"
container="dune-map-leftovers-test-$$"
real_docker="$(type -P docker)" || { echo "FAIL: docker is needed for this test" >&2; exit 1; }
type -P psql >/dev/null || { echo "FAIL: the psql client is needed to test the tcp way" >&2; exit 1; }
cleanup() {
  "$real_docker" rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$test_root"
}
trap cleanup EXIT

work="$test_root/work"
bin="$test_root/bin"
state="$test_root/state"
mkdir -p "$work/runtime/generated" "$bin" "$state"
cp -R runtime/scripts "$work/runtime/scripts"

# Stands in for docker. It sends everything that is meant for dune-postgres to
# the throw-away container, refuses everything else, and can make a backup or a
# listing fail, or change the database right after the backup was copied out.
cat > "$bin/docker" <<'SHIM'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$SHIM_STATE/docker.log"
wait_for() {
  for _ in $(seq 1 300); do
    ! "$@" || return 0
    sleep 0.1
  done
  echo "the test waited too long for: $*" >&2
  exit 1
}
deleting() {
  [ "$("$SHIM_REAL_DOCKER" exec "$SHIM_CONTAINER" psql -At -U postgres -d dune -c "select count(*) > 0 from pg_stat_activity
    where state = 'active' and query like '%\$leftovers\$%' and pid <> pg_backend_pid();")" = "t" ]
}
case "${1:-}" in
  ps)
    [ "${SHIM_PS:-}" != "fail" ] || exit 1
    if [ "${SHIM_PS:-}" = "until-saved" ] \
      && ! grep -q '"active_dimensions": 1,' runtime/generated/sietch-config.json; then exit 1; fi
    printf '%s\n' dune-postgres
    for name in ${SHIM_SERVERS:-}; do printf '%s\n' "$name"; done
    if [[ " $* " == *" -a "* ]]; then
      for name in ${SHIM_STOPPED_SERVERS:-}; do printf '%s\n' "$name"; done
    fi
    if [ -e "$SHIM_STATE/backup-copied" ]; then
      for name in ${SHIM_SERVERS_LATER:-}; do printf '%s\n' "$name"; done
    fi
    # Two runs at once: after its backup, a run looks at Docker once more and
    # then deletes. The first one waits here until the second one is as far, and
    # the second one goes on when the first one is deleting.
    if [ -n "${SHIM_TURN:-}" ] && [ -e "$SHIM_STATE/copied.$SHIM_TURN" ]; then
      : > "$SHIM_STATE/ready.$SHIM_TURN"
      if [ "$SHIM_TURN" = "first" ]; then wait_for test -e "$SHIM_STATE/ready.second"; else wait_for deleting; fi
    fi
    exit 0
    ;;
  rm) printf '%s\n' "$*" >> "$SHIM_STATE/removed-containers"; exit 0 ;;
  exec|cp) ;;
  *) exit 1 ;;
esac
[ "${SHIM_EXEC:-}" != "fail" ] || exit 1
# gone-when-saved: the database goes away as soon as the lower number is saved.
if [ "${SHIM_EXEC:-}" = "gone-when-saved" ]; then
  ! grep -q '"active_dimensions": 1,' runtime/generated/sietch-config.json || : > "$SHIM_STATE/gone"
  [ ! -e "$SHIM_STATE/gone" ] || exit 1
fi
# gone-when-removed: the database goes away as soon as the sietch is removed.
if [ "${SHIM_EXEC:-}" = "gone-when-removed" ]; then
  [ "$("$SHIM_REAL_DOCKER" exec "$SHIM_CONTAINER" psql -U postgres -d dune -Atc \
    "select count(*) from dune.world_partition where map = 'Survival_1'")" != "1" ] || : > "$SHIM_STATE/gone"
  [ ! -e "$SHIM_STATE/gone" ] || exit 1
fi
if [ -n "${SHIM_SQL_WHEN_SAVED:-}" ] && [ ! -e "$SHIM_STATE/saved-seen" ] \
  && grep -q '"active_dimensions": 1,' runtime/generated/sietch-config.json; then
  : > "$SHIM_STATE/saved-seen"
  "$SHIM_REAL_DOCKER" exec "$SHIM_CONTAINER" psql -q -U postgres -d dune -v ON_ERROR_STOP=1 -c "$SHIM_SQL_WHEN_SAVED" >/dev/null
fi
args=()
for arg in "$@"; do
  case "$arg" in
    dune-postgres) arg="$SHIM_CONTAINER" ;;
    dune-postgres:*) arg="$SHIM_CONTAINER:${arg#dune-postgres:}" ;;
  esac
  args+=("$arg")
  if [ "$arg" = "pg_dump" ]; then
    [ -z "${SHIM_TURN:-}" ] || : > "$SHIM_STATE/dumped.$SHIM_TURN"
    [ -z "${SHIM_SQL_BEFORE_BACKUP:-}" ] || "$SHIM_REAL_DOCKER" exec "$SHIM_CONTAINER" psql -q -U postgres -d dune \
      -v ON_ERROR_STOP=1 -c "$SHIM_SQL_BEFORE_BACKUP" >/dev/null
    if [ -n "${SHIM_OTHER_RUN_BEFORE_BACKUP:-}" ]; then
      # A whole other run, between the list and the backup of this one. Backups
      # are named by the second.
      sleep 1.1
      env -u SHIM_OTHER_RUN_BEFORE_BACKUP runtime/scripts/db.sh leftovers --apply --yes > "$SHIM_STATE/out.other" 2>&1
    fi
    [ "${SHIM_BACKUP:-}" != "fail" ] || exit 1
    [ "${SHIM_BACKUP:-}" != "without-actors" ] || args+=(--exclude-table-data=dune.actors)
    [ "${SHIM_BACKUP:-}" != "without-fields" ] || args+=(--exclude-table-data=dune.resourcefield_state)
  fi
done
if [ "${SHIM_BACKUP:-}" = "full" ] && [ "$1" = "cp" ] && [[ "$2" == dune-postgres:* ]]; then
  # What a full disk leaves behind: a part of the file, and an error.
  printf 'PGDMP' > "$3"
  echo "write $3: no space left on device" >&2
  exit 1
fi
"$SHIM_REAL_DOCKER" "${args[@]}"
if [ "$1" = "cp" ] && [[ "$2" == dune-postgres:* ]]; then
  [ "${SHIM_BACKUP:-}" != "cut" ] || truncate -s -20 "$3"
  : > "$SHIM_STATE/backup-copied"
  if [ -n "${SHIM_TURN:-}" ]; then
    : > "$SHIM_STATE/copied.$SHIM_TURN"
    # The second run has passed its checks when it makes its backup.
    [ "$SHIM_TURN" != "first" ] || wait_for test -e "$SHIM_STATE/dumped.second"
  fi
  if [ -n "${SHIM_SQL_AFTER_BACKUP:-}" ]; then
    "$SHIM_REAL_DOCKER" exec "$SHIM_CONTAINER" psql -q -U postgres -d dune -v ON_ERROR_STOP=1 -c "$SHIM_SQL_AFTER_BACKUP" >/dev/null
  fi
  if [ -n "${SHIM_LOCK_AFTER_BACKUP:-}" ]; then
    "$SHIM_REAL_DOCKER" exec -d "$SHIM_CONTAINER" psql -U postgres -d dune \
      -c "begin; lock table dune.world_partition in $SHIM_LOCK_AFTER_BACKUP mode; select pg_sleep(30);"
    sleep 2
  fi
fi
SHIM
chmod +x "$bin/docker"

"$real_docker" run -d --rm --name "$container" -p 127.0.0.1::5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=dune \
  postgres:17-alpine >/dev/null
ready=0
for _ in $(seq 1 60); do
  # The image starts a temporary server first; wait for the second one.
  markers="$("$real_docker" logs "$container" 2>&1 | grep -c 'database system is ready to accept connections' || true)"
  if [ "$markers" -ge 2 ] && "$real_docker" exec "$container" pg_isready -U postgres -d dune >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
[ "$ready" = "1" ] || { echo "FAIL: the test database did not start" >&2; exit 1; }
port="$("$real_docker" port "$container" 5432/tcp | head -n 1)"
port="${port##*:}"

db() { "$real_docker" exec "$container" psql -q -At -U postgres -d "${2:-dune}" -v ON_ERROR_STOP=1 -c "$1"; }
db "create role dune login password 'dune';"

fresh_database() {
  rm -f "$state/backup-copied" "$state/gone" "$state/saved-seen" "$state/modes.log" "$state/started" "$state/docker.log" "$state"/copied.* "$state"/dumped.* "$state"/ready.* "$state"/out.*
  : > "$state/docker.log"
  rm -rf "$work/runtime/backups" "$work/runtime/generated"
  mkdir -p "$work/runtime/generated"
  db "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'dune' and pid <> pg_backend_pid();" >/dev/null
  "$real_docker" exec -i "$container" psql -q -U postgres -d dune -v ON_ERROR_STOP=1 >/dev/null 2>"$state/fixture.err" <<'SQL' || { cat "$state/fixture.err" >&2; exit 1; }
set client_min_messages = warning;
drop schema if exists dune cascade;
create schema dune authorization dune;
set role dune;
create function dune.upgrade_map_name(in_map text) returns text language sql immutable as
  $$ select case in_map when 'Survival_1' then 'HaggaBasin' when 'DeepDesert_1' then 'DeepDesert' else in_map end $$;

create function dune.determine_partition_label(text, int, text, boolean, bigint) returns text language sql immutable as
  $$ select $1 || '-' || $5 $$;

create table dune.farm_state (server_id text, farm_id text primary key, map text, connected_players int, ready boolean, alive boolean);
create sequence dune.world_partition_partition_id_seq start 100;
create table dune.world_partition (partition_id bigint primary key, server_id text, map text not null,
  partition_definition jsonb not null default '{}', dimension_index int not null, blocked boolean not null default false, label text);
insert into dune.world_partition (partition_id, server_id, map, dimension_index) values
  (1, 'server-a', 'Survival_1', 0), (2, 'server-b', 'Overmap', 0), (8, 'server-c', 'DeepDesert_1', 0),
  (20, null, 'PolarCap_1', 0), (31, null, 'Survival_1', 1);

create table dune.resourcefield_state (field_id bigint not null, map text not null, dimension_index int not null,
  spawn_time double precision not null, value_remaining bigint not null, primary key (field_id, map, dimension_index));
insert into dune.resourcefield_state
  select id, map, copy, 1000 + id, 50 * id
  from (values ('DeepDesert', 0, 5), ('DeepDesert', 1, 7), ('DeepDesert', 2, 2), ('HaggaBasin', 0, 3), ('HaggaBasin', 1, 2),
               ('HaggaBasin', 3, 4), ('HaggaBasin', -1, 1), ('PolarCap_1', 1, 3), ('Old|Map', 1, 2)) v(map, copy, n),
       generate_series(1, n) id;

create table dune.actor_spawners (id bigint generated always as identity primary key, name text, map text, dimension_index int);
insert into dune.actor_spawners (name, map, dimension_index)
  select 'spawner-' || id, map, copy
  from (values ('DeepDesert', 0, 3), ('DeepDesert', 1, 6), ('HaggaBasin', 1, 2), ('HaggaBasin', 3, 2)) v(map, copy, n),
       generate_series(1, n) id;

create table dune.actors (id bigint primary key, class text, map text, partition_id bigint, dimension_index int not null);
insert into dune.actors
  select base + id, 'Invented_C', map, null, copy
  from (values (100, 'DeepDesert', 0, 4), (200, 'DeepDesert', 1, 9), (300, 'HaggaBasin', 3, 5), (400, 'HaggaBasin', 1, 6)) v(base, map, copy, n),
       generate_series(1, n) id;
insert into dune.actors values (900, 'Invented_C', null, null, 0);
create table dune.vehicles (id bigint primary key references dune.actors on delete cascade);
insert into dune.vehicles values (101), (201), (202), (401);
create table dune.buildings (id bigint primary key references dune.actors on delete cascade);
insert into dune.buildings values (203), (301);
create table dune.totems (id bigint primary key references dune.actors on delete cascade);
insert into dune.totems values (302);
create table dune.placeables (id bigint primary key references dune.actors on delete cascade);
insert into dune.placeables values (204), (205), (206);
create table dune.encrypted_player_state (account_id bigint primary key, character_name text, player_pawn_id bigint,
  player_controller_id bigint, player_state_id bigint, server_id text, previous_server_partition_id bigint,
  return_dimension_index int, home_dimension_index int);
insert into dune.encrypted_player_state values (77001, 'InventedPerson', 207, 208, 209, null, null, 1, 3);
-- The part of the game's view that tells who is online or has just left.
create table dune.player_state (player_pawn_id bigint, server_id text, previous_server_partition_id bigint,
  online_status text, reconnect_grace_period_end timestamp, last_avatar_activity timestamptz);

-- The repository's own restore reads these two.
create function dune.decrypt_user_data(bytea) returns text language sql immutable as $$ select null::text $$;
create table dune.encrypted_accounts (id bigint primary key, "user" text, platform_id text, platform_name text, encrypted_funcom_id bytea);

create table dune.map_names (map_name_id smallint primary key, map_name text);
insert into dune.map_names values (1, 'HaggaBasin'), (2, 'DeepDesert');
create table dune.markers (marker_hash_id int, map_name_id smallint, dimension_index int, marker_type text);
insert into dune.markers select id, 2, 1, 'Home' from generate_series(1, 4) id;
insert into dune.markers values (9, 2, 0, 'Home'), (10, 1, -1, 'Shared');
create table dune.player_respawn_locations (id int primary key, character_id bigint, map text, dimension int);
insert into dune.player_respawn_locations values (1, 77001, 'DeepDesert', 1), (2, 77001, 'HaggaBasin', 3);
create table dune.travel_return_info (player_id bigint primary key, map text, dimension int);
insert into dune.travel_return_info values (77001, 'DeepDesert', 1);
create table dune.game_events (event_id int primary key, map text, dimension_index int);
insert into dune.game_events values (1, 'DeepDesert', 1), (2, 'HaggaBasin', 3);
-- Comes last in a backup. A file that is cut off is damaged here, where only
-- reading the whole backup sees it and counting the rows that matter does not.
create table dune.zone_notes (id int primary key, note text);
insert into dune.zone_notes select n, 'note ' || n from generate_series(1, 200) n;
SQL
}

fail() {
  echo "FAIL ($transport): $case_name: $1" >&2
  echo "--- output" >&2
  cat "$state/out" >&2 || true
  exit 1
}

deleted_copies="((map = 'DeepDesert' and dimension_index in (1, 2)) or (map = 'HaggaBasin' and dimension_index = 3) or (map = 'PolarCap_1' and dimension_index = 1))"
left_fields() { db "select count(*) from dune.resourcefield_state where $deleted_copies;"; }
fields_mark() { db "select count(*) || ' ' || md5(coalesce(string_agg(f::text, ',' order by f::text), '')) from dune.resourcefield_state f;"; }

# Every table except the fields and the list of copies, and the fields that no
# run may touch. Tables are taken from the database, so a new one is included.
kept_mark() {
  local table sql="select f::text as line from dune.resourcefield_state f where not $deleted_copies"
  while IFS= read -r table; do
    sql="$sql union all select '$table' || t::text from dune.$table t"
  done < <(db "select relname from pg_class where relnamespace = 'dune'::regnamespace and relkind = 'r'
    and relname not in ('resourcefield_state', 'world_partition') order by 1;")
  db "select count(*) || ' ' || md5(string_agg(line, ',' order by line)) from ($sql) lines;"
}

# run <expected exit code> <arguments...>
run() {
  local expected="$1" status=0 before after
  shift
  before="$(kept_mark)"
  (
    cd "$work"
    PATH="$bin:$PATH" timeout 120 runtime/scripts/db.sh leftovers "$@" </dev/null
  ) > "$state/out" 2>&1 || status=$?
  after="$(kept_mark)"
  [ "$before" = "$after" ] || fail "a row that has to stay was changed"
  [ "$status" = "$expected" ] || fail "exit code $status instead of $expected"
}

says() { tr -s ' ' < "$state/out" | grep -Fq -- "$1" || fail "does not say: $1"; }
says_not() { ! tr -s ' ' < "$state/out" | grep -Fq -- "$1" || fail "should not say: $1"; }
characters_first() {
  tr -s ' ' < "$state/out" | grep 'kept, may belong to players' | head -n 2 | paste -sd '|' \
    | grep -q 'players 1 character|.*character data records' || fail "characters are not the first of the player things"
}
backups() { find "$work/runtime/backups" -name '*.backup' 2>/dev/null | wc -l | tr -d ' '; }

# A case that has to end in a refusal with every field still there.
refuses() {
  local reason="$1" before
  shift
  before="$(fields_mark)"
  run 1 "$@"
  says "$reason"
  says "Nothing was deleted."
  [ "$(fields_mark)" = "$before" ] || fail "fields changed although it refused"
}

begin() {
  case_name="$1"
  fresh_database
}

# Makes the delete of 16 fields take two seconds.
slow_delete="create function dune.slow() returns trigger language plpgsql as
    \$\$ begin perform pg_sleep(0.125); return old; end \$\$;
  create trigger slow before delete on dune.resourcefield_state for each row execute function dune.slow();"

export SHIM_REAL_DOCKER="$real_docker" SHIM_CONTAINER="$container" SHIM_STATE="$state"
export POSTGRES_PORT="$port"

for transport in tcp exec; do
  export DUNE_PSQL_TRANSPORT="$transport"

  begin "shows and changes nothing"
  before="$(fields_mark)"
  run 0
  [ "$(fields_mark)" = "$before" ] || fail "fields changed"
  [ "$(backups)" = "0" ] || fail "made a backup"
  if grep -q ' psql ' "$state/docker.log"; then used="exec"; else used="tcp"; fi
  [ "$used" = "$transport" ] || fail "used $used"
  says "Deep Desert (still exists: copy 0)"
  says "Copy 1 was deleted. Left behind:"
  says "can be cleaned 7 spice and flour sand fields"
  says "kept 6 spawn points"
  says "kept, may belong to players 2 vehicles"
  says "kept, may belong to players 1 building"
  says "kept, may belong to players 3 placed objects (containers included)"
  says "kept, may belong to players 1 character"
  says "kept, may belong to players 2 character data records (belong to a character)"
  characters_first
  says "kept, may belong to players 3 other things"
  says "kept, may belong to players 4 map markers (home markers included)"
  says "Hagga Basin (still exists: copy 0, copy 1)"
  says "Copy 3 was deleted. Left behind:"
  says "Polar Sink (still exists: copy 0)"
  says "Fields that can be cleaned: 16. Nothing was changed."
  says "Old?Map, copy 1, spice and flour sand fields: 2"
  says "HaggaBasin, copy -1, spice and flour sand fields: 1"
  says_not "Copy 0 was deleted"
  says_not "no name"
  says_not "InventedPerson"
  says_not "77001"
  if [ "$transport" = "exec" ]; then
    echo "=== What dune db leftovers shows (throw-away database)"
    cat "$state/out"
  fi

  begin "a stopped copy is not listed"
  db "delete from dune.resourcefield_state where map = 'HaggaBasin' and dimension_index = 3;
      delete from dune.actor_spawners where map = 'HaggaBasin' and dimension_index = 3;
      delete from dune.actors where map = 'HaggaBasin' and dimension_index = 3;"
  run 0
  says_not "Hagga Basin"

  begin "asks for --yes when nobody can answer"
  refuses "Add --yes" --apply

  begin "applies, and the backup brings the fields back"
  before="$(fields_mark)"
  run 0 --apply --yes
  says "Deleted 16 spice and flour sand fields of deleted copies."
  [ "$(left_fields)" = "0" ] || fail "fields were left"
  [ "$(backups)" = "1" ] || fail "no backup"
  grep -rq '^backup_origin: restore-safety$' "$work/runtime/backups" || fail "the backup is not marked as a safety backup"
  if [ "$transport" = "exec" ]; then
    echo "=== What dune db leftovers --apply --yes says (throw-away database)"
    cat "$state/out"
  fi
  db "drop database if exists restored with (force);" postgres 2>/dev/null
  db "create database restored;" postgres
  "$real_docker" cp "$(find "$work/runtime/backups" -name '*.backup')" "$container:/tmp/restore.backup" >/dev/null
  "$real_docker" exec "$container" pg_restore -U postgres -d restored --exit-on-error /tmp/restore.backup
  restored="$(db "select count(*) || ' ' || md5(coalesce(string_agg(f::text, ',' order by f::text), '')) from dune.resourcefield_state f;" restored)"
  [ "$restored" = "$before" ] || fail "the backup does not hold the fields as they were"
  # The repository's own restore, on the same backup.
  (
    cd "$work"
    DUNE_DB_ASSUME_YES=1 DUNE_DB_SKIP_RESTART=1 PATH="$bin:$PATH" timeout 120 \
      runtime/scripts/db.sh restore "$(find runtime/backups -name '*.backup')" --no-safety-backup </dev/null
  ) > "$state/out" 2>&1 || fail "dune db restore failed"
  [ "$(fields_mark)" = "$before" ] || fail "dune db restore did not bring the fields back"
  run 0 --apply --yes
  says "Deleted 16 spice and flour sand fields"
  # Another time there is nothing to do, and no backup is made for it.
  after="$(fields_mark)"
  run 0 --apply --yes
  says "There is nothing to clean."
  [ "$(fields_mark)" = "$after" ] || fail "a run with nothing to do changed fields"
  [ "$(backups)" = "2" ] || fail "a run with nothing to do made a backup"

  begin "one field is one field"
  db "delete from dune.resourcefield_state where $deleted_copies and not (map = 'DeepDesert' and dimension_index = 1 and field_id = 1);"
  run 0 --apply --yes
  says "can be cleaned 1 spice or flour sand field"
  says "Deleted 1 spice or flour sand field of deleted copies."

  begin "nothing was found is not said about what was not read"
  db "delete from dune.resourcefield_state where $deleted_copies; delete from dune.actor_spawners; delete from dune.markers;
      alter table dune.actors rename dimension_index to copy_number;"
  run 0
  says "Player things were not read"
  says_not "No deleted copy left anything behind."

  for signal in INT TERM; do
    begin "$signal during the delete"
    before="$(kept_mark)"
    # Like Ctrl-C in a terminal: the whole process group gets the signal, while
    # the database is deleting. A background job of bash would ignore INT.
    (
      cd "$work"
      export SHIM_SQL_AFTER_BACKUP="$slow_delete"
      PATH="$bin:$PATH" python3 - "$signal" "$real_docker" "$container" <<'PY'
import os, signal, subprocess, sys, time

name, docker, container = sys.argv[1:]
run = subprocess.Popen(["runtime/scripts/db.sh", "leftovers", "--apply", "--yes"],
                       stdin=subprocess.DEVNULL, start_new_session=True)
busy = "select count(*) from pg_stat_activity where state = 'active' and query like '%$leftovers$%' and pid <> pg_backend_pid()"
for _ in range(200):
    found = subprocess.run([docker, "exec", container, "psql", "-At", "-U", "postgres", "-d", "dune", "-c", busy],
                           capture_output=True, text=True).stdout.strip()
    if found not in ("", "0"):
        break
    time.sleep(0.1)
else:
    sys.exit("the delete was never seen")
os.killpg(run.pid, getattr(signal, "SIG" + name))
sys.exit(run.wait(timeout=60))
PY
    ) > "$state/out" 2>&1 || fail "it ended without a result"
    says "Deleted 16 spice and flour sand fields"
    [ "$(left_fields)" = "0" ] || fail "fields were left"
    [ "$(kept_mark)" = "$before" ] || fail "a row that has to stay was changed"
  done

  begin "two runs at once"
  before="$(kept_mark)"
  two_runs() {
    (
      cd "$work"
      export SHIM_TURN="$1" SHIM_SQL_AFTER_BACKUP="$2"
      PATH="$bin:$PATH" timeout 120 runtime/scripts/db.sh leftovers --apply --yes </dev/null
    ) > "$state/out.$1" 2>&1
  }
  first=0; second=0
  two_runs first "$slow_delete" & first_pid=$!
  for _ in $(seq 1 300); do [ ! -e "$state/copied.first" ] || break; sleep 0.1; done
  # Backups are named by the second.
  sleep 1.1
  two_runs second "" & second_pid=$!
  wait "$first_pid" || first=$?
  wait "$second_pid" || second=$?
  cat "$state/out.first" "$state/out.second" > "$state/out"
  [ "$first $second" = "0 0" ] || fail "exit codes $first and $second"
  [ "$(grep -c '^Deleted 16 ' "$state/out")" = "1" ] || fail "not exactly one run deleted"
  says "These fields are already gone"
  says "The backup stays: "
  says_not "does not hold them"
  [ "$(left_fields)" = "0" ] || fail "fields were left"
  [ "$(kept_mark)" = "$before" ] || fail "a row that has to stay was changed"

  begin "another run deletes between the list and the backup"
  before="$(kept_mark)"
  SHIM_OTHER_RUN_BEFORE_BACKUP=1 run 0 --apply --yes
  grep -q '^Deleted 16 ' "$state/out.other" || fail "the other run did not delete"
  says "These fields are already gone"
  says "This backup was made after they were deleted and does not hold them. To go back,"
  says "use the backup of the run that deleted them."
  says_not "The backup stays"
  says_not "Refused"
  [ "$(left_fields)" = "0" ] || fail "fields were left"
  [ "$(kept_mark)" = "$before" ] || fail "a row that has to stay was changed"

  begin "the same on a server with many fields that stay"
  db "insert into dune.resourcefield_state select id, 'DeepDesert', 0, 1, 1 from generate_series(1000, 1040) id;"
  SHIM_OTHER_RUN_BEFORE_BACKUP=1 run 0 --apply --yes
  says "This backup was made after they were deleted and does not hold them."
  says_not "The backup stays"

  begin "another run deletes right after the backup, which holds them"
  SHIM_SQL_AFTER_BACKUP="delete from dune.resourcefield_state where $deleted_copies;" run 0 --apply --yes
  says "These fields are already gone"
  says "The backup stays: "
  says_not "does not hold them"

  begin "a field disappears before the backup, and it holds too few"
  db "delete from dune.resourcefield_state where not $deleted_copies;"
  SHIM_SQL_BEFORE_BACKUP="delete from dune.resourcefield_state where map = 'DeepDesert' and dimension_index = 1 and field_id = 1;" \
    run 1 --apply --yes
  says "the fields are not the ones that were shown"
  says_not "does not hold"
  [ "$(left_fields)" = "15" ] || fail "deleted fields that were not shown"

  begin "a delete that takes too long"
  SHIM_SQL_AFTER_BACKUP="create function dune.very_slow() returns trigger language plpgsql as
      \$\$ begin perform pg_sleep(0.5); return old; end \$\$;
    create trigger very_slow before delete on dune.resourcefield_state for each row execute function dune.very_slow();" \
    refuses "the delete took longer than 4 seconds, and the database undid it" --apply --yes

  begin "only one map, only one copy"
  run 0 --apply --yes --map DeepDesert_1 --copy 2
  says "Deleted 2 spice and flour sand fields"
  [ "$(left_fields)" = "14" ] || fail "deleted outside the chosen copy"
  run 0 --apply --yes --map HaggaBasin
  says "Deleted 4 spice and flour sand fields"
  [ "$(left_fields)" = "10" ] || fail "deleted outside the chosen map"

  begin "a copy that was added again keeps its fields"
  db "insert into dune.world_partition (partition_id, map, dimension_index) values (40, 'DeepDesert_1', 1);"
  run 0 --apply --yes
  says "Deleted 9 spice and flour sand fields"
  [ "$(left_fields)" = "7" ] || fail "touched the copy that exists again"

  begin "a copy is added while the backup runs"
  SHIM_SQL_AFTER_BACKUP="insert into dune.world_partition (partition_id, map, dimension_index) values (40, 'DeepDesert_1', 1);" \
    refuses "a map copy was added or removed" --apply --yes

  begin "the only chosen copy is added again while the backup runs"
  SHIM_SQL_AFTER_BACKUP="insert into dune.world_partition (partition_id, map, dimension_index) values (40, 'DeepDesert_1', 1);" \
    refuses "a map copy was added or removed" --apply --yes --map DeepDesert_1 --copy 1

  begin "nobody can add a copy during the delete"
  SHIM_SQL_AFTER_BACKUP="create function dune.is_locked() returns trigger language plpgsql as
      \$\$ begin if not exists (select 1 from pg_locks where pid = pg_backend_pid() and granted
        and relation = 'dune.world_partition'::regclass and mode = 'ShareRowExclusiveLock')
        then raise exception 'the list of copies is not locked'; end if; return old; end \$\$;
    create trigger is_locked before delete on dune.resourcefield_state for each row execute function dune.is_locked();" \
    run 0 --apply --yes

  begin "a field disappears while the backup runs"
  SHIM_SQL_AFTER_BACKUP="delete from dune.resourcefield_state where map = 'DeepDesert' and dimension_index = 1 and field_id = 1;" \
    run 1 --apply --yes
  says "the fields are not the ones that were shown"
  [ "$(left_fields)" = "15" ] || fail "deleted fields that were not shown"

  begin "one field is swapped for another, the count stays"
  SHIM_SQL_AFTER_BACKUP="update dune.resourcefield_state set field_id = 99 where map = 'DeepDesert' and dimension_index = 1 and field_id = 1;" \
    run 1 --apply --yes
  says "the fields are not the ones that were shown"
  [ "$(left_fields)" = "16" ] || fail "deleted fields that were not shown"

  begin "an error in the middle of the delete"
  SHIM_SQL_AFTER_BACKUP="create function dune.stop_it() returns trigger language plpgsql as
      \$\$ begin if old.field_id = 3 then raise exception 'invented failure'; end if; return old; end \$\$;
    create trigger stop_it before delete on dune.resourcefield_state for each row execute function dune.stop_it();" \
    refuses "the database reported an error" --apply --yes

  begin "the database deletes fewer rows than shown"
  SHIM_SQL_AFTER_BACKUP="create function dune.skip_it() returns trigger language plpgsql as
      \$\$ begin if old.field_id = 3 then return null; end if; return old; end \$\$;
    create trigger skip_it before delete on dune.resourcefield_state for each row execute function dune.skip_it();" \
    refuses "something else than what was shown" --apply --yes

  begin "the connection is lost in the middle"
  before="$(fields_mark)"
  SHIM_SQL_AFTER_BACKUP="create function dune.cut_it() returns trigger language plpgsql as
      \$\$ begin perform pg_terminate_backend(pg_backend_pid()); return old; end \$\$;
    create trigger cut_it before delete on dune.resourcefield_state for each row execute function dune.cut_it();" \
    run 1 --apply --yes
  says "it is not certain whether the fields were deleted"
  says_not "Nothing was deleted."
  [ "$(fields_mark)" = "$before" ] || fail "fields changed"

  begin "a server that starts holds the list of copies"
  SHIM_LOCK_AFTER_BACKUP="share row exclusive" refuses "the database was busy" --apply --yes
  begin "the list cannot even be read after the backup"
  SHIM_LOCK_AFTER_BACKUP="access exclusive" \
    refuses "could not be read again after the backup. It may be busy. Try again in a minute." --apply --yes

  begin "the backup fails"
  SHIM_BACKUP=fail refuses "the database backup failed" --apply --yes
  begin "the backup is cut off"
  SHIM_BACKUP="cut" refuses "cannot be read back" --apply --yes
  begin "the backup does not hold the fields"
  SHIM_BACKUP=without-fields refuses "does not hold the fields" --apply --yes
  begin "the backup holds only fields that stay"
  db "insert into dune.resourcefield_state select id, 'DeepDesert', 0, 1, 1 from generate_series(1000, 1040) id;
      create table dune.aside as select * from dune.resourcefield_state where map = 'HaggaBasin' and dimension_index = 3;"
  SHIM_SQL_BEFORE_BACKUP="delete from dune.resourcefield_state where map = 'HaggaBasin' and dimension_index = 3;" \
    SHIM_SQL_AFTER_BACKUP="insert into dune.resourcefield_state select * from dune.aside;" \
    refuses "does not hold the fields" --apply --yes

  begin "the list of copies is empty"
  db "delete from dune.world_partition;"
  refuses "the list of map copies is empty" --apply --yes
  refuses "the list of map copies is empty"
  begin "the list of copies is gone"
  db "drop table dune.world_partition;"
  refuses "the list of map copies (dune.world_partition) is missing" --apply --yes
  begin "map names cannot be translated"
  db "drop function dune.upgrade_map_name(text);"
  refuses "needed to match map names" --apply --yes

  begin "a server that belongs to no copy still runs"
  SHIM_SERVERS="dune-server-survival-1 dune-server-deepdesert-1-33" \
    refuses "still runs: dune-server-deepdesert-1-33" --apply --yes
  [ "$(backups)" = "0" ] || fail "made a backup before it refused"
  begin "such a server is started while the backup runs"
  SHIM_SERVERS_LATER="dune-server-deepdesert-1-33" \
    refuses "still runs: dune-server-deepdesert-1-33" --apply --yes
  begin "servers of existing copies run"
  SHIM_SERVERS="dune-server-survival-1 dune-server-overmap dune-server-survival-1-31 dune-server-deepdesert-1-8 dune-server-story-1-50" \
    run 0 --apply --yes
  says "Deleted 16 spice and flour sand fields"
  begin "docker does not answer"
  SHIM_PS=fail refuses "Docker did not answer" --apply --yes

  begin "a restore is running"
  : > "$work/runtime/generated/db-restore-maintenance"
  refuses "a database restore is running" --apply --yes

  begin "no right to delete"
  db "revoke delete on dune.resourcefield_state from dune;"
  refuses "may not delete fields" --apply --yes
  begin "no right to read"
  db "revoke select on dune.resourcefield_state from dune;"
  refuses "the game database could not be read" --apply --yes
  begin "the database cannot be reached"
  before="$(fields_mark)"
  if [ "$transport" = "tcp" ]; then
    POSTGRES_PORT=1 refuses "the game database could not be read" --apply --yes
  else
    SHIM_EXEC=fail refuses "the game database could not be read" --apply --yes
  fi

  begin "deleting a field would reach other data"
  db "create table dune.field_loot (field_id bigint, map text, dimension_index int,
        foreign key (field_id, map, dimension_index) references dune.resourcefield_state on delete cascade);
      insert into dune.field_loot values (1, 'DeepDesert', 1);"
  refuses "can change other data too" --apply --yes

  begin "an older database, with fewer tables"
  db "drop table dune.markers; drop table dune.map_names; drop table dune.actor_spawners; drop table dune.vehicles;
      drop table dune.encrypted_player_state; alter table dune.resourcefield_state add field_kind_id int;"
  run 0 --apply --yes
  says "Spawn points were not read"
  says "Map markers were not read"
  says "Deleted 16 spice and flour sand fields"
  begin "a newer database, with other names"
  db "alter table dune.resourcefield_state rename dimension_index to copy_number;
      alter table dune.resourcefield_state add dimension_index_old int;"
  case_name="a newer database, with other names"
  status=0
  (cd "$work" && PATH="$bin:$PATH" runtime/scripts/db.sh leftovers --apply --yes </dev/null) > "$state/out" 2>&1 || status=$?
  [ "$status" = "1" ] || fail "exit code $status"
  says "Fields were not read"
  says "Refused: the fields could not be read, so it is not known whether there is something to clean."
  says "Nothing was deleted."
  says_not "There is nothing to clean."
  (cd "$work" && PATH="$bin:$PATH" runtime/scripts/db.sh leftovers </dev/null) > "$state/out" 2>&1 || fail "only looking failed"
  says "The fields could not be read, so it is not known whether there is something to clean. Nothing was changed."
  says_not "There is nothing to clean."
  [ "$(db "select count(*) from dune.resourcefield_state;")" = "29" ] || fail "fields changed"

  begin "wrong arguments"
  run 2 --map "x'; delete from dune.actors; --"
  run 2 --map DeepDesert_1 --copy -1
  run 2 --copy 1
  run 2 --map DeepDesrt_1
  says "This server has no map called DeepDesrt_1."
  run 2 --delete-everything
  run 0 --help
done

# --- removing a copy asks, makes a backup, and looks again --------------------

# The real deepdesert.sh and sietches.sh, with the parts that start or stop
# servers replaced.
transport="exec"
export DUNE_PSQL_TRANSPORT=exec
for script in restart-director.sh start-director.sh start-server-overmap.sh \
  publish-sietch-overrides.sh publish-deepdesert-state.sh; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$work/runtime/scripts/$script"
  chmod +x "$work/runtime/scripts/$script"
done
# As in the real ones, a started server registers its copy and a stopped one
# lets go of it. Otherwise sietches.sh waits 90 seconds for the new server.
# TEST_REFUSE: the script that refuses, or the script and one partition.
cp "$work/runtime/scripts/despawn-server.sh" "$work/runtime/scripts/despawn-real.sh"
for script in "spawn-server.sh|'started-\$1'" "despawn-server.sh|null"; do
  printf '#!/usr/bin/env bash\n[[ "${TEST_REFUSE:-}" != "$(basename "$0")" && "${TEST_REFUSE:-}" != "$(basename "$0") $1" ]] || { echo "recent gameplay was recorded" >&2; exit 1; }\ndocker exec dune-postgres psql -q -U postgres -d dune -c "update dune.world_partition set server_id = %s where partition_id = $1;"\n' \
    "${script#*|}" > "$work/runtime/scripts/${script%%|*}"
  chmod +x "$work/runtime/scripts/${script%%|*}"
done
# TEST_READY: a started server also says that it is ready.
cat >> "$work/runtime/scripts/spawn-server.sh" <<'READY'
[ -z "${TEST_READY:-}" ] || docker exec dune-postgres psql -q -U postgres -d dune \
  -c "insert into dune.farm_state values ('started-$1', 'farm-$1', null, 0, true, true) on conflict do nothing;"
READY
# TEST_KEEP_ASSIGNED: this partition still has its server after the stop.
sed -i '1a [ "${TEST_KEEP_ASSIGNED:-}" != "$1" ] || exit 0' "$work/runtime/scripts/despawn-server.sh"
# TEST_MODE_STUCK: the mode cannot be changed.
cat > "$work/runtime/scripts/map-modes.sh" <<'MODES'
#!/usr/bin/env bash
mode="$(sed -n 's/^DeepDesert_1 //p' "$SHIM_STATE/modes.log" 2>/dev/null | tail -n 1)"
mode="${mode:-${TEST_MAP_MODE:-dynamic}}"
case "$1" in
  mode) echo "$2 $mode" ;;
  is-always-on) [ "$mode" = "always-on" ] ;;
  set) [ -z "${TEST_MODE_STUCK:-}" ] || exit 1; echo "$2 $3" >> "$SHIM_STATE/modes.log" ;;
esac
MODES
chmod +x "$work/runtime/scripts/map-modes.sh"
export DUNE_DEEPDESERT_OVERRIDE_FILE="$work/runtime/generated/director-deepdesert-dual.ini"

deepdesert="runtime/scripts/deepdesert.sh"
sietches="runtime/scripts/sietches.sh"

# Everything a removal could change: the whole database and the saved settings.
whole_mark() {
  kept_mark
  fields_mark
  db "select md5(string_agg(w::text, ',' order by w::text)) from dune.world_partition w;"
  (cd "$work/runtime/generated" && find . -type f ! -name '*.log' ! -name '*.lock' -exec md5sum {} + | sort)
}
copies_of() { db "select coalesce(string_agg(dimension_index::text, ' ' order by dimension_index), '') from dune.world_partition where map = '$1';"; }
saved_number() {
  python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["maps"][sys.argv[2]].get("active_dimensions"))' \
    "$work/runtime/generated/sietch-config.json" "$1"
}
chosen() {
  python3 - "$work/runtime/generated/sietch-config.json" "$1" <<'PY'
import json, sys
entry = json.load(open(sys.argv[1]))["maps"][sys.argv[2]]
number = entry.get("active_dimensions")
print(entry.get("active_dimensions_explicit") is True and entry.get("active_dimensions_confirmed") == number)
PY
}
# As when a person has confirmed the number, and with it the removal of every
# copy that is beyond it at this moment.
save_number() {
  printf '{"maps": {"%s": {"active_dimensions": %s, "active_dimensions_explicit": true, "active_dimensions_confirmed": %s,
    "active_dimensions_confirmed_partitions": [%s]}}, "partitions": {}}\n' "$1" "$2" "$2" \
    "$(db "select string_agg(partition_id::text, ', ') from (select partition_id from dune.world_partition
      where map = '$1' order by dimension_index, partition_id offset $2) beyond;")" > "$work/runtime/generated/sietch-config.json"
}
# As the releases before this change saved it, whoever or whatever did it.
save_number_as_before() {
  printf '{"maps": {"%s": {"active_dimensions": %s, "active_dimensions_explicit": true}}, "partitions": {}}\n' "$1" "$2" \
    > "$work/runtime/generated/sietch-config.json"
}
second_deep_desert() {
  db "insert into dune.world_partition (partition_id, map, dimension_index) values (40, 'DeepDesert_1', 1);"
}
third_deep_desert() {
  second_deep_desert
  db "insert into dune.world_partition (partition_id, map, dimension_index) values (41, 'DeepDesert_1', 2);"
}
empty_second_deep_desert() {
  second_deep_desert
  db "delete from dune.resourcefield_state where map = 'DeepDesert' and dimension_index = 1;
      delete from dune.actor_spawners where map = 'DeepDesert' and dimension_index = 1;
      delete from dune.markers where map_name_id = 2 and dimension_index = 1;
      delete from dune.actors where map = 'DeepDesert' and dimension_index = 1;"
}

# by_hand <expected exit code> <command...>   nobody can be asked
by_hand() {
  local expected="$1" status=0
  shift
  (cd "$work" && PATH="$bin:$PATH" timeout 120 "$@" </dev/null) > "$state/out" 2>&1 || status=$?
  [ "$status" = "$expected" ] || fail "exit code $status instead of $expected"
}
# on_terminal <expected exit code> <answers> <command...>
# A real terminal. One letter for each question, - is only the Enter key.
on_terminal() {
  local expected="$1" answers="$2" status=0
  shift 2
  (
    cd "$work"
    PATH="$bin:$PATH" python3 - "$answers" "$@" <<'PY'
import os, pty, select, signal, sys, time

answers, command = list(sys.argv[1]), sys.argv[2:]
child, terminal = pty.fork()
if child == 0:
    os.execvp(command[0], command)
seen, asked, end, unexpected = b"", 0, time.time() + 120, False
while time.time() < end and not unexpected:
    if not select.select([terminal], [], [], 1)[0]:
        continue
    try:
        data = os.read(terminal, 65536)
    except OSError:
        break
    if not data:
        break
    seen += data
    while seen.count(b"[y/N]: ") > asked and not unexpected:
        asked += 1
        if answers:
            os.write(terminal, answers.pop(0).replace("-", "").encode() + b"\n")
        else:
            unexpected = True
if unexpected or time.time() >= end:
    os.kill(child, signal.SIGKILL)
result = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
sys.stdout.buffer.write(seen.replace(b"\r\n", b"\n"))
print(f"\nquestions asked: {asked}, answers left: {len(answers)}")
sys.exit(98 if unexpected or answers else result)
PY
  ) > "$state/out" 2>&1 || status=$?
  [ "$status" = "$expected" ] || fail "exit code $status instead of $expected"
}

# stays <reason> <how...>   it ends with 1, says why, and nothing has changed
stays() {
  local reason="$1" before
  shift
  before="$(whole_mark)"
  "$@"
  says "$reason"
  says "Nothing was removed."
  [ "$(whole_mark)" = "$before" ] || fail "something changed although it stopped"
}
# A start after a stopped removal must not remove the copies after all.
next_start_removes_nothing() {
  local map="$1" before
  before="$(copies_of "$map")"
  by_hand 0 "$sietches" reconcile "$map" --unattended
  [ "$(copies_of "$map")" = "$before" ] || fail "the next start removed a copy"
  says_not "Unattended removal"
}
only_the_copy_is_gone() {
  [ "$(kept_mark | cut -d' ' -f1)" = "$kept_rows" ] || fail "the removal deleted more than the copy"
}
begin_removal() {
  begin "$1"
  kept_rows="$(kept_mark | cut -d' ' -f1)"
}
everything="1 character, 2 character data records (belong to a character), 1 building, 4 map markers (home markers included), 3 placed objects (containers included), 2 vehicles"

layout_of_two() {
  printf '; ManagedThirdRole=pve\n\n[DeepDesert_1]\nNumExtraServers=1\nMinServers=0\n' > "$DUNE_DEEPDESERT_OVERRIDE_FILE"
}
# players_in <map> <copy> <number>   on a running server
players_in() {
  db "update dune.world_partition set server_id = 'server-p' where map = '$1' and dimension_index = $2;
      insert into dune.farm_state values ('server-p', 'farm-p', '$1', $3, true, true);"
}
# The repository's own restore of the only backup there is.
restore_it() {
  by_hand "${1:-0}" env DUNE_DB_ASSUME_YES=1 DUNE_DB_SKIP_RESTART="${2:-1}" \
    runtime/scripts/db.sh restore "$(find "$work/runtime/backups" -name '*.backup')" --no-safety-backup
}

begin_removal "nobody can be asked: --yes and --force are not enough"
second_deep_desert
stays "--yes and --force do not count" by_hand 1 "$deepdesert" layout set 1 --yes --force
says "Deep Desert copy 1 (the game counts from 0) holds things that may belong to players: $everything."
says "To remove it all the same: dune deepdesert layout set 1 --yes --force --abandon-player-things=1:13"
says "In the Console: reload the page and save again."
says_not "InventedPerson"
[ "$(backups)" = "0" ] || fail "made a backup"
stays "dune deepdesert dual disable --force --yes --abandon-player-things=1:13" by_hand 1 "$deepdesert" dual disable --yes --force

begin_removal "the value that was shown confirms it"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="create table dune.seen as select count(*) as n from dune.world_partition where map = 'DeepDesert_1';" \
  by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "Making a database backup first..."
says "Backup made and checked: "
says "To go back later, restore the backup."
says "dune db restore "
says "Deep Desert copy 1 left this in the database: 7 spice and flour sand fields, 6 spawn points, 13 things that may belong to players."
says "To see what is left (changes nothing): dune db leftovers --map DeepDesert_1 --copy 1"
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"
[ "$(backups)" = "1" ] || fail "$(backups) backups"
[ "$(db "select n from dune.seen;")" = "2" ] || fail "the backup came after the removal"
db "drop table dune.seen;"
only_the_copy_is_gone
echo "=== What removing a Deep Desert says (throw-away database)"
cat "$state/out"

begin_removal "the same when the dual layout is turned off"
second_deep_desert
by_hand 0 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
says "Backup made and checked: "
says "Deep Desert copy 1 left this in the database: 7 spice and flour sand fields"
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"
only_the_copy_is_gone

begin "what does not confirm it"
second_deep_desert
for value in 1:12 2:13 0:13 1:unread; do
  stays "This is not what was confirmed before ($value)." by_hand 1 "$deepdesert" layout set 1 --yes --force "--abandon-player-things=$value"
done
for value in "" 13 "1:13," "1:13;x" 1:-1 yes; do
  by_hand 2 "$deepdesert" layout set 1 --yes --force "--abandon-player-things=$value"
  by_hand 2 "$sietches" set-active Survival_1 1 "--abandon-player-things=$value"
done
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "a copy was removed"
by_hand 2 "$deepdesert" layout set 1 --yes --force --unattended
by_hand 2 "$deepdesert" dual disable --yes --force --unattended
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "--unattended removed a copy"

begin "fewer things than confirmed are fine"
second_deep_desert
by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:20,2:5
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"

begin "a smaller layout that also names the role of the one that stays"
TEST_READY=1 by_hand 0 "$deepdesert" layout set 2 --yes --force
kept_rows="$(kept_mark | cut -d' ' -f1)"
stays "To remove it all the same: dune deepdesert layout set 1 --single-role pvp --yes --force --abandon-player-things=1:13" \
  by_hand 1 "$deepdesert" layout set 1 --single-role pvp --from-count 2 --yes --force
by_hand 1 "$deepdesert" layout set 1 --single-role pvp --from-count 3 --yes --force --abandon-player-things=1:13
says "The Deep Desert layout changed or needs repair."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "a copy was removed"
by_hand 0 "$deepdesert" layout set 1 --single-role pvp --from-count 2 --yes --force --abandon-player-things=1:13
says "Backup made and checked: "
says "saved as PVP."
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"
[ "$(backups)" = "1" ] || fail "made $(backups) backups"
only_the_copy_is_gone

begin_removal "a person is asked"
second_deep_desert
stays "Cancelled. Nothing was removed." on_terminal 1 n "$deepdesert" layout set 1 --yes --force
says "questions asked: 1"
stays "Cancelled. Nothing was removed." on_terminal 1 - "$deepdesert" layout set 1 --yes --force
stays "Cancelled. Nothing was removed." on_terminal 1 yn "$deepdesert" layout set 1 --force
stays "Cancelled. Nothing was removed." on_terminal 1 n "$deepdesert" dual disable --yes --force
[ "$(backups)" = "0" ] || fail "made a backup"
on_terminal 0 yy "$deepdesert" layout set 1 --force
says "Players can no longer reach these things. Remove it all the same?"
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"
only_the_copy_is_gone

begin "nothing to lose: no second question"
empty_second_deep_desert
on_terminal 0 y "$deepdesert" layout set 1 --force
says "Deep Desert copy 1 (the game counts from 0) holds nothing that may belong to players."
says "Deep Desert copy 1 left nothing in the database."
says_not "dune db leftovers"
[ "$(backups)" = "1" ] || fail "$(backups) backups"
begin "nothing to lose: no option is needed"
empty_second_deep_desert
by_hand 0 "$deepdesert" layout set 1 --yes --force
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"

add_thing="insert into dune.actors values (250, 'Invented_C', 'DeepDesert', null, 1);"
begin "something appears between the look and the removal"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="$add_thing" by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "1 thing that may belong to players appeared in Deep Desert copy 1 since the list was shown."
says "1 other thing"
says "Nothing was removed."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
begin "one thing goes and another one comes"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="$add_thing delete from dune.actors where id = 203;" \
  on_terminal 1 y "$deepdesert" layout set 1 --yes --force
says "1 thing that may belong to players appeared"
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
begin "a marker appears"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="insert into dune.markers values (77, 2, 1, 'Home');" \
  by_hand 1 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
says "1 thing that may belong to players appeared"
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
begin "something goes in between"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="delete from dune.actors where id = 203;" \
  by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"
begin "another copy is added in between"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="insert into dune.world_partition (partition_id, map, dimension_index) values (41, 'DeepDesert_1', 2);" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "Deep Desert instance 3 was added in the meantime."
[ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "a copy was removed"
begin "another copy is added while the dual layout is turned off"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="insert into dune.world_partition (partition_id, map, dimension_index) values (41, 'DeepDesert_1', 2);" \
  by_hand 1 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
says "Refused: Deep Desert partition 41 was added in the meantime. Run the command again."
says "Nothing was removed."
[ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "a copy was removed"
player_joins="update dune.world_partition set server_id = 'server-x' where partition_id = 40;
  insert into dune.farm_state values ('server-x', 'farm-x', 'DeepDesert_1', 1, true, true);"
begin "a player joins while the number of instances is lowered"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="$player_joins" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "Refused: 1 player is online in the Deep Desert"
says "Nothing was removed."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
begin "a player joins while the dual layout is turned off"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="$player_joins" \
  by_hand 1 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
says "Refused: 1 player is online there since the question."
says "Nothing was removed."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"

for how in "fail|the database backup failed" "full|the database backup failed" "cut|cannot be read back" \
  "without-actors|does not hold everything that is in this copy"; do
  begin "no good backup, no removal: ${how%%|*}"
  third_deep_desert
  save_number Survival_1 2
  export SHIM_BACKUP="${how%%|*}"
  stays "${how#*|}" by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
  says "Check the free disk space, then run the command again."
  stays "${how#*|}" by_hand 1 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
  stays "${how#*|}" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
  unset SHIM_BACKUP
  if [ "${how%%|*}" = "full" ]; then
    says "no space left on device"
    [ -z "$(find "$work/runtime/backups" -type f)" ] || fail "a part of a backup was left"
  fi
  next_start_removes_nothing Survival_1
done

begin "the list of copies is empty in the backup"
second_deep_desert
SHIM_SQL_BEFORE_BACKUP="delete from dune.world_partition;" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "does not hold the list of map copies"
says "Nothing was removed."

begin_removal "several copies, and only one holds something"
third_deep_desert
stays "layout set 1 --yes --force --abandon-player-things=1:13" by_hand 1 "$deepdesert" layout set 1 --yes --force
says "Deep Desert copy 2 (the game counts from 0) holds nothing that may belong to players."
by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copies were not removed"
[ "$(backups)" = "1" ] || fail "$(backups) backups for one action"
only_the_copy_is_gone
begin "only the empty one goes"
third_deep_desert
by_hand 0 "$deepdesert" layout set 2 --yes --force
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "wrong copies: $(copies_of DeepDesert_1)"

begin "data that cannot be read is not nothing"
second_deep_desert
db "alter table dune.actors rename dimension_index to copy_number; delete from dune.markers;"
stays "--abandon-player-things=1:unread" by_hand 1 "$deepdesert" layout set 1 --yes --force
says "What players have in Deep Desert copy 1 (the game counts from 0) could not be read."
says_not "holds nothing"
stays "This is not what was confirmed before (1:13)." by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:unread
says "Deep Desert copy 1 left this in the database: 7 spice and flour sand fields, 6 spawn points. What may belong to players could not be read."
begin "a part that cannot be read is not nothing"
second_deep_desert
db "drop table dune.markers;"
stays "--abandon-player-things=1:unread" by_hand 1 "$deepdesert" layout set 1 --yes --force
says "2 vehicles. Not everything could be read."
by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:unread
says "9 things that may belong to players. Not everything could be read."
begin "the database does not know the maps"
second_deep_desert
db "drop function dune.upgrade_map_name(text);"
stays "--abandon-player-things=1:unread" by_hand 1 "$deepdesert" layout set 1 --yes --force
by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:unread
says "Could not read what is stored for the Deep Desert copies"
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"
begin "it can be read after all"
second_deep_desert
db "alter table dune.actors rename dimension_index to copy_number;"
SHIM_SQL_AFTER_BACKUP="alter table dune.actors rename copy_number to dimension_index;" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:unread
says "What players have in Deep Desert copy 1 can be read now."
says "holds things that may belong to players: $everything."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
begin "it cannot be read any more"
second_deep_desert
SHIM_SQL_AFTER_BACKUP="alter table dune.actors rename dimension_index to copy_number;" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "could not be read again after the backup"
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
begin "a table in parts"
second_deep_desert
db "alter table dune.actors rename to actors_rest;
    create table dune.actors (like dune.actors_rest) partition by list (map);
    alter table dune.actors owner to dune;
    alter table dune.actors attach partition dune.actors_rest default;"
by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"

begin_removal "a lower number of sietches"
save_number Survival_1 2
stays "dune sietches set-active Survival_1 1 --abandon-player-things=1:6" by_hand 1 "$sietches" set-active Survival_1 1
says "Hagga Basin copy 1 (the game counts from 0) holds things that may belong to players: 5 other things, 1 vehicle."
[ "$(saved_number Survival_1)" = "2" ] || fail "the saved number changed"
next_start_removes_nothing Survival_1
stays "Cancelled." on_terminal 1 n "$sietches" set-active survival_1 1
next_start_removes_nothing Survival_1
stays "set-active Survival_1 1 --defer-start --abandon" by_hand 1 "$sietches" set-active Survival_1 1 --defer-start
next_start_removes_nothing Survival_1
stays "dune sietches set-max Survival_1 1 --abandon" by_hand 1 "$sietches" set-max Survival_1 1
next_start_removes_nothing Survival_1
[ "$(backups)" = "0" ] || fail "made a backup"
by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"
[ "$(saved_number Survival_1)" = "1" ] || fail "the number was not saved"
[ "$(backups)" = "1" ] || fail "$(backups) backups"
says "Hagga Basin copy 1 left this in the database: 2 spice and flour sand fields, 2 spawn points, 6 things that may belong to players."
only_the_copy_is_gone

begin "a number that is only saved"
save_number Survival_1 2
by_hand 0 "$sietches" set-max Survival_1 1 --abandon-player-things=1:6
says "For now only the number is saved."
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch is already gone"
[ "$(saved_number Survival_1)" = "1" ] || fail "the number was not saved"
[ "$(backups)" = "0" ] || fail "made a backup"
stays "dune sietches reconcile Survival_1 --abandon-player-things=1:6" by_hand 1 "$sietches" reconcile Survival_1
stays "Cancelled." on_terminal 1 n "$sietches" reconcile Survival_1
on_terminal 0 y "$sietches" reconcile Survival_1
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"

begin "more copies, or other maps: nothing is asked"
save_number Survival_1 2
by_hand 0 "$sietches" set-max Survival_1 3
by_hand 0 "$sietches" set-active Survival_1 3
[ "$(copies_of Survival_1)" = "0 1 2" ] || fail "the sietch was not added"
by_hand 0 "$sietches" set-max PolarCap_1 1
says_not "may belong to players"
[ "$(backups)" = "0" ] || fail "made a backup"

survival_catalog() {
  printf '[{"id": 1, "map": "Survival_1", "dimension": 0}, {"id": 31, "map": "Survival_1", "dimension": 1}]\n' \
    > "$work/runtime/generated/partition-catalog.json"
}
begin "the database is down"
save_number Survival_1 2
survival_catalog
export SHIM_PS=fail SHIM_EXEC=fail
by_hand 0 "$sietches" set-active Survival_1 1
says "what players have in the other copies of Survival_1 cannot be shown. The number is saved, and no start removes a copy because of it."
says "To remove them, run this again when the database runs: dune sietches set-active Survival_1 1"
unset SHIM_PS SHIM_EXEC
[ "$(saved_number Survival_1)" = "1" ] || fail "the number was not saved"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
stays "--abandon-player-things=1:6" by_hand 1 "$sietches" set-active Survival_1 1
by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"
begin "the same command twice while the database is down"
save_number Survival_1 2
survival_catalog
export SHIM_PS=fail SHIM_EXEC=fail
by_hand 0 "$sietches" set-active Survival_1 1
by_hand 0 "$sietches" set-active Survival_1 1
says "what players have in the other copies of Survival_1 cannot be shown. The number is saved, and no start removes a copy because of it."
by_hand 0 "$sietches" set-max Survival_1 1
by_hand 0 "$sietches" set-active Survival_1 1 --defer-start
unset SHIM_PS SHIM_EXEC
[ "$(chosen Survival_1)" = "False" ] || fail "the number counts as chosen, and nobody was shown the list"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
stays "--abandon-player-things=1:6" by_hand 1 "$sietches" set-active Survival_1 1
by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(chosen Survival_1)" = "True" ] || fail "the number does not count as chosen after the list was confirmed"

begin "the same command twice for the Deep Desert while the database is down"
second_deep_desert
save_number DeepDesert_1 2
printf '[{"id": 8, "map": "DeepDesert_1", "dimension": 0}, {"id": 40, "map": "DeepDesert_1", "dimension": 1}]\n' \
  > "$work/runtime/generated/partition-catalog.json"
export SHIM_PS=fail SHIM_EXEC=fail
by_hand 0 "$sietches" set-active DeepDesert_1 1
by_hand 0 "$sietches" set-active DeepDesert_1 1
unset SHIM_PS SHIM_EXEC
next_start_removes_nothing DeepDesert_1
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the instance was removed"

for count in 1 2; do
  begin "a restored sietch, and the number $count is saved while the database is down"
  save_number Survival_1 3
  db "insert into dune.world_partition (partition_id, map, dimension_index) values (33, 'Survival_1', 2);"
  by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
  [ "$(copies_of Survival_1)" = "0" ] || fail "the sietches were not removed"
  restore_it
  survival_catalog
  python3 - "$work/runtime/generated/sietch-config.json" <<'PY'
import json, sys
from pathlib import Path
path = Path(sys.argv[1])
config = json.loads(path.read_text())
config["maps"]["Survival_1"]["max_dimensions"] = 3
path.write_text(json.dumps(config))
PY
  SHIM_PS=fail SHIM_EXEC=fail by_hand 0 "$sietches" set-active Survival_1 "$count"
  says "no start removes a copy because of it."
  next_start_removes_nothing Survival_1
  [ "$(copies_of Survival_1)" = "0 1 2" ] || fail "a restored sietch was removed: $(copies_of Survival_1)"
done

begin "the database comes up while the number is being saved"
save_number Survival_1 2
survival_catalog
SHIM_PS=until-saved by_hand 0 "$sietches" set-active Survival_1 1 --defer-start
[ "$(saved_number Survival_1)" = "1" ] || fail "the number was not saved"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"

begin "more sietches while the database is down: the next start adds them"
survival_catalog
export SHIM_PS=fail SHIM_EXEC=fail
by_hand 0 "$sietches" set-max Survival_1 3
by_hand 0 "$sietches" set-active Survival_1 3
unset SHIM_PS SHIM_EXEC
by_hand 0 "$sietches" reconcile Survival_1 --unattended
[ "$(copies_of Survival_1)" = "0 1 2" ] || fail "the sietch was not added"
begin "a number that was chosen before stays chosen"
save_number Survival_1 1
survival_catalog
SHIM_PS=fail SHIM_EXEC=fail by_hand 0 "$sietches" set-active Survival_1 2
says "will apply them on next start/reconcile"
[ "$(chosen Survival_1)" = "True" ] || fail "the number does not count as chosen any more"

begin "a lower maximum while the database is down"
save_number Survival_1 2
survival_catalog
SHIM_PS=fail SHIM_EXEC=fail by_hand 0 "$sietches" set-max Survival_1 1
says "no start removes a copy because of it."
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"

begin_removal "a server start is not asked, and writes one line"
save_number Survival_1 1
by_hand 0 "$sietches" reconcile Survival_1 --unattended
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"
[ "$(backups)" = "1" ] || fail "$(backups) backups"
name="$(find "$work/runtime/backups" -name '*.backup' -exec basename {} \;)"
for file in "$state/out" "$work/runtime/generated/sietch-lifecycle.log"; do
  [ "$(grep -c 'Unattended removal: ' "$file")" = "1" ] || fail "not exactly one line in $file"
  grep 'Unattended removal: Hagga Basin copy 1 ' "$file" | grep -F "5 other things, 1 vehicle. Backup: " | grep -Fq "$name" \
    || fail "the line in $file is not complete"
done
only_the_copy_is_gone
echo "=== What a server start writes (throw-away database)"
cat "$state/out"

begin "a server start writes no names"
second_deep_desert
save_number DeepDesert_1 1
by_hand 0 "$sietches" reconcile DeepDesert_1 --unattended
says "What may belong to players in it: $everything. Backup: "
says_not "InventedPerson"
says_not "77001"
[ "$(copies_of DeepDesert_1)" = "0" ] || fail "the copy was not removed"

begin "a server start with nothing to remove"
save_number Survival_1 2
next_start_removes_nothing Survival_1
[ "$(backups)" = "0" ] || fail "made a backup"

for how in fail full cut; do
  begin "a server start goes on without a backup, and the copy stays: $how"
  save_number Survival_1 1
  SHIM_BACKUP="$how" by_hand 0 "$sietches" reconcile Survival_1 --unattended
  says "Unattended removal stopped: Survival_1 copies 1 (the game counts from 0) stay. Reason: the database backup "
  says "The start goes on"
  grep -q "Unattended removal stopped: " "$work/runtime/generated/sietch-lifecycle.log" || fail "the log does not say it"
  [ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
done

begin "a server start that cannot read what is there"
save_number Survival_1 1
db "drop table dune.markers; alter table dune.actors rename dimension_index to copy_number;"
by_hand 0 "$sietches" reconcile Survival_1 --unattended
says "could not all be read. Backup: "
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"

begin "the repair in a server start"
third_deep_desert
save_number DeepDesert_1 2
db "insert into dune.actors values (260, 'Invented_C', 'DeepDesert', null, 2);"
layout_of_two
export TEST_MAP_MODE=always-on
stays "dune deepdesert layout repair --abandon-player-things=2:1" by_hand 1 "$deepdesert" dual repair --yes
stays "Cancelled." on_terminal 1 n "$deepdesert" layout repair
SHIM_BACKUP=fail by_hand 0 "$deepdesert" dual repair --yes --unattended
says "stay. Reason: the database backup failed."
[ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "a copy was removed without a backup"
by_hand 0 "$deepdesert" dual repair --yes --unattended
says "Unattended removal: Deep Desert copy 2 (the game counts from 0). What may belong to players in it: 1 other thing. Backup: "
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "wrong copies: $(copies_of DeepDesert_1)"
unset TEST_MAP_MODE
grep -q 'deepdesert.sh dual repair --yes --unattended$' runtime/scripts/start-all.sh || fail "a start asks"
if grep -n 'sietches.sh reconcile' runtime/scripts/start-all.sh runtime/scripts/deferred-reconcile.sh \
  | grep -v -- '--unattended'; then fail "a start asks"; fi

for mode in dynamic always-on; do
  export TEST_MAP_MODE="$mode"
  begin "the repair in a server start, and somebody chose more than the layout has: $mode"
  third_deep_desert
  layout_of_two
  save_number DeepDesert_1 3
  by_hand 0 "$deepdesert" dual repair --yes --unattended
  [ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "an instance was removed: $(copies_of DeepDesert_1)"
  says "The DeepDesert_1 copies beyond the first 2 stay, because not every one of them was confirmed for removal."
  says "To remove them, after a look at what players have there: dune deepdesert layout set 2"
  says "To use all of them: dune deepdesert layout set 3"
  says "The saved number of DeepDesert_1 goes from 3 to 2 in a server start."
  [ "$(chosen DeepDesert_1)" = "False" ] || fail "the lower number counts as chosen"
  TEST_MAP_MODE=always-on next_start_removes_nothing DeepDesert_1
  [ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "an instance was removed: $(copies_of DeepDesert_1)"
  [ "$(backups)" = "0" ] || fail "made a backup"
done
unset TEST_MAP_MODE

begin "a lower number that comes from a server start removes nothing"
second_deep_desert
save_number DeepDesert_1 2
by_hand 0 "$sietches" set-active DeepDesert_1 1 --unattended
says "stay, because not every one of them was confirmed for removal."
next_start_removes_nothing DeepDesert_1
by_hand 0 "$sietches" set-max DeepDesert_1 1 --unattended
says "It does not count as confirmed, so no start removes a copy because of it."
says_not "dune-postgres is not running"
next_start_removes_nothing DeepDesert_1
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the instance was removed"
begin "a server start confirms nothing, also when nothing would go"
second_deep_desert
save_number_as_before DeepDesert_1 2
by_hand 0 "$sietches" set-active DeepDesert_1 2 --unattended
third="insert into dune.world_partition (partition_id, map, dimension_index) values (41, 'DeepDesert_1', 2);"
db "$third"
next_start_removes_nothing DeepDesert_1
[ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "an instance was removed"

begin "a lower number from before the update"
save_number_as_before Survival_1 1
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the first start after the update removed a sietch"
says "The Survival_1 copies beyond the first 1 stay, because not every one of them was confirmed for removal."
says "To remove them, after a look at what players have there: dune sietches set-active Survival_1 1"
says "To use all of them: dune sietches set-max Survival_1 2 && dune sietches set-active Survival_1 2"
stays "--abandon-player-things=1:6" by_hand 1 "$sietches" set-active Survival_1 1
by_hand 0 "$sietches" set-active Survival_1 1 --defer-start --abandon-player-things=1:6
by_hand 0 "$sietches" reconcile Survival_1 --unattended
[ "$(copies_of Survival_1)" = "0" ] || fail "a confirmed number removes nothing"
says_not "nobody has confirmed"
begin "a lower maximum does not confirm a number from before the update"
save_number_as_before Survival_1 2
by_hand 0 "$sietches" set-max Survival_1 1
[ "$(saved_number Survival_1)" = "1" ] || fail "the number was not saved"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
begin "a higher maximum adds a sietch after the number was confirmed"
save_number Survival_1 2
by_hand 0 "$sietches" set-max Survival_1 3
[ "$(copies_of Survival_1)" = "0 1 2" ] || fail "no sietch was added"
next_start_removes_nothing Survival_1
says "The Survival_1 copies beyond the first 2 stay, because not every one of them was confirmed for removal."
[ "$(backups)" = "0" ] || fail "made a backup"
by_hand 0 "$sietches" set-active Survival_1 2
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the added sietch cannot be removed"
begin "a removal is confirmed for later, and a sietch is added before the start"
by_hand 0 "$sietches" set-active Survival_1 1 --defer-start --abandon-player-things=1:6
db "insert into dune.world_partition (partition_id, map, dimension_index) values (33, 'Survival_1', 2);"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1 2" ] || fail "a sietch was removed"
# The same number again, after a rollback for example, or a restore that stops
# halfway: the copy is back, and the number is still the confirmed one.
for how in "by a person" "by a person, before the start could" "by a start" "with a lower maximum and a start"; do
  begin "a removed sietch is there again, and the number is the same: $how"
  if [[ "$how" = "by a person"* ]]; then
    [ "$how" = "by a person" ] \
      || by_hand 0 "$sietches" set-active Survival_1 1 --defer-start --abandon-player-things=1:6
    by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
  else
    if [ "$how" = "by a start" ]; then
      by_hand 0 "$sietches" set-active Survival_1 1 --defer-start --abandon-player-things=1:6
    else
      save_number Survival_1 2
      by_hand 0 "$sietches" set-max Survival_1 1 --abandon-player-things=1:6
    fi
    by_hand 0 "$sietches" reconcile Survival_1 --unattended
  fi
  [ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"
  db "insert into dune.world_partition (partition_id, map, dimension_index) values (31, 'Survival_1', 1);"
  next_start_removes_nothing Survival_1
done
begin "a refused removal that was confirmed for later still comes later"
by_hand 0 "$sietches" set-active Survival_1 1 --defer-start --abandon-player-things=1:6
db "update dune.world_partition set server_id = 'server-31' where partition_id = 31;"
TEST_REFUSE=despawn-server.sh by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Nothing was removed. The saved number is 1 again."
by_hand 0 "$sietches" reconcile Survival_1 --unattended
[ "$(copies_of Survival_1)" = "0" ] || fail "the start did not remove what was confirmed"

begin "an earlier release wrote another number over a confirmed one"
save_number Survival_1 2
sed -i 's/"active_dimensions": 2/"active_dimensions": 1/' "$work/runtime/generated/sietch-config.json"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"

begin "a server start, and the backup does not hold one thing of the copy"
save_number Survival_1 1
db "create table dune.aside as select * from dune.actors where id = 405;"
SHIM_SQL_BEFORE_BACKUP="delete from dune.actors where id = 405;" \
  SHIM_SQL_AFTER_BACKUP="insert into dune.actors select * from dune.aside;" \
  by_hand 0 "$sietches" reconcile Survival_1 --unattended
says "does not hold everything that is in this copy"
says "The start goes on"
says_not "Unattended removal: Hagga Basin"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
sleep 1.1 # backups are named by the second
by_hand 0 "$sietches" reconcile Survival_1 --unattended
[ "$(copies_of Survival_1)" = "0" ] || fail "the next start did not try again"

begin "the same list for the Console"
third_deep_desert
by_hand 0 "$sietches" removal-preview DeepDesert_1 1
python3 - "$state/out" <<'PY' || fail "not the expected list"
import json, sys

answer = json.load(open(sys.argv[1]))
assert answer["map"] == "DeepDesert_1" and answer["confirm"] == "1:13", answer
first, second = answer["copies"]
assert (first["copy"], first["read"], first["count"]) == (1, True, 13), first
assert first["things"][0] == {"kind": "characters", "count": 1}, first
assert sum(thing["count"] for thing in first["things"]) == 13, first
assert second == {"copy": 2, "read": True, "count": 0, "things": []}, second
PY
by_hand 0 "$sietches" removal-preview DeepDesert_1 3
says '{"map":"DeepDesert_1","online":0,"copies":[],"confirm":""}'
by_hand 0 "$sietches" removal-preview PolarCap_1 1
says '"copies":[],"confirm":""'
db "drop table dune.markers;"
by_hand 0 "$sietches" removal-preview DeepDesert_1 1
says '"confirm":"1:unread,2:unread"'
by_hand 2 "$sietches" removal-preview DeepDesert_1
by_hand 1 "$sietches" removal-preview DeepDesert_1 0
[ "$(backups)" = "0" ] || fail "made a backup"

begin "a copy that is not in the list"
by_hand 0 runtime/scripts/map-leftovers.sh removal-json DeepDesert_1 5
says '{"copy":5,"read":false,"count":0,"things":[]}'
says '"confirm":"5:unread"'
by_hand 0 runtime/scripts/map-leftovers.sh after-removal DeepDesrt_1 1
says "Could not read what is stored for the DeepDesrt_1 copies"

begin "the helper is missing"
second_deep_desert
save_number Survival_1 1
mv "$work/runtime/scripts/map-leftovers.sh" "$state/helper"
stays "map-leftovers.sh is missing" by_hand 1 "$deepdesert" layout set 1 --yes --force
stays "map-leftovers.sh is missing" by_hand 1 "$sietches" reconcile Survival_1
by_hand 0 "$sietches" reconcile Survival_1 --unattended
says "The start goes on"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
mv "$state/helper" "$work/runtime/scripts/map-leftovers.sh"

# --- a restore brings a copy back, and it stays --------------------------------

begin "a restore brings a sietch back, and a start leaves it"
save_number Survival_1 2
by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"
restore_it
says "The restored database has 2 Hagga Basin sietches, and the saved number is 1. All of them stay."
says "To use all of them: dune sietches set-max Survival_1 2 && dune sietches set-active Survival_1 2"
echo "=== What a restore says (throw-away database)"
tail -n 12 "$state/out"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "wrong copies: $(copies_of Survival_1)"
by_hand 0 "$sietches" set-max Survival_1 2
by_hand 0 "$sietches" set-active Survival_1 2
[ "$(saved_number Survival_1)" = "2" ] || fail "the number was not saved"
next_start_removes_nothing Survival_1

for mode in dynamic always-on; do
  export TEST_MAP_MODE="$mode"
  begin "a restore brings a Deep Desert back, and a start leaves it: $mode"
  second_deep_desert
  by_hand 0 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
  restore_it
  says "The restored database has 2 Deep Desert instances, and the saved layout has 1. All of them stay."
  says "To use all of them: dune deepdesert layout set 2"
  next_start_removes_nothing DeepDesert_1
  [ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "wrong copies: $(copies_of DeepDesert_1)"
  TEST_READY=1 by_hand 0 "$deepdesert" layout set 2 --yes --force
  [ "$(saved_number DeepDesert_1)" = "2" ] || fail "the number was not saved"
  next_start_removes_nothing DeepDesert_1

  begin "the repair in a start leaves a restored instance: $mode"
  third_deep_desert
  layout_of_two
  by_hand 0 "$deepdesert" layout set 2 --yes --force
  [ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "wrong copies: $(copies_of DeepDesert_1)"
  restore_it
  by_hand 0 "$deepdesert" dual repair --yes --unattended
  says "stay, because not every one of them was confirmed for removal."
  next_start_removes_nothing DeepDesert_1
  [ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "wrong copies: $(copies_of DeepDesert_1)"
  by_hand 0 "$deepdesert" layout set 2 --yes --force
  [ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "they cannot be removed any more"
done
unset TEST_MAP_MODE

begin "a restore with the number that fits leaves it chosen"
save_number Survival_1 2
by_hand 0 runtime/scripts/db.sh backup
restore_it
says_not "All of them stay"
[ "$(chosen Survival_1)" = "True" ] || fail "the number does not count as chosen any more"

begin "a restore brings a sietch back, and the number is from an earlier release"
by_hand 0 runtime/scripts/db.sh backup
save_number_as_before Survival_1 1
restore_it
says "The restored database has 2 Hagga Basin sietches, and the saved number is 1. All of them stay."
next_start_removes_nothing Survival_1

for how in "fewer copies than the number" "the copies it had"; do
  begin "a removal that was confirmed for later does not outlive a restore: $how"
  if [ "$how" = "the copies it had" ]; then
    by_hand 0 runtime/scripts/db.sh backup
    by_hand 0 "$sietches" set-active Survival_1 1 --defer-start --abandon-player-things=1:6
  else
    # The partition number of the next sietch is the same again after the restore.
    save_number Survival_1 2
    db "select setval('dune.world_partition_partition_id_seq', 200);"
    by_hand 0 runtime/scripts/db.sh backup
    by_hand 0 "$sietches" set-max Survival_1 3
    save_number Survival_1 2
  fi
  restore_it
  if [ "$how" = "fewer copies than the number" ]; then
    [ "$(copies_of Survival_1)" = "0 1" ] || fail "wrong copies after the restore: $(copies_of Survival_1)"
    [ "$(saved_number Survival_1)" = "2" ] || fail "the number is not the same any more"
    [ "$(chosen Survival_1)" = "True" ] || fail "the number does not count as chosen any more"
    by_hand 0 "$sietches" set-max Survival_1 3
    [ "$(copies_of Survival_1)" = "0 1 2" ] || fail "no sietch was added"
  fi
  next_start_removes_nothing Survival_1
done

begin "the saved number cannot be read after a restore: no start"
by_hand 0 runtime/scripts/db.sh backup
echo "not json" > "$work/runtime/generated/sietch-config.json"
mv "$work/runtime/scripts/start-all.sh" "$state/start-all"
printf '#!/usr/bin/env bash\n: > "$SHIM_STATE/started"\n' > "$work/runtime/scripts/start-all.sh"
chmod +x "$work/runtime/scripts/start-all.sh"
restore_it 1 0
says "A server start could remove copies that this restore brought back."
says "Services remain stopped."
says "The settings file runtime/generated/sietch-config.json cannot be read."
says_not "to a number"
says_not "Traceback"
[ ! -e "$state/started" ] || fail "the stack was started"
# The database itself is complete, so Instant Buyback is not blocked for good.
grep -q '^ready ' "$work/runtime/backups/.instant-buyback-restore" || fail "the restore does not count as done"
restore_it 0 1
rm "$work/runtime/generated/sietch-config.json"
restore_it 0 0
[ -e "$state/started" ] || fail "the stack was not started"
mv "$state/start-all" "$work/runtime/scripts/start-all.sh"

begin "the saved number is not a number after a restore: no start"
by_hand 0 runtime/scripts/db.sh backup
printf '#!/usr/bin/env bash\n: > "$SHIM_STATE/started"\n' > "$state/start-nothing"
cp "$work/runtime/scripts/start-all.sh" "$state/start-all"
cat "$state/start-nothing" > "$work/runtime/scripts/start-all.sh"
for mark in true false; do
  printf '{"maps": {"Survival_1": {"active_dimensions": "two", "active_dimensions_explicit": %s},
    "DeepDesert_1": {"active_dimensions": 1, "active_dimensions_explicit": true}}, "partitions": {}}\n' "$mark" \
    > "$work/runtime/generated/sietch-config.json"
  restore_it 1 0
  says "The saved number of copies of Survival_1 cannot be read."
  says 'Set "active_dimensions" of Survival_1 in runtime/generated/sietch-config.json to a number.'
  says_not "The saved number of copies of DeepDesert_1"
  says_not "Traceback"
  says "Services remain stopped. First run: runtime/scripts/sietches.sh after-restore"
  [ ! -e "$state/started" ] || fail "the stack was started"
done
sed -i 's/"two"/1/; s/"active_dimensions_explicit": false/"active_dimensions_explicit": true/' "$work/runtime/generated/sietch-config.json"
by_hand 0 "$sietches" after-restore
says "The restored database has 2 Hagga Basin sietches, and the saved number is 1. All of them stay."
cat "$state/start-all" > "$work/runtime/scripts/start-all.sh"

# --- the list changes, and players come, while it runs --------------------------

add_sietch="insert into dune.world_partition (partition_id, map, dimension_index) values (33, 'Survival_1', 2);"
begin "a sietch is added between the question and the saved number"
save_number Survival_1 2
SHIM_SQL_AFTER_BACKUP="$add_sietch" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Refused: Survival_1 copy 2 (the game counts from 0) was added in the meantime. Run the command again."
says "Nothing was removed."
[ "$(saved_number Survival_1)" = "2" ] || fail "the number was saved"
[ "$(copies_of Survival_1)" = "0 1 2" ] || fail "wrong copies: $(copies_of Survival_1)"

begin "a sietch is removed and added again at the same place during the question"
save_number Survival_1 2
SHIM_SQL_AFTER_BACKUP="delete from dune.world_partition where partition_id = 31;
  insert into dune.world_partition (partition_id, map, dimension_index) values (34, 'Survival_1', 1);" \
  by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Refused: Survival_1 copy 1 (the game counts from 0) was added in the meantime. Run the command again."
[ "$(saved_number Survival_1)" = "2" ] || fail "the number was saved"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "wrong copies: $(copies_of Survival_1)"

begin "a sietch is added when the number is already saved"
save_number Survival_1 2
SHIM_SQL_WHEN_SAVED="$add_sietch" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Nothing was removed. The saved number is 2 again."
[ -e "$state/saved-seen" ] || fail "nothing was added"
[ "$(saved_number Survival_1)" = "2" ] || fail "the number is still saved"
[ "$(copies_of Survival_1)" = "0 1 2" ] || fail "wrong copies: $(copies_of Survival_1)"

begin "the database goes away when the number is already saved"
save_number Survival_1 2
before="$(kept_mark)"
SHIM_EXEC=gone-when-saved by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ -e "$state/gone" ] || fail "the database did not go away"
says "Refused: the removal broke off."
says "Nothing was removed. The saved number is 2 again."
[ "$(kept_mark)" = "$before" ] || fail "something changed"
[ "$(saved_number Survival_1)" = "2" ] || fail "the lower number is still saved"
[ "$(chosen Survival_1)" = "True" ] || fail "the number does not count as chosen any more"
next_start_removes_nothing Survival_1
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the next start removed the sietch"
begin "the database goes away when the sietch is already gone"
save_number Survival_1 2
SHIM_EXEC=gone-when-removed by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ -e "$state/gone" ] || fail "the database did not go away"
says_not "Nothing was removed"
[ "$(saved_number Survival_1)" = "1" ] || fail "the old number is back, but the sietch is gone"
[ "$(copies_of Survival_1)" = "0" ] || fail "wrong copies: $(copies_of Survival_1)"
begin "the same, and the number was not chosen before"
save_number_as_before Survival_1 2
SHIM_EXEC=gone-when-saved by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(saved_number Survival_1)" = "2" ] || fail "the lower number is still saved"
[ "$(chosen Survival_1)" = "False" ] || fail "the number counts as confirmed now"

begin "the number that goes back is not higher than the number of copies"
save_number Survival_1 3
db "update dune.world_partition set server_id = 'server-31' where map = 'Survival_1' and dimension_index = 1;"
TEST_REFUSE=despawn-server.sh by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Nothing was removed. The saved number is 2 again."
[ "$(saved_number Survival_1)" = "2" ] || fail "wrong number: $(saved_number Survival_1)"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "wrong copies: $(copies_of Survival_1)"

begin "a sietch with players is not removed"
save_number Survival_1 2
players_in Survival_1 1 2
stays "Refused: 2 players are online there or left a few minutes ago. Try again later." \
  on_terminal 1 "" "$sietches" set-active Survival_1 1
says "questions asked: 0"
[ "$(backups)" = "0" ] || fail "made a backup"
stays "Refused: 2 players are online there" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
next_start_removes_nothing Survival_1
by_hand 0 "$sietches" removal-preview Survival_1 1
says '{"map":"Survival_1","online":2,"copies":[{"copy":1,'

# A server that stopped without saying goodbye leaves its number of players behind.
begin "the server of a sietch with players has crashed"
save_number Survival_1 2
players_in Survival_1 1 2
db "insert into dune.player_state values (null, 'server-p', 31, 'Online', null, now() - interval '1 day');"
way_out="The server of partition 31 is not running, so nobody can be there: the number is left over. To clear it, as long as that server is not running: dune despawn 31 --force"
SHIM_STOPPED_SERVERS=dune-server-survival-1-31 stays "$way_out" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Refused: 2 players are online there"
SHIM_STOPPED_SERVERS="dune-server-survival-1-31 dune-server-overmap" SHIM_SERVERS=dune-server-survival-1-31 \
  stays "Refused: 2 players are online there" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says_not "dune despawn"
stays "Refused: 2 players are online there" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says_not "dune despawn"
# The real script, and it clears the number.
SHIM_STOPPED_SERVERS=dune-server-survival-1-31 by_hand 0 runtime/scripts/despawn-real.sh 31 --force
grep -qx "rm -f dune-server-survival-1-31" "$state/removed-containers" || fail "the stopped server was not removed"
by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"

begin "one server with players runs, another one has stopped and is empty"
save_number Survival_1 3
db "insert into dune.world_partition (partition_id, server_id, map, dimension_index) values (33, 'server-q', 'Survival_1', 2);
    insert into dune.farm_state values ('server-q', 'farm-q', 'Survival_1', 0, true, true);"
players_in Survival_1 1 2
SHIM_SERVERS=dune-server-survival-1-31 SHIM_STOPPED_SERVERS=dune-server-survival-1-33 \
  stays "Refused: 2 players are online there" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says_not "dune despawn"

begin "a player who left a minute ago"
save_number Survival_1 2
db "update dune.world_partition set server_id = 'server-p' where map = 'Survival_1' and dimension_index = 1;
    insert into dune.farm_state values ('server-p', 'farm-p', 'Survival_1', 0, true, true);
    insert into dune.player_state values (null, 'server-p', null, 'Offline', null, now() - interval '1 minute');"
stays "Refused: 1 player is online there or left a few minutes ago." by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
db "update dune.player_state set last_avatar_activity = now() - interval '1 hour';"
by_hand 0 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"

begin "whether players are online cannot be read"
save_number Survival_1 2
db "drop table dune.player_state;"
stays "Refused: it could not be read whether players are online there." by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
by_hand 0 "$sietches" removal-preview Survival_1 1
says '{"map":"Survival_1","online":null,'

player_in_sietch="update dune.world_partition set server_id = 'server-p' where map = 'Survival_1' and dimension_index = 1;
  insert into dune.farm_state values ('server-p', 'farm-p', 'Survival_1', 1, true, true);"
begin "a player enters the sietch during the backup"
save_number Survival_1 2
SHIM_SQL_AFTER_BACKUP="$player_in_sietch" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Refused: 1 player is online there"
says "Nothing was removed."
says_not "The saved number is 2 again" # it was not saved at any time
[ "$(saved_number Survival_1)" = "2" ] || fail "the number was saved"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
begin "a player enters the sietch when the number is already saved"
save_number Survival_1 2
SHIM_SQL_WHEN_SAVED="$player_in_sietch" by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "Refused: 1 player is online there"
[ "$(saved_number Survival_1)" = "2" ] || fail "the number is still saved"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"

begin "a start leaves a sietch with players, and the next one tries again"
save_number Survival_1 1
players_in Survival_1 1 1
by_hand 0 "$sietches" reconcile Survival_1 --unattended
says "stay. Reason: 1 player is online there or left a few minutes ago."
says_not "backup failed"
grep -q "Reason: 1 player is online there" "$work/runtime/generated/sietch-lifecycle.log" || fail "the log does not say it"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
[ "$(backups)" = "0" ] || fail "made a backup"
db "update dune.farm_state set connected_players = 0 where server_id = 'server-p';"
by_hand 0 "$sietches" reconcile Survival_1 --unattended
[ "$(copies_of Survival_1)" = "0" ] || fail "the sietch was not removed"

begin "the server of a sietch does not stop"
save_number Survival_1 2
by_hand 0 "$sietches" reconcile Survival_1 --unattended
db "update dune.encrypted_player_state set previous_server_partition_id = (select partition_id from dune.world_partition
      where map = 'Survival_1' and dimension_index = 1);"
before="$(kept_mark)"
TEST_REFUSE=despawn-server.sh by_hand 1 "$sietches" set-active Survival_1 1 --abandon-player-things=1:6
says "recent gameplay was recorded"
says "Nothing was removed. The saved number is 2 again."
says_not "already stopped"
[ "$(kept_mark)" = "$before" ] || fail "something changed although the server did not stop"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"
[ "$(saved_number Survival_1)" = "2" ] || fail "the number is still saved"

begin "one sietch has stopped, and the next one does not"
save_number Survival_1 3
db "insert into dune.world_partition (partition_id, map, dimension_index) values (33, 'Survival_1', 2);"
by_hand 0 "$sietches" reconcile Survival_1 --unattended
for how in set-active reconcile; do
  db "update dune.world_partition set server_id = 'started-33' where partition_id = 33;
      update dune.encrypted_player_state set previous_server_partition_id = 33;"
  command=("$sietches" set-active Survival_1 1)
  if [ "$how" = "reconcile" ]; then save_number Survival_1 1; command=("$sietches" reconcile Survival_1); fi
  TEST_REFUSE="despawn-server.sh 31" by_hand 1 "${command[@]}" --abandon-player-things=1:6
  says "Refused: the server of Survival_1 partition 31 was not stopped."
  says "The server of Survival_1 partition 33 was already stopped. To start it again: dune spawn 33"
  says "Characters who were last there now belong to the first sietch."
  says_not "partition 31 was already stopped"
  says "Nothing was removed."
  [ "$(copies_of Survival_1)" = "0 1 2" ] || fail "a sietch was removed"
done
TEST_REFUSE="despawn-server.sh 31" by_hand 0 "$sietches" reconcile Survival_1 --unattended
says_not "partition 33 was already stopped" # it was not running this time

begin "a restore runs while the server starts"
save_number Survival_1 1
echo "running" > "$work/runtime/generated/db-restore-maintenance"
by_hand 0 "$sietches" reconcile Survival_1 --unattended
says "stay. Reason: a database restore is running."
says_not "backup failed"
[ "$(copies_of Survival_1)" = "0 1" ] || fail "the sietch was removed"

# --- the Deep Desert: what stops it comes before the question ---------------------

begin "players in the Deep Desert"
second_deep_desert
players_in DeepDesert_1 0 3
stays "Refused: 3 players are online in the Deep Desert" on_terminal 1 "" "$deepdesert" layout set 1 --yes --force
says "questions asked: 0"
says_not "dune despawn"
SHIM_STOPPED_SERVERS=dune-server-deepdesert-1-8 stays "Refused: 3 players are online in the Deep Desert" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force
says "as long as that server is not running: dune despawn 8 --force"
by_hand 0 "$sietches" removal-preview DeepDesert_1 1
says '{"map":"DeepDesert_1","online":3,"copies":[{"copy":1,'
db "update dune.world_partition set server_id = null; update dune.world_partition set server_id = 'server-p' where partition_id = 40;"
stays "Refused: 3 players are online there." on_terminal 1 "" "$deepdesert" dual disable --yes --force
says "questions asked: 0"
says_not "dune despawn"
SHIM_STOPPED_SERVERS=dune-server-deepdesert-1-40 stays "Refused: 3 players are online there." \
  by_hand 1 "$deepdesert" dual disable --yes --force
says "as long as that server is not running: dune despawn 40 --force"
[ "$(backups)" = "0" ] || fail "made a backup"

begin "a running instance without --force"
third_deep_desert
db "update dune.world_partition set server_id = 'server-p' where partition_id = 40;"
stays "Deep Desert partition 40 must be stopped before it can be removed." on_terminal 1 "" "$deepdesert" layout set 1 --yes
says "questions asked: 0"
stays "Rerun with: dune deepdesert dual disable --force" by_hand 1 "$deepdesert" dual disable --yes
[ "$(backups)" = "0" ] || fail "made a backup"

begin "the server of an instance does not stop"
second_deep_desert
db "update dune.world_partition set server_id = 'server-p' where partition_id = 40;"
TEST_REFUSE=despawn-server.sh by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "Nothing was removed."
says_not "already stopped"
says_not "is Dynamic now"
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"
TEST_REFUSE=despawn-server.sh by_hand 1 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
says "Refused: the server of Deep Desert partition 40 could not be stopped."
says "Nothing was removed."
says_not "already stopped"
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"

begin "the mode of the Deep Desert cannot be changed"
second_deep_desert
db "update dune.world_partition set server_id = 'server-p' where partition_id = 40;"
for how in "layout set 1" "dual disable"; do
  read -ra command <<< "$how"
  TEST_MAP_MODE=always-on TEST_MODE_STUCK=1 TEST_REFUSE=despawn-server.sh \
    by_hand 1 "$deepdesert" "${command[@]}" --yes --force --abandon-player-things=1:13
  says "DeepDesert_1 could not be switched to Dynamic and is still Always On."
  says_not "is Dynamic now"
done

begin "a stopped instance still has its server"
second_deep_desert
db "update dune.world_partition set server_id = 'server-p' where partition_id = 40;"
TEST_KEEP_ASSIGNED=40 by_hand 1 "$deepdesert" dual disable --yes --force --abandon-player-things=1:13
says "Refused: Deep Desert partition 40 still has a server after the stop: server-p"
says "The server of DeepDesert_1 partition 40 was already stopped. To start it again: dune spawn 40"
says "Nothing was removed."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the instance was removed"

begin "the characters of a stopped instance"
third_deep_desert
save_number DeepDesert_1 1
db "update dune.world_partition set server_id = 'server-' || partition_id where partition_id in (40, 41);"
TEST_REFUSE="despawn-server.sh 40" by_hand 1 "$sietches" reconcile DeepDesert_1 --abandon-player-things=1:13
says "The server of DeepDesert_1 partition 41 was already stopped."
says "Characters who were last there now belong to the first Deep Desert instance."

# The layout stops the last instance first, and turning the dual one off the first.
for how in "41 40 layout set 1" "40 41 dual disable"; do
  read -r stopped refuses rest <<< "$how"
  begin "one instance has stopped, and the next one does not: $rest"
  third_deep_desert
  db "update dune.world_partition set server_id = 'server-' || partition_id where partition_id in (40, 41);"
  read -ra command <<< "$rest"
  TEST_MAP_MODE=always-on TEST_REFUSE="despawn-server.sh $refuses" \
    by_hand 1 "$deepdesert" "${command[@]}" --yes --force --abandon-player-things=1:13
  says "Refused: the server of Deep Desert partition $refuses could not be stopped."
  says "The server of DeepDesert_1 partition $stopped was already stopped. To start it again: dune spawn $stopped"
  says_not "partition $refuses was already stopped"
  says "DeepDesert_1 is Dynamic now. To make it Always On again: dune maps set DeepDesert_1 always-on"
  says "Nothing was removed."
  [ "$(copies_of DeepDesert_1)" = "0 1 2" ] || fail "an instance was removed"
done

begin "a repair by a person: the backup comes before anything is written"
third_deep_desert
layout_of_two
db "insert into dune.actors values (260, 'Invented_C', 'DeepDesert', null, 2);
    update dune.world_partition set server_id = 'server-p' where partition_id = 41;"
export TEST_MAP_MODE=always-on
SHIM_BACKUP=fail stays "the database backup failed" by_hand 1 "$deepdesert" layout repair --abandon-player-things=2:1
says "Nothing was removed."
by_hand 0 "$deepdesert" layout repair --abandon-player-things=2:1
says "Backup made and checked: "
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "wrong copies: $(copies_of DeepDesert_1)"
[ "$(backups)" = "1" ] || fail "$(backups) backups"
[ "$(saved_number DeepDesert_1)" = "2" ] || fail "the number was not saved"
[ ! -e "$state/modes.log" ] || fail "the repair changed the map mode: $(cat "$state/modes.log")"
unset TEST_MAP_MODE

begin "a Dynamic Deep Desert says when its copies go"
second_deep_desert
by_hand 0 "$sietches" set-active DeepDesert_1 1 --defer-start --abandon-player-things=1:13
says "no start removes its copies then. To remove them: dune deepdesert layout set 1"
says_not "at a later start"
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"

begin "the backup does not hold one thing of the copy"
second_deep_desert
db "insert into dune.actors select id, 'Invented_C', 'HaggaBasin', null, 0 from generate_series(5000, 5040) id;
    create table dune.aside as select * from dune.actors where id = 201;"
[ "$(db "select count(*) from dune.aside;")" = "1" ] || fail "the test needs another thing"
SHIM_SQL_BEFORE_BACKUP="delete from dune.actors where id = 201;" \
  SHIM_SQL_AFTER_BACKUP="insert into dune.actors select * from dune.aside;" \
  by_hand 1 "$deepdesert" layout set 1 --yes --force --abandon-player-things=1:13
says "does not hold everything that is in this copy"
says "Nothing was removed."
[ "$(copies_of DeepDesert_1)" = "0 1" ] || fail "the copy was removed"

echo "PASS: dune db leftovers deletes fields only, and a map copy is removed only after a question, a backup and a second look"
