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
    printf '%s\n' dune-postgres
    for name in ${SHIM_SERVERS:-}; do printf '%s\n' "$name"; done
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
  exec|cp) ;;
  *) exit 1 ;;
esac
[ "${SHIM_EXEC:-}" != "fail" ] || exit 1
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
    [ "${SHIM_BACKUP:-}" != "without-fields" ] || args+=(--exclude-table-data=dune.resourcefield_state)
  fi
done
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
  rm -f "$state/backup-copied" "$state/docker.log" "$state"/copied.* "$state"/dumped.* "$state"/ready.* "$state"/out.*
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

# --- removing a copy tells what is there and what stays ----------------------

# The real deepdesert.sh and sietches.sh, with the parts that start or stop
# servers replaced.
transport="exec"
export DUNE_PSQL_TRANSPORT=exec
for script in despawn-server.sh spawn-server.sh restart-director.sh start-director.sh start-server-overmap.sh \
  publish-sietch-overrides.sh publish-deepdesert-state.sh; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$work/runtime/scripts/$script"
  chmod +x "$work/runtime/scripts/$script"
done

run_removal() {
  local status=0 before after
  before="$(kept_mark | cut -d' ' -f1)"
  (
    cd "$work"
    PATH="$bin:$PATH" timeout 120 "$@" </dev/null
  ) > "$state/out" 2>&1 || status=$?
  after="$(kept_mark | cut -d' ' -f1)"
  [ "$status" = "0" ] || fail "exit code $status"
  [ "$before" = "$after" ] || fail "the removal deleted more than the copy"
}
second_deep_desert() {
  db "insert into dune.world_partition (partition_id, map, dimension_index) values (40, 'DeepDesert_1', 1);"
}
deep_desert_copies() { db "select count(*) from dune.world_partition where map = 'DeepDesert_1';"; }

begin "removing a Deep Desert with the layout command"
second_deep_desert
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
says "Deep Desert copy 1 (the game counts from 0) holds things that may belong to players: 1 character, 2 character data records (belong to a character), 1 building, 4 map markers (home markers included), 3 placed objects (containers included), 2 vehicles."
says "Deep Desert copy 1 left this in the database: 7 spice and flour sand fields, 6 spawn points, 13 things that may belong to players."
says "To see what is left (changes nothing): dune db leftovers --map DeepDesert_1 --copy 1"
[ "$(deep_desert_copies)" = "1" ] || fail "the copy was not removed"

begin "removing a Deep Desert by turning the dual layout off"
second_deep_desert
run_removal runtime/scripts/deepdesert.sh dual disable --yes --force
says "Deep Desert copy 1 (the game counts from 0) holds things"
says "Deep Desert copy 1 left this in the database: 7 spice and flour sand fields"
[ "$(deep_desert_copies)" = "1" ] || fail "the copy was not removed"

begin "removing a sietch"
printf '{"maps": {"Survival_1": {"active_dimensions": 1, "active_dimensions_explicit": true}}, "partitions": {}}\n' \
  > "$work/runtime/generated/sietch-config.json"
run_removal runtime/scripts/sietches.sh reconcile Survival_1
says "Hagga Basin copy 1 (the game counts from 0) holds things that may belong to players: 5 other things, 1 vehicle."
says "Hagga Basin copy 1 left this in the database: 2 spice and flour sand fields, 2 spawn points, 6 things that may belong to players."
[ "$(db "select count(*) from dune.world_partition where map = 'Survival_1';")" = "1" ] || fail "the sietch was not removed"

begin "removing an empty copy"
second_deep_desert
db "delete from dune.resourcefield_state where map = 'DeepDesert' and dimension_index = 1;
    delete from dune.actor_spawners where map = 'DeepDesert' and dimension_index = 1;
    delete from dune.markers where map_name_id = 2 and dimension_index = 1;
    delete from dune.actors where map = 'DeepDesert' and dimension_index = 1;"
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
says "Deep Desert copy 1 (the game counts from 0) holds nothing that may belong to players."
says "Deep Desert copy 1 left nothing in the database."
says_not "dune db leftovers"

begin "a renamed column is not an empty copy"
second_deep_desert
db "alter table dune.actors rename dimension_index to copy_number; delete from dune.markers;"
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
says "What players have in Deep Desert copy 1 (the game counts from 0) could not be read."
says_not "holds nothing"
says "Deep Desert copy 1 left this in the database: 7 spice and flour sand fields, 6 spawn points. What may belong to players could not be read."

begin "missing markers are not an empty copy"
second_deep_desert
db "drop table dune.markers;"
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
says "2 vehicles. Not everything could be read."
says "9 things that may belong to players. Not everything could be read."
second_deep_desert
db "delete from dune.actors;"
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
says "What players have in Deep Desert copy 1 (the game counts from 0) could not be read."
says_not "holds nothing"

begin "a copy that is not in the list is not an empty copy"
run_removal runtime/scripts/map-leftovers.sh before-removal DeepDesert_1 5
says "What players have in Deep Desert copy 5 (the game counts from 0) could not be read."
run_removal runtime/scripts/map-leftovers.sh after-removal DeepDesrt_1 1
says "Could not read what is stored for the DeepDesrt_1 copies"

begin "a removal works when nothing can be told"
second_deep_desert
db "drop function dune.upgrade_map_name(text);"
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
says "Could not read what is stored for the Deep Desert copies"
[ "$(deep_desert_copies)" = "1" ] || fail "the copy was not removed"
second_deep_desert
rm "$work/runtime/scripts/map-leftovers.sh"
run_removal runtime/scripts/deepdesert.sh layout set 1 --yes --force
[ "$(deep_desert_copies)" = "1" ] || fail "the copy was not removed"

echo "PASS: dune db leftovers shows what deleted map copies left behind, deletes fields only, and refuses when in doubt"
