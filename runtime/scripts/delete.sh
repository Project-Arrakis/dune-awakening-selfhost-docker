#!/usr/bin/env bash
# dune delete: backup-first deletion of players and bases (fork issue #1548).
#
# `plan` prints what a base or player is made of, `backup` and `verify` write and
# check the raw backup files, `restore` and the interim `base` command WRITE the
# database (each only after its checks, in one transaction), `schema` and
# `triggers` compare or regenerate the tested layout and the reviewed triggers.
set -euo pipefail

# Relative paths in the arguments mean relative to where the command was typed.
export DUNE_DELETE_CWD="$PWD"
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
