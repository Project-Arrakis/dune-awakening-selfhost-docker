import test from "node:test";
import assert from "node:assert/strict";
import { buildRepairSql, catalogUnitVolumes, backupTableName } from "../scripts/volume-override-repair-sql.mjs";
import { withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// Fork issue #1697: the generated FIND, FIX and ROLLBACK files, run for real on PostgreSQL.
const CATALOG = [
  { id: "Silicone", volume: 0.1 },
  { id: "CobaltBar", volume: 0.5 },
  { id: "Corpse", volume: 75 },
  { id: "NoVolumeItem" },
  { id: "Bad'Id", volume: 1 }
];
const SUFFIX = "t1";
const BACKUP = backupTableName(SUFFIX);
const generate = (options = {}) => buildRepairSql({ items: CATALOG, suffix: SUFFIX, ...options });

async function seed(pool) {
  await pool.query(`
    create schema if not exists dune;
    create table dune.items (id serial primary key, template_id text not null, stack_size int not null, volume_override real);
    insert into dune.items (template_id, stack_size, volume_override) values
      ('Silicone', 500, 1.0),      -- stale copy of the old catalog value: repair
      ('Silicone', 250, 0.1),      -- correct
      ('Silicone', 400, null),     -- the game's own row: untouched
      ('Corpse', 1, 38),          -- game-written decay, stack 1: left alone
      ('Corpse', 1, 100),         -- above the catalog but stack 1: left alone
      ('CobaltBar', 100, 0.2),     -- below the catalog: left alone
      ('NoVolumeItem', 10, 5),     -- no catalog volume: left alone
      ('NotInCatalog', 10, 5),     -- unknown template: left alone
      ('CobaltBar', 30, 1.0)       -- stale copy: repair`);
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

// Runs a generated file on one connection the way psql would; an error leaves nothing open.
async function runFile(pool, sql) {
  const client = await pool.connect();
  try {
    return await client.query(sql);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
const backupExists = async (pool) => (await pool.query("select to_regclass($1) as t", [BACKUP])).rows[0].t !== null;

test("the generator keeps only catalog items with a safe id and a volume, and rejects bad options", () => {
  assert.deepEqual([...catalogUnitVolumes(CATALOG).keys()], ["Silicone", "CobaltBar", "Corpse"]);
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: "x y" }), /--suffix/);
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: SUFFIX, set: "zero" }), /--set/);
  assert.throws(() => buildRepairSql({ items: CATALOG, suffix: SUFFIX, expect: -1 }), /--expect/);
  assert.throws(() => buildRepairSql({ items: [{ id: "A" }], suffix: SUFFIX }), /no item with a volume/);
  const { find, fix, rollback } = generate({ expect: 2 });
  assert.match(find, /BEGIN READ ONLY;[\s\S]*ROLLBACK;\s*$/);
  assert.doesNotMatch(find, /\b(update|insert|delete|create|drop|alter)\b/i, "FIND is read-only SQL");
  assert.match(fix, /FIND counted 2/);
  assert.match(rollback, /volume_override_repair_backup_t1/);
});

inDatabase("FIND lists what it would repair and counts the rows it leaves alone, without writing", async (pool) => {
  const before = await rows(pool);
  const result = await runFile(pool, generate().find);
  const perTemplate = result.find((r) => r.fields?.some((f) => f.name === "rows_to_repair"));
  assert.deepEqual(perTemplate.rows.map((r) => [r.template_id, Number(r.rows_to_repair)]), [["CobaltBar", 1], ["Silicone", 1]]);
  const classes = result.find((r) => r.fields?.some((f) => f.name === "class"));
  const byClass = Object.fromEntries(classes.rows.map((r) => [r.class, Number(r.rows)]));
  assert.deepEqual(byClass, {
    "TO REPAIR: override above catalog": 2,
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
  await runFile(pool, generate({ expect: 2 }).fix);
  const after = await rows(pool);
  const changed = after.filter((row, i) => row.volume_override !== before[i].volume_override).map((row) => row.id);
  assert.deepEqual(changed, [1, 9], "exactly the two stale rows changed");
  assert.deepEqual(after.filter((r) => changed.includes(r.id)).map((r) => r.volume_override), [null, null]);
  assert.equal(Number((await pool.query(`select count(*) from ${BACKUP}`)).rows[0].count), 2);
  await runFile(pool, generate().rollback);
  assert.deepEqual(await rows(pool), before, "ROLLBACK restores the rows byte for byte");
});

inDatabase("FIX --set catalog writes the catalog per-unit volume", async (pool) => {
  await runFile(pool, generate({ set: "catalog", expect: 2 }).fix);
  const values = (await rows(pool)).filter((r) => [1, 9].includes(r.id)).map((r) => r.volume_override);
  assert.deepEqual(values, [0.1, 0.5]);
});

inDatabase("FIX aborts and changes nothing when the count differs from the FIND count", async (pool) => {
  await pool.query("insert into dune.items (template_id, stack_size, volume_override) values ('Silicone', 50, 1.0)");
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 2 }).fix), /FIND counted 2/);
  assert.deepEqual(await rows(pool), before);
  assert.equal(await backupExists(pool), false, "the backup table was rolled back too");
});

inDatabase("FIX generated without --expect refuses to run", async (pool) => {
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate().fix), /generated without --expect/);
  assert.deepEqual(await rows(pool), before);
});

inDatabase("a failure in the middle of the update leaves nothing changed, backup table included", async (pool) => {
  await pool.query(`
    create function dune.boom() returns trigger language plpgsql as $$ begin if new.id = 9 then raise exception 'injected failure'; end if; return new; end $$;
    create trigger boom before update on dune.items for each row execute function dune.boom();`);
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 2 }).fix), /injected failure/);
  assert.deepEqual(await rows(pool), before, "the first row's update was rolled back with the failure");
  assert.equal(await backupExists(pool), false);
});

inDatabase("FIX refuses to run twice and leaves the first backup alone", async (pool) => {
  await runFile(pool, generate({ expect: 2 }).fix);
  const after = await rows(pool);
  await assert.rejects(() => runFile(pool, generate({ expect: 0 }).fix), /already exists/);
  assert.deepEqual(await rows(pool), after);
  assert.equal(Number((await pool.query(`select count(*) from ${BACKUP}`)).rows[0].count), 2);
});

inDatabase("ROLLBACK skips a row that changed after FIX and restores the others", async (pool) => {
  await runFile(pool, generate({ expect: 2 }).fix);
  await pool.query("update dune.items set volume_override = 7 where id = 1");
  await runFile(pool, generate().rollback);
  const now = Object.fromEntries((await rows(pool)).map((r) => [r.id, r.volume_override]));
  assert.equal(now[1], 7, "a row changed since FIX is left as it is");
  assert.equal(now[9], 1, "an unchanged row is restored");
});

inDatabase("ROLLBACK without a backup table says so and changes nothing", async (pool) => {
  const before = await rows(pool);
  await assert.rejects(() => runFile(pool, generate().rollback), /does not exist/);
  assert.deepEqual(await rows(pool), before);
});

inDatabase("another operator's catalog drives the rule: nothing qualifies when their catalog agrees with their rows", async (pool) => {
  const other = buildRepairSql({ items: [{ id: "Silicone", volume: 1 }, { id: "CobaltBar", volume: 1 }], suffix: SUFFIX, expect: 0 });
  const before = await rows(pool);
  await runFile(pool, other.fix);
  assert.deepEqual(await rows(pool), before);
});
