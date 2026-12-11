#!/usr/bin/env bash
# dune delete: backup-first deletion of players and bases (fork issue #1548).
#
# Slice 1 of the design: read-only. `plan --base ID` prints what a base is made
# of, `schema check` compares the database with the tested layout, `schema
# write` regenerates the tested layout. Nothing here writes to the database.
set -euo pipefail

cd "$(dirname "$0")/../.."

# A plain `. ./.env` leaves these invisible to a child process, so export them
# the way doctor.sh does before Python runs.
[ -f .env ] && . ./.env
# shellcheck source=runtime/scripts/lib/postgres.sh
source runtime/scripts/lib/postgres.sh
dune_psql_init
export POSTGRES_PORT DUNE_PSQL_TRANSPORT
export PYTHONPATH="runtime/scripts${PYTHONPATH:+:$PYTHONPATH}"

exec python3 -m delete_tool "$@"
