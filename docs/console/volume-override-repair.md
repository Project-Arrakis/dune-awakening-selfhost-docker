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

`NULL`, the game's own state for the rows it writes. The Console falls back to the catalog volume for `NULL`, so its sums are identical, and a `NULL` cannot go stale again. `--set catalog` writes the catalog per-unit volume instead.

**Not yet verified in the game:** how a `NULL` stack reads in game. Look at one on a test build before the first production run. Until then use `--set catalog` if you want the value the Console has always written.

## Steps (with `psql` and a backup of the database first)

1. `node console/api/scripts/volume-override-repair-sql.mjs --out ./repair` (from the repository root; add `--catalog PATH` for another catalog).
2. `psql -X -v ON_ERROR_STOP=1 -f ./repair/FIND.sql` and read both tables. Write down the total of `rows_to_repair`.
3. `node console/api/scripts/volume-override-repair-sql.mjs --out ./repair --expect <that total>`
4. Stop to check: the template names and volumes in step 2 are the ones you expect.
5. `psql -X -v ON_ERROR_STOP=1 -f ./repair/FIX.sql`. It prints the repaired count; the backup table `public.volume_override_repair_backup_<date>` stays until you drop it.
6. To undo: `psql -X -v ON_ERROR_STOP=1 -f ./repair/ROLLBACK.sql`. Drop the backup table only when you are sure.

FIX refuses to run if the backup table already exists, so a second run needs a different `--suffix` or a deliberate drop.
