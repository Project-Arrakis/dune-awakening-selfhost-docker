import test from "node:test";
import assert from "node:assert/strict";
import { buildRepairSql, catalogUnitVolumes, backupTableName } from "../scripts/volume-override-repair-sql.mjs";
import { withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// Fork issue #1697: the generated FIND, FIX and ROLLBACK files, run for real on PostgreSQL.
const CATALOG = [
  { id: "Silicone", volume: 0.1 },
  { id: "CobaltBar", volume: 0.5 },
  { id: "Corpse", volume: 75 },
  { id: "ZeroVolume", volume: 0 },
  { id: "NoVolumeItem" },
  { id: "Bad'Id", volume: 1 }
];
const SUFFIX = "t1";
const BACKUP = backupTableName(SUFFIX);
const generate = (options = {}) => buildRepairSql({ items: CATALOG, suffix: SUFFIX, set: "null", ...options });
const REPAIRED_IDS = [1, 9, 10];

async function seed(pool) {
  await pool.query(`
    create schema if not exists dune;
    create table dune.items (id serial primary key, template_id text not null, stack_size int not null, volume_override real);
    insert into dune.items (template_id, stack_size, volume_override) values
      ('Silicone', 500, 1.0),      -- 1: stale copy of the old catalog value: repair
      ('Silicone', 250, 0.1),      -- 2: correct
      ('Silicone', 400, null),     -- 3: the game's own row: untouched
      ('Corpse', 1, 38),           -- 4: game-written decay, stack 1: left alone
      ('Corpse', 1, 100),          -- 5: above the catalog but stack 1: left alone
      ('CobaltBar', 100, 0.2),     -- 6: below the catalog: left alone
      ('NoVolumeItem', 10, 5),     -- 7: no catalog volume: left alone
      ('NotInCatalog', 10, 5),     -- 8: unknown template: left alone
      ('CobaltBar', 30, 1.0),      -- 9: stale copy: repair
      ('ZeroVolume', 20, 0.4)      -- 10: catalog volume corrected to 0: repair (never written back as 0)`);
}
const rows = async (pool) => (await pool.query("select id, template_id, stack_size, volume_override from dune.items order by id")).rows;

function inDatabase(name, run) {
  test(name, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_override_repair", unavailableLabel: "the volume override repair tests" }, async (pool) => {
      await seed(pool);
      await run(pool);
    });
  });
}

// Runs a generated file on one connection as ONE multi-statement query (PostgreSQL then runs it in an implicit
// transaction, so the file's own BEGIN/COMMIT is covered by the generator test, not by this helper). psql's own `\set`
// lines are client settings and are dropped. An error leaves nothing open.
async function runFile(pool, sql) {
  const client = await pool.connect();
  try {
    return await client.query(sql.split("\n").filter((line) => !line.startsWith("\\")).join("\n"));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
const backupExists = async (pool) => (await pool.query("select to_regclass($1) as t", [BACKUP])).rows[0].t !== null;
const backupCount = async (pool) => Number((await pool.query(`select count(*) from ${BACKUP}`)).rows[0].count);
const perTemplate = (result) => result.find((r) => r.fields?.some((f) => f.name === "rows_to_repair")).rows.map((r) => [r.template_id, Number(r.rows_to_repair)]);

test("the generator keeps only catalog items with a safe id and a real-number volume, and rejects bad options", () => {
  assert.deepEqual([...catalogUnitVolumes(CATALOG).keys()], ["Silicone", "CobaltBar", "Corpse", "ZeroVolume"]);
  assert.equal(catalogUnitVolumes(CATALOG).skipped, 2, "the unsafe id and the item without a volume are counted, not silently dropped");
  assert.equal(catalogUnitVolumes([{ id: "A", volume: "5" }, { id: "B", volume: true }, { id: "C", volume: null }]).size, 0, "only real numbers count");
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: "x y", set: "null" }), /--suffix/);
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: SUFFIX, set: "zero" }), /--set null\|catalog is required/);
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: SUFFIX }), /--set null\|catalog is required/);
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: SUFFIX, set: "null", expect: -1 }), /--expect/);
  assert.throws(() => buildRepairSql({ items: [{ id: "A" }], suffix: SUFFIX, set: "null" }), /no item with a volume/);
  const { find, fix, rollback } = generate({ expect: 3 });
  assert.match(find, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;[\s\S]*ROLLBACK;\s*$/);
  assert.doesNotMatch(find.replace(/--.*$/gm, ""), /\b(update|insert|delete|create|drop|alter)\b/i, "FIND is read-only SQL");
  for (const file of [fix, rollback]) {
    assert.match(file, /\\set ON_ERROR_STOP on\n\\set ON_ERROR_ROLLBACK off\nBEGIN;[\s\S]*COMMIT;\s*$/, "one transaction under strict psql settings");
  }
  assert.match(fix, /FIND counted 3/);
  assert.match(rollback, /volume_override_repair_backup_t1/);
});

inDatabase("FIND lists what it would repair and counts the rows it leaves alone, without writing", async (pool) => {
  const before = await rows(pool);
  const result = await runFile(pool, generate().find);
  assert.deepEqual(perTemplate(result), [["CobaltBar", 1], ["Silicone", 1], ["ZeroVolume", 1]]);
  const classes = result.find((r) => r.fields?.some((f) => f.name === "class"));
  const byClass = Object.fromEntries(classes.rows.map((r) => [r.class, Number(r.rows)]));
  assert.deepEqual(byClass, {
    "TO REPAIR: override above catalog": 3,
    "correct: equals catalog": 1,
    "left alone: override below catalog": 1,
    "left alone: stack size 1": 2,
    "left alone: template has no catalog volume": 2
  });
  assert.deepEqual(await rows(pool), before, "FIND writes nothing");
  assert.equal(await backupExists(pool), false);
});

inDatabase("FIX repairs only the counted rows to NULL, keeps a backup, and ROLLBACK restores every row exactly", async (pool) => {
  const before = await rows(pool);
  await runFile(pool, generate({ expect: 3 }).fix);
  const after = await rows(pool);
  const changed = after.filter((row, i) => row.volume_override !== before[i].volume_override).map((row) => row.id);
  assert.deepEqual(changed, REPAIRED_IDS, "exactly the three stale rows changed");
  assert.deepEqual(after.filter((r) => changed.includes(r.id)).map((r) => r.volume_override), [null, null, null]);
  assert.equal(await backupCount(pool), 3);
  await runFile(pool, generate().rollback);
  assert.deepEqual(await rows(pool), before, "ROLLBACK restores the rows byte for byte");
});

inDatabase("FIX --set catalog writes the catalog per-unit volume, and NULL (never 0) where the catalog volume is 0", async (pool) => {
  await runFile(pool, generate({ set: "catalog", expect: 3 }).fix);
  const values = (await rows(pool)).filter((r) => REPAIRED_IDS.includes(r.id)).map((r) => r.volume_override);
  assert.deepEqual(values, [Math.fround(0.1), 0.5, null]);
});

inDatabase("a stack holding the catalog value as stored in a real column is not repaired, one just above it is", async (pool) => {
  await pool.query("update dune.items set volume_override = 0.1 where id = 1; update dune.items set volume_override = 0.1001 where id = 2");
  const result = await runFile(pool, generate().find);
  assert.deepEqual(perTemplate(result), [["CobaltBar", 1], ["Silicone", 1], ["ZeroVolume", 1]]);
  await runFile(pool, generate({ expect: 3 }).fix);
  const now = Object.fromEntries((await rows(pool)).map((r) => [r.id, r.volume_override]));
  assert.equal(now[1], Math.fround(0.1), "the stack holding the catalog value was not touched");
  assert.equal(now[2], null, "the stack just above the catalog value was repaired");
});

inDatabase("FIX aborts and changes nothing when the count differs from the FIND count", async (pool) => {
  await pool.query("insert into dune.items (template_id, stack_size, volume_override) values ('Silicone', 50, 1.0)");
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 3 }).fix), /FIND counted 3/);
  assert.deepEqual(await rows(pool), before);
  assert.equal(await backupExists(pool), false, "the backup table was rolled back too");
});

inDatabase("FIX with nothing to repair refuses and leaves no empty backup table", async (pool) => {
  await pool.query("update dune.items set volume_override = null where id in (1, 9, 10)");
  await assert.rejects(() => runFile(pool, generate({ expect: 0 }).fix), /Nothing to repair/);
  assert.equal(await backupExists(pool), false);
});

inDatabase("FIX generated without --expect refuses to run", async (pool) => {
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate().fix), /generated without --expect/);
  assert.deepEqual(await rows(pool), before);
});

inDatabase("a failure in the middle of the update leaves nothing changed, backup table included", async (pool) => {
  await pool.query(`
    create function dune.boom() returns trigger language plpgsql as $$ begin if new.id = 10 then raise exception 'injected failure'; end if; return new; end $$;
    create trigger boom before update on dune.items for each row execute function dune.boom();`);
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 3 }).fix), /injected failure/);
  assert.deepEqual(await rows(pool), before, "the earlier rows' updates were rolled back with the failure");
  assert.equal(await backupExists(pool), false);
});

inDatabase("an update that skips a row (changed under it) aborts on the updated-row count and changes nothing", async (pool) => {
  await pool.query(`
    create function dune.skip_one() returns trigger language plpgsql as $$ begin if new.id = 9 then return null; end if; return new; end $$;
    create trigger skip_one before update on dune.items for each row execute function dune.skip_one();`);
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 3 }).fix), /updated 2 of 3 rows/);
  assert.deepEqual(await rows(pool), before);
  assert.equal(await backupExists(pool), false);
});

inDatabase("FIX refuses to run twice and leaves the first backup alone", async (pool) => {
  await runFile(pool, generate({ expect: 3 }).fix);
  const after = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 1 }).fix), /A repair was already run/);
  assert.deepEqual(await rows(pool), after);
  assert.equal(await backupCount(pool), 3);
});

inDatabase("ROLLBACK skips a row that changed after FIX or changed template, and restores the others", async (pool) => {
  await runFile(pool, generate({ expect: 3 }).fix);
  await pool.query("update dune.items set volume_override = 7 where id = 1; update dune.items set template_id = 'Corpse' where id = 10");
  await runFile(pool, generate().rollback);
  const now = Object.fromEntries((await rows(pool)).map((r) => [r.id, r.volume_override]));
  assert.equal(now[1], 7, "a row changed since FIX is left as it is");
  assert.equal(now[10], null, "a row whose template changed is left as it is");
  assert.equal(now[9], 1, "an unchanged row is restored");
});

inDatabase("ROLLBACK without a backup table says so and changes nothing", async (pool) => {
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate().rollback), /does not exist/);
  assert.deepEqual(await rows(pool), before);
});

inDatabase("another operator's catalog drives the rule: nothing qualifies when their catalog agrees with their rows", async (pool) => {
  const other = buildRepairSql({ items: [{ id: "Silicone", volume: 1 }, { id: "CobaltBar", volume: 1 }], suffix: SUFFIX, set: "null", expect: 0 });
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, other.fix), /Nothing to repair/);
  assert.deepEqual(await rows(pool), before);
});
