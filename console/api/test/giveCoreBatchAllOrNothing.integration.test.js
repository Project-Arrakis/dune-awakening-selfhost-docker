import test from "node:test";
import assert from "node:assert/strict";
import { giveMultipleItemsToBaseContainer } from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BUILDING_ACTOR, CHEST } from "../test-support/baseContainerFixture.js";
import { resetBaseFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615, behaviour step (d): the base batch give is all or nothing. Fixtures as in giveCorePhase2a:
// CHEST is a 45-slot storage chest holding ScrapMetal 500 (slot 0), MagnetiteOre 200 (slot 1) and ScrapMetal 400
// (slot 2), 195 volume by the catalog. The golden file pins the single refusals; these tests pin the all-or-nothing
// guarantee itself: an item that fits is NOT written when a later item does not, the first item that does not fit
// is the one named, an exact fit is still accepted, and a refusal runs no write statement and no position read.
const CHEST_INVENTORY = CHEST * 10;

function inDatabase(name, run) {
  test(name, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_give_core_d", unavailableLabel: "the give-core batch all-or-nothing tests" }, async (pool) => {
      await resetBaseFixture(pool);
      await run(pool);
    });
  });
}

const chest = (pool, assignments) => pool.query(`update dune.inventories set ${assignments} where id = ${CHEST_INVENTORY}`);
const makeTyped = (pool) => pool.query(`update dune.placeables set building_type = 'C4OreContainer_Placeable' where id = ${CHEST}`);
const chestRows = async (pool) => (await snapshotRows(pool))
  .filter((row) => row.inventory_id === CHEST_INVENTORY)
  .map((row) => `${row.template_id}@${row.position_index}x${row.stack_size}`);
const SEED_ROWS = ["ScrapMetal@0x500", "MagnetiteOre@1x200", "ScrapMetal@2x400"];

const SCRAP = (quantity) => ({ templateId: "ScrapMetal", quantity, itemVolume: 0.15 });
const COPPER = (quantity) => ({ templateId: "CopperBar", quantity, itemVolume: 0.25 });
const batch = (db, items) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items });

function recording(pool) {
  const real = pgTransactionalDb(pool);
  const statements = [];
  const db = {
    query: real.query,
    transaction: (fn) => real.transaction((tx) => fn({
      query: (text, values) => {
        statements.push(String(text));
        return tx.query(text, values);
      }
    }))
  };
  return { db, statements };
}
const writes = (statements) => statements.filter((text) => /^\s*(insert|update|delete)\b/i.test(text));
const positionReads = (statements) => statements.filter((text) => /^\s*select position_index from dune\.items where inventory_id = \$1\s*$/.test(text)
  || /coalesce\(max\(position_index\), -1\)::int \+ 1/.test(text));

// 3.0 volume left (198 used of 201): ten Salvaged Metal fit whole (1.5), fifty do not.
inDatabase("real PostgreSQL (d): an item that fits is not written when a later item does not (volume)", async (pool) => {
  await chest(pool, "max_item_count = 45, max_item_volume = 198");
  const { db, statements } = recording(pool);
  await assert.rejects(
    () => batch(db, [SCRAP(10), SCRAP(50)]),
    /^Error: Nothing was given\. Item 2 \(Salvaged Metal\) exceeds the container volume limit\. Only 10 of 50 fit\.$/
  );
  assert.deepEqual(await chestRows(pool), SEED_ROWS, "the first item's row was not written either");
  assert.deepEqual(writes(statements), [], "no write statement ran");
  assert.deepEqual(positionReads(statements), [], "the refusal came before the position read");
});

inDatabase("real PostgreSQL (d): the first item that does not fit is the one named, whatever follows it", async (pool) => {
  await chest(pool, "max_item_count = 45, max_item_volume = 198");
  await assert.rejects(
    () => batch(pgTransactionalDb(pool), [SCRAP(10), COPPER(500), SCRAP(900)]),
    /^Error: Nothing was given\. Item 2 \(Copper Ingot\) exceeds the container volume limit\. Only \d+ of 500 fit\.$/
  );
  assert.deepEqual(await chestRows(pool), SEED_ROWS);
});

inDatabase("real PostgreSQL (d): an item that fits is not written when a later item finds no slot", async (pool) => {
  await chest(pool, "max_item_count = 5, max_item_volume = 0");
  await assert.rejects(
    () => batch(pgTransactionalDb(pool), [SCRAP(25), COPPER(10), { templateId: "AtreLMG1", quantity: 1, itemVolume: 5 }]),
    /^Error: Nothing was given\. Item 3 \(Atreides LMG\) exceeds free slots\. Only 0 of 1 fit\.$/
  );
  assert.deepEqual(await chestRows(pool), SEED_ROWS);
});

inDatabase("real PostgreSQL (d): a typed container refuses the whole batch for one item it does not accept, and writes nothing for the accepted ones", async (pool) => {
  await makeTyped(pool);
  await chest(pool, "max_item_count = 10, max_item_volume = 1000");
  const { db, statements } = recording(pool);
  await assert.rejects(
    () => batch(db, [COPPER(5), { templateId: "SpiceSand", quantity: 5, itemVolume: 0.15 }]),
    /^Error: Nothing was given\. Item 2 is not allowed\. Spice Sand \(SpiceSand\) is not on the allowed-item list of /
  );
  assert.deepEqual(await chestRows(pool), SEED_ROWS);
  assert.deepEqual(writes(statements), []);
});

inDatabase("real PostgreSQL (d): an exact fit by volume and by slots is accepted whole", async (pool) => {
  // 6.0 volume left (195 used of 201) = exactly 40 Salvaged Metal; 2 free slots (3 used of 5): one stack each.
  await chest(pool, "max_item_count = 5, max_item_volume = 201");
  const result = await batch(pgTransactionalDb(pool), [SCRAP(20), SCRAP(20)]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map((entry) => [entry.requested, entry.given, entry.clamped, entry.attempted]), [[20, 20, false, true], [20, 20, false, true]]);
  assert.equal("skippedNotAccepted" in result, false);
  assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@3x20", "ScrapMetal@4x20"]);
});

// A failure during the insert pass (after the pre-flight passed) rolls the whole batch back: the failure lands on the
// SECOND item's insert, so the first item's row must be gone too.
inDatabase("real PostgreSQL (d): a failure at the second item's insert rolls back the first item's row", async (pool) => {
  await chest(pool, "max_item_count = 45, max_item_volume = 1000");
  const real = pgTransactionalDb(pool);
  let inserts = 0;
  const db = {
    query: real.query,
    transaction: (fn) => real.transaction((tx) => fn({
      query: async (text, values) => {
        if (/insert into dune\.items/i.test(String(text)) && ++inserts === 2) throw new Error("injected failure at the second insert");
        return tx.query(text, values);
      }
    }))
  };
  await assert.rejects(() => batch(db, [SCRAP(10), COPPER(10)]), /injected failure at the second insert/);
  assert.equal(inserts, 2, "the first insert ran and the second failed");
  assert.deepEqual(await chestRows(pool), SEED_ROWS, "the first item's row was rolled back");
});
