# Repairing stale `volume_override` copies

The Console stores a copy of an item's catalog volume in `dune.items.volume_override` for every row it gives, fills or adds (the game leaves that column empty for its own rows and uses its own table). When the catalog later corrects an item's volume, the stored copies stay stale: a stack of 500 Silicone saved with `1.0` while the catalog now says `0.1` counts ten times too much in the Console's volume sums, and the game reads the same column for display. Nothing recomputes a stored copy. Fork issue #1697 found 845 such rows across 10 templates on one server, all written on the one day the catalog said 1.0.

A new Console release does not change these rows. Nothing runs automatically on upgrade. If you gave or filled items while an older catalog volume was in force, you can check and repair them yourself.

## The three files

`console/api/scripts/volume-override-repair-sql.mjs` reads `runtime/data/admin-items.json` and writes three plain SQL files. It never connects to a database.

| File | What it does |
|---|---|
| `FIND.sql` | Read-only. Per template: how many rows it would repair, their stack and override range, and the volume before and after. Then the full picture: every row with an override by class (to repair, correct, left alone with the reason). No row, player or account ids. |
| `FIX.sql` | One transaction. Creates a backup table first, updates only the counted rows, aborts and changes nothing if the count differs from the one you read in FIND. |
| `ROLLBACK.sql` | Restores the old values from the backup table. A row that changed since FIX ran is skipped and counted. |

## Which rows are repaired

`stack_size > 1` AND `volume_override` above the catalog per-unit volume (tolerance 0.000001) AND the template has a catalog volume. Left alone, and only counted: rows at or below the catalog (the game writes lower values itself, for example decaying corpses), stack-size-1 rows (fitted gear), rows of templates the catalog has no volume for, and rows with no override.

## What they are set to

You choose with `--set null|catalog`; there is no default.

- `--set null` writes `NULL`, the game's own state for the rows it writes. The Console falls back to the catalog volume for `NULL` when it sums a stack (volume times stack size), and a `NULL` cannot go stale again.
- `--set catalog` writes the catalog per-unit volume, the value the Console has always written (a catalog volume of 0 is written as `NULL`, as the Console does).

**Not yet verified in the game:** how a `NULL` stack reads in game. Look at one on a test build before the first production run with `--set null`. Until then use `--set catalog`.

**Known display exception:** the Storage list's `current_volume` column adds up the raw override of each row without multiplying by the stack size, and counts `NULL` as 0. It is only a display number and is wrong for these rows before and after the repair; with `--set null` those rows contribute 0 to it.

## Steps (with `psql` and a backup of the database first)

1. `node console/api/scripts/volume-override-repair-sql.mjs --out ./repair --set catalog` (from the repository root; use `--set null` once the in-game check is done; add `--catalog PATH` for another catalog).
2. `psql -X -v ON_ERROR_STOP=1 -f ./repair/FIND.sql` and read both tables. Write down the total of `rows_to_repair`.
3. The same command again with `--expect <that total>` added, keeping the same `--set` and `--suffix`.
4. Stop to check: the template names and volumes in step 2 are the ones you expect.
5. `psql -X -v ON_ERROR_STOP=1 -f ./repair/FIX.sql`. It prints the repaired count; the backup table `public.volume_override_repair_backup_<date>` stays until you drop it.
6. To undo: `psql -X -v ON_ERROR_STOP=1 -f ./repair/ROLLBACK.sql`. Drop the backup table only when you are sure.

FIX refuses to run if the backup table already exists, so a second run needs a different `--suffix` or a deliberate drop. Keep `ROLLBACK.sql` and note the suffix: regenerating it on a later day without `--suffix` points at the wrong table name. If you ran FIX more than once, roll back the newest backup first.

## Before you run FIX on a live server

- Run it while the game is stopped, or at least off peak: a running game may hold these rows in memory and write them back, and every row that changes makes the count check fail (safely, with nothing changed). Whether a running partition writes `volume_override` back has not been verified.
- `dune.items` has a game audit trigger, so FIX and ROLLBACK each add audit rows for the repaired items. This has not been checked against the trigger's definition.
- The backup table is created in the `public` schema: the database user needs `CREATE` there (not granted to non-owners by default on PostgreSQL 15 and later).
- The files assume the table `dune.items` with the columns `id`, `template_id`, `stack_size` and `volume_override`.
- Back up the database first. FIND and the generator are safe at any time.

## Other tools

`console/api/scripts/repair-volume-override.mjs --apply` is an older, different tool: it rewrites every non-null override that differs from the catalog, including values below the catalog and stack-size-1 rows that this tool leaves alone on purpose (the game writes some of those itself). Prefer the three SQL files described here; see the Known limits of the pull request that introduced them.
