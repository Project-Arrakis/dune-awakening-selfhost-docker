import test from "node:test";
import assert from "node:assert/strict";
import { playerInventory, updateInventoryItem, updateTableRow } from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// Fork issue #1646 (part of #1615): edit follows the give rule. A give stores a grade only where an item
// takes one (0 to 5) and a durability only where the game's item table gives the item one; the inventory
// edit must not be a way round that ("edit my granite to grade 5"). One rule, the same functions as the
// give: itemTakesGrade, the grade range, the durability table. An UNCHANGED old value may stay, so a row
// stored before the rule can still be edited (its stack size) and cleared (grade 0); nothing already
// stored is rewritten.
// Real PostgreSQL, the same player fixture as the player give parity test.
const PLAYER_ACTOR = 123;
const BACKPACK = 9001;
const FULL = '{"FItemStackAndDurabilityStats":[[],{"MaxDurability":100,"DecayedMaxDurability":100,"CurrentDurability":100}]}';
const NONE = '{"FItemStackAndDurabilityStats":[[],{"DecayedMaxDurability":0}]}';

function withDatabase(t, run) {
  return withIsolatedDatabase(t, {
    namePrefix: "dune_inventory_edit_rule",
    unavailableLabel: "the inventory edit rule integration test"
  }, async (pool) => {
    await pool.query(`
      create schema dune;
      create table dune.actors(id bigint primary key, class text, owner_account_id bigint, properties jsonb);
      create table dune.player_state(id bigint, player_pawn_id bigint, account_id bigint, player_controller_id bigint, online_status text, character_name text);
      create table dune.inventories (
        id bigint primary key,
        actor_id bigint not null,
        inventory_type integer not null default 0,
        max_item_count integer not null,
        max_item_volume real not null default 0
      );
      create table dune.items (
        id bigint generated always as identity primary key,
        inventory_id bigint not null references dune.inventories(id) on delete cascade,
        template_id text not null,
        stack_size bigint not null check (stack_size > 0),
        quality_level bigint not null default 0,
        position_index bigint not null check (position_index >= 0),
        stats jsonb not null,
        volume_override real
      );
      insert into dune.actors values (${PLAYER_ACTOR}, 'PlayerCharacter', 44, '{}'::jsonb);
      insert into dune.player_state values (5, ${PLAYER_ACTOR}, 44, 55, 'Offline', 'Tester');
      insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values (${BACKPACK}, ${PLAYER_ACTOR}, 0, 40);
    `);
    return run(pool);
  });
}

let slot = 0;
async function addItem(pool, templateId, { grade = 0, stack = 10, stats = NONE } = {}) {
  const { rows } = await pool.query(
    "insert into dune.items (inventory_id, template_id, stack_size, quality_level, position_index, stats) values ($1, $2, $3, $4, $5, $6::jsonb) returning id::int as id",
    [BACKPACK, templateId, stack, grade, slot += 1, stats]);
  return rows[0].id;
}
const row = async (pool, id) => (await pool.query("select quality_level::int as grade, stack_size::int as stack, stats from dune.items where id = $1", [id])).rows[0];
const currentDurability = (r) => r.stats.FItemStackAndDurabilityStats[1].CurrentDurability;
const rowIdOf = (id) => JSON.stringify({ pk: { id } });

// The two routes that can write a grade on an existing item: the inventory edit and the generic row update.
const ROUTES = [
  ["the inventory edit", (db, id, values) => updateInventoryItem(db, PLAYER_ACTOR, id, values)],
  ["the generic row update", (db, id, values) => updateTableRow(db, "dune", "items", rowIdOf(id), values)]
];

for (const [path, edit] of ROUTES) {
  test(`real PostgreSQL: ${path}: a resource cannot be edited to grade 5 (nothing is written)`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const id = await addItem(pool, "ScrapMetal");
      await assert.rejects(() => edit(db, id, { quality_level: 5 }), /takes no grade/i);
      await assert.rejects(() => edit(db, id, { quality_level: "3" }), /takes no grade/i);
      assert.equal((await row(pool, id)).grade, 0);
    });
  });

  test(`real PostgreSQL: ${path}: a sword can be edited to grade 3, and a grade above 5 is refused`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const id = await addItem(pool, "AtreLMG1", { stats: FULL });
      await edit(db, id, { quality_level: 3 });
      assert.equal((await row(pool, id)).grade, 3);
      for (const grade of [6, 1000000, -1]) await assert.rejects(() => edit(db, id, { quality_level: grade }), /grade/i);
      assert.equal((await row(pool, id)).grade, 3);
    });
  });

  test(`real PostgreSQL: ${path}: an old granite already at grade 5 can change its stack size, keep its grade, or be cleared to 0`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const id = await addItem(pool, "ScrapMetal", { grade: 5 });
      await edit(db, id, { stack_size: 9 });
      assert.deepEqual({ ...await row(pool, id), stats: undefined }, { grade: 5, stack: 9, stats: undefined });
      await edit(db, id, { stack_size: 8, quality_level: 5 });
      assert.deepEqual({ ...await row(pool, id), stats: undefined }, { grade: 5, stack: 8, stats: undefined });
      await edit(db, id, { quality_level: 0 });
      assert.equal((await row(pool, id)).grade, 0);
      await assert.rejects(() => edit(db, id, { quality_level: 5 }), /takes no grade/i);
    });
  });
}

test("real PostgreSQL: the inventory edit refuses a current durability on an item the table gives none, but keeps an unchanged old value", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    // An old row from before #1634: a resource stored with 100/100 durability.
    const id = await addItem(pool, "ScrapMetal", { stats: FULL });
    await assert.rejects(() => updateInventoryItem(db, PLAYER_ACTOR, id, { current_durability: 50 }), /no durability/i);
    assert.equal(currentDurability(await row(pool, id)), 100);
    await updateInventoryItem(db, PLAYER_ACTOR, id, { current_durability: 100, stack_size: 7 });
    assert.equal((await row(pool, id)).stack, 7);
  });
});

test("real PostgreSQL: the inventory edit lets a durable item's current durability change within its stored maximum", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const id = await addItem(pool, "AtreLMG1", { stats: FULL });
    await updateInventoryItem(db, PLAYER_ACTOR, id, { current_durability: 60 });
    assert.equal(currentDurability(await row(pool, id)), 60);
    await assert.rejects(() => updateInventoryItem(db, PLAYER_ACTOR, id, { current_durability: 150 }), /durability/i);
    assert.equal(currentDurability(await row(pool, id)), 60);
  });
});

test("real PostgreSQL: the player inventory rows say whether an item takes a grade and a durability (the edit cell reads it)", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    await addItem(pool, "ScrapMetal");
    await addItem(pool, "AtreLMG1", { stats: FULL });
    const { rows } = await playerInventory(db, PLAYER_ACTOR);
    const by = Object.fromEntries(rows.map((r) => [r.template_id, [r.takes_grade, r.takes_durability]]));
    assert.deepEqual(by, { ScrapMetal: [false, false], AtreLMG1: [true, true] });
  });
});

test("real PostgreSQL: the inventory edit does not judge an item id the shipped catalog does not know (a newer game build)", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const id = await addItem(pool, "FutureBuildItem_Xyz", { stats: FULL });
    await updateInventoryItem(db, PLAYER_ACTOR, id, { quality_level: 3, current_durability: 60 });
    const after = await row(pool, id);
    assert.equal(after.grade, 3);
    assert.equal(currentDurability(after), 60);
  });
});
