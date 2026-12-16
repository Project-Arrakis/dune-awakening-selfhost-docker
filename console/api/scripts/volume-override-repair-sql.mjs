#!/usr/bin/env node
// Generates plain-SQL files to find and repair stale dune.items.volume_override copies (fork issue #1697).
//
// Why: the Console stores a copy of the catalog's per-unit volume in volume_override for every row it gives, fills or
// adds. When the catalog later corrects an item's volume, the stored copies stay stale and the stack looks up to N times
// too full (production had 845 such rows across 10 templates, all written on the one day the catalog said 1.0).
//
// This script NEVER touches a database. It reads the item catalog and prints three files you read and run yourself
// with psql (nothing runs automatically on upgrade):
//   FIND.sql      read-only: counts per template, before and after volume, plus counts of the rows it leaves alone.
//   FIX.sql       one transaction: backup table first, update only the counted rows, abort if the count differs.
//   ROLLBACK.sql  restores the old values from the backup table (rows changed since are skipped and reported).
//
// Which rows are repaired (and why): stack_size > 1 AND volume_override > the catalog per-unit volume (tolerance 1e-6)
// AND the template has a catalog volume. A database cannot know past catalog values, so "above the current per-unit
// volume on a stack" is the rule that works on any server. Rows at or below the catalog (the game itself writes lower
// values, for example decaying corpses), stack-size-1 rows (fitted gear) and templates without a catalog volume are left
// alone and only counted.
//
// What they are set to: `--set null` (NULL, the game's own state for the rows it writes; the Console falls back to the
// catalog volume for NULL when it sums a stack, and a NULL cannot go stale again) or `--set catalog` (the catalog
// per-unit volume, the August 2026 Console convention; a catalog volume of 0 is written as NULL, as the Console does).
// `--set` is required: choose it on purpose. Known exception: the Storage list's current_volume column sums the raw
// override per row, unmultiplied, and counts NULL as 0 (display only; wrong for these rows before and after).
// NOT yet verified in the game: how a NULL stack reads in game.
//
// Usage:
//   node scripts/volume-override-repair-sql.mjs --out DIR --set null|catalog [--catalog PATH] [--suffix YYYYMMDD] [--expect N]
//   psql -X -v ON_ERROR_STOP=1 -f DIR/FIND.sql     (read the counts)
//   node scripts/volume-override-repair-sql.mjs --out DIR --set null|catalog --expect <rows_to_repair total>   (writes FIX.sql with the check)
//   psql -X -v ON_ERROR_STOP=1 -f DIR/FIX.sql      (only after reading FIND; keep the backup table until you drop it)

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const TOLERANCE = "0.000001";
const SAFE_ID = /^[A-Za-z0-9_./:&-]+$/;

export function catalogUnitVolumes(items) {
  const volumes = new Map();
  let skipped = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const id = String(item?.id ?? "");
    const volume = item?.volume;
    if (!id || !SAFE_ID.test(id) || typeof volume !== "number" || !Number.isFinite(volume) || volume < 0) {
      if (id) skipped += 1;
      continue;
    }
    volumes.set(id, volume);
  }
  volumes.skipped = skipped;
  return volumes;
}

function valuesList(volumes) {
  if (volumes.size === 0) throw new Error("The catalog has no item with a volume, so there is nothing to compare with.");
  return [...volumes.entries()].map(([id, volume]) => `('${id}', ${volume}::double precision)`).join(",\n  ");
}

const catalogCte = (volumes) => `catalog(template_id, unit_volume) AS (VALUES\n  ${valuesList(volumes)}\n)`;
// The override column is real (4 bytes); compare it with the catalog value rounded the same way.
const roundedUnit = "c.unit_volume::real::double precision";
const affectedWhere = `it.volume_override IS NOT NULL AND it.stack_size > 1
    AND it.volume_override::double precision > ${roundedUnit} + ${TOLERANCE}`;

export function backupTableName(suffix) {
  if (!/^[0-9A-Za-z]{1,16}$/.test(String(suffix))) throw new Error("--suffix must be 1 to 16 letters or digits.");
  return `public.volume_override_repair_backup_${suffix}`;
}

export function buildRepairSql({ items, set, suffix, expect = null } = {}) {
  if (set !== "null" && set !== "catalog") throw new Error("--set null|catalog is required: choose what the stale copies are set to.");
  if (expect !== null && (!Number.isInteger(expect) || expect < 0)) throw new Error("--expect must be a whole number of rows (0 or more).");
  const volumes = catalogUnitVolumes(items);
  const backup = backupTableName(suffix);
  const newValue = set === "catalog" ? "NULLIF(c.unit_volume, 0)::real" : "NULL::real";
  const skippedNote = volumes.skipped ? `, ${volumes.skipped} catalog entries skipped (no usable id or volume)` : "";
  // psql settings that keep FIX and ROLLBACK all-or-nothing whatever the operator's .psqlrc says.
  const psqlGuards = "\\set ON_ERROR_STOP on\n\\set ON_ERROR_ROLLBACK off\n";

  const find = `-- FIND (read-only): stale volume_override copies. Generated from the item catalog; ${volumes.size} items with a volume${skippedNote}.
-- Output is counts and volumes per template only: no row, player or account ids.
${psqlGuards}BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';

-- 1) Rows that FIX.sql would repair, per template. volume_before is what the Console and the game count today
--    (override x stack); volume_after is the catalog per-unit volume x stack.
WITH ${catalogCte(volumes)}
SELECT it.template_id, count(*) AS rows_to_repair, min(it.stack_size) AS stack_min, max(it.stack_size) AS stack_max,
       min(it.volume_override) AS override_min, max(it.volume_override) AS override_max, max(c.unit_volume) AS catalog_unit_volume,
       sum(it.volume_override::double precision * it.stack_size) AS volume_before,
       sum(c.unit_volume * it.stack_size) AS volume_after
FROM dune.items it JOIN catalog c ON c.template_id = it.template_id
WHERE ${affectedWhere}
GROUP BY it.template_id
ORDER BY rows_to_repair DESC, it.template_id;

-- 2) The full picture: every row with a volume_override, by class. Only "TO REPAIR" is changed by FIX.sql.
WITH ${catalogCte(volumes)}
SELECT CASE WHEN c.template_id IS NULL THEN 'left alone: template has no catalog volume'
            WHEN it.stack_size IS NULL OR it.stack_size <= 1 THEN 'left alone: stack size 1'
            WHEN it.volume_override::double precision > ${roundedUnit} + ${TOLERANCE} THEN 'TO REPAIR: override above catalog'
            WHEN it.volume_override::double precision < ${roundedUnit} - ${TOLERANCE} THEN 'left alone: override below catalog'
            ELSE 'correct: equals catalog' END AS class,
       count(*) AS rows
FROM dune.items it LEFT JOIN catalog c ON c.template_id = it.template_id
WHERE it.volume_override IS NOT NULL
GROUP BY 1
ORDER BY 1;
ROLLBACK;
`;

  const expectGuard = expect === null
    ? `RAISE EXCEPTION 'FIX.sql was generated without --expect. Run FIND.sql, then regenerate with --expect <rows_to_repair total>.';`
    : `IF expected = 0 THEN RAISE EXCEPTION 'Nothing to repair: no row qualifies now. Nothing was changed.'; END IF;
  IF expected <> ${expect} THEN RAISE EXCEPTION 'Aborted: % rows qualify now, FIND counted ${expect}. Nothing was changed. Run FIND.sql again.', expected; END IF;`;

  const fix = `-- FIX: set stale volume_override copies to ${set === "catalog" ? "the catalog per-unit volume (NULL where the catalog volume is 0)" : "NULL (the game's own state)"}. One transaction, all or nothing.
-- Backup table: ${backup} (kept until you drop it; ROLLBACK.sql restores from it). Output is counts only.
-- Run it with: psql -X -v ON_ERROR_STOP=1 -f FIX.sql  (the \\set lines below make it safe under other settings too).
${psqlGuards}BEGIN;
SET LOCAL statement_timeout = '300s';
SET LOCAL lock_timeout = '10s';

DO $fix$
BEGIN
  IF to_regclass('${backup}') IS NOT NULL THEN
    RAISE EXCEPTION 'A repair was already run: ${backup} exists. Drop it deliberately or pick another --suffix. Nothing was changed.';
  END IF;
END
$fix$;

CREATE TABLE ${backup} AS
WITH ${catalogCte(volumes)}
SELECT it.id AS item_id, it.template_id, it.stack_size, it.volume_override AS old_override, ${newValue} AS new_override
FROM dune.items it JOIN catalog c ON c.template_id = it.template_id
WHERE ${affectedWhere};

DO $fix$
DECLARE expected bigint; changed bigint;
BEGIN
  SELECT count(*) INTO expected FROM ${backup};
  ${expectGuard}
  UPDATE dune.items it SET volume_override = b.new_override
  FROM ${backup} b
  WHERE it.id = b.item_id AND it.template_id = b.template_id AND it.stack_size > 1
    AND it.volume_override IS NOT DISTINCT FROM b.old_override;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> expected THEN
    RAISE EXCEPTION 'Aborted: updated % of % rows. Nothing was changed.', changed, expected;
  END IF;
  RAISE NOTICE 'Repaired % rows. Backup table ${backup} holds the old values.', changed;
END
$fix$;

SELECT template_id, count(*) AS rows_repaired, sum(old_override::double precision * stack_size) AS volume_before
FROM ${backup} GROUP BY template_id ORDER BY rows_repaired DESC, template_id;
COMMIT;
`;

  const rollback = `-- ROLLBACK: put the old volume_override values back from ${backup}.
-- A row that changed since FIX.sql ran (its value or template is no longer what FIX left) is skipped and counted.
-- If you ran FIX more than once (different --suffix), roll back the newest backup first.
${psqlGuards}BEGIN;
SET LOCAL statement_timeout = '300s';
SET LOCAL lock_timeout = '10s';

DO $rb$
DECLARE total bigint; restored bigint;
BEGIN
  IF to_regclass('${backup}') IS NULL THEN
    RAISE EXCEPTION '${backup} does not exist. Nothing to restore.';
  END IF;
  SELECT count(*) INTO total FROM ${backup};
  UPDATE dune.items it SET volume_override = b.old_override
  FROM ${backup} b
  WHERE it.id = b.item_id AND it.template_id = b.template_id
    AND it.volume_override IS NOT DISTINCT FROM b.new_override;
  GET DIAGNOSTICS restored = ROW_COUNT;
  RAISE NOTICE 'Restored % of % rows (the rest changed since FIX.sql and were left as they are).', restored, total;
END
$rb$;

SELECT count(*) AS backup_rows,
       count(*) FILTER (WHERE it.volume_override IS NOT DISTINCT FROM b.old_override) AS rows_now_holding_old_value
FROM ${backup} b LEFT JOIN dune.items it ON it.id = b.item_id;
COMMIT;
`;
  return { find, fix, rollback, catalogItems: volumes.size, skippedCatalogEntries: volumes.skipped };
}

function parseArgs(argv) {
  const args = { set: undefined, expect: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const take = () => { i += 1; if (i >= argv.length) throw new Error(`${key} needs a value.`); return argv[i]; };
    if (key === "--out") args.out = take();
    else if (key === "--catalog") args.catalog = take();
    else if (key === "--set") args.set = take();
    else if (key === "--suffix") args.suffix = take();
    else if (key === "--expect") {
      const value = take();
      if (!/^\d+$/.test(value)) throw new Error("--expect must be a whole number of rows.");
      args.expect = Number(value);
    } else throw new Error(`Unknown option ${key}.`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) throw new Error("--out DIR is required (the directory the three SQL files are written to).");
  const repoRoot = resolve(process.env.DUNE_DOCKER_DIR || process.env.RUNTIME_DIR || process.cwd());
  const catalogPath = resolve(args.catalog || resolve(repoRoot, "runtime/data/admin-items.json"));
  const suffix = args.suffix || new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const sql = buildRepairSql({ items: JSON.parse(readFileSync(catalogPath, "utf8")), set: args.set, suffix, expect: args.expect });
  const out = resolve(args.out);
  mkdirSync(out, { recursive: true });
  for (const [name, text] of [["FIND.sql", sql.find], ["FIX.sql", sql.fix], ["ROLLBACK.sql", sql.rollback]]) writeFileSync(resolve(out, name), text);
  console.log(`Wrote FIND.sql, FIX.sql and ROLLBACK.sql to ${out} from ${sql.catalogItems} catalog items (${sql.skippedCatalogEntries} skipped). Nothing was run and no database was touched.`);
  console.log(`Backup table: ${backupTableName(suffix)}. Keep ROLLBACK.sql and note the suffix (${suffix}) before you run FIX.sql.`);
  console.log("Next: run FIND.sql with psql, read it, regenerate with --expect <rows_to_repair total>, then run FIX.sql.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
