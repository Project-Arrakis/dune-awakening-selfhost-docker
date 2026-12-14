import test from "node:test";
import assert from "node:assert/strict";
import { updateInventoryItem, playerInventoryAll, withTakesGrade } from "../src/duneDb.js";
import { listCatalogItems } from "../src/adminCatalog.js";
import { fileURLToPath } from "node:url";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// Fork issue #1640: the inventory edit route no longer sets a grade or a durability that has no meaning
// for the item. Real PostgreSQL. A grade is meaningful on augments, items with augment slots and
// schematics (itemTakesGrade); a durability is meaningful where the game's item table says the item has
// one (item-durability.json). A value an old row already holds may stay, so such a row can be saved or cleaned up.
const PLAYER_ACTOR = 123;
const BACKPACK = 9001;
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const FULL = { CurrentDurability: 100, MaxDurability: 100, DecayedMaxDurability: 100 };

function withDatabase(t, run) {
  return withIsolatedDatabase(t, {
    namePrefix: "dune_inventory_edit_rules",
    unavailableLabel: "the inventory edit rules integration test"
  }, async (pool) => {
    await pool.query(`
      create schema dune;
      create table dune.actors(id bigint primary key, class text, owner_account_id bigint, properties jsonb);
      create table dune.player_state(id bigint, player_pawn_id bigint, account_id bigint, player_controller_id bigint, online_status text, character_name text);
      create table dune.inventories (id bigint primary key, actor_id bigint not null, inventory_type integer not null default 0, max_item_count integer not null, max_item_volume real not null default 0);
      create table dune.items (
        id bigint generated always as identity primary key,
        inventory_id bigint not null references dune.inventories(id) on delete cascade,
        template_id text not null, stack_size bigint not null check (stack_size > 0),
        quality_level bigint not null default 0, position_index bigint not null check (position_index >= 0),
        stats jsonb not null, volume_override real
      );
      insert into dune.actors values (${PLAYER_ACTOR}, 'PlayerCharacter', 44, '{}'::jsonb);
      insert into dune.player_state values (5, ${PLAYER_ACTOR}, 44, 55, 'Offline', 'Tester');
      insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values (${BACKPACK}, ${PLAYER_ACTOR}, 0, 40);
    `);
    return run(pool);
  });
}

let slot = 0;
async function addItem(pool, templateId, { quality = 0, stats = { FItemStackAndDurabilityStats: [[], FULL] } } = {}) {
  const { rows } = await pool.query(
    "insert into dune.items (inventory_id, template_id, stack_size, quality_level, position_index, stats) values ($1, $2, 1, $3, $4, $5::jsonb) returning id",
    [BACKPACK, templateId, quality, slot++, JSON.stringify(stats)]);
  return Number(rows[0].id);
}
const row = async (pool, id) => (await pool.query("select quality_level::int as q, stats from dune.items where id = $1", [id])).rows[0];

test("real PostgreSQL: edit refuses a new grade on a resource and leaves the row alone", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const id = await addItem(pool, "ScrapMetal", { stats: { FItemStackAndDurabilityStats: [[], { DecayedMaxDurability: 0 }] } });
    await assert.rejects(() => updateInventoryItem(db, PLAYER_ACTOR, id, { quality_level: 5 }), /takes no grade|grade/i);
    assert.equal((await row(pool, id)).q, 0);
  });
});

test("real PostgreSQL: edit keeps a grade an old row already holds, and can clear it to 0", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const id = await addItem(pool, "ScrapMetal", { quality: 5 });
    await updateInventoryItem(db, PLAYER_ACTOR, id, { quality_level: 5, stack_size: 3 });
    assert.equal((await row(pool, id)).q, 5);
    await updateInventoryItem(db, PLAYER_ACTOR, id, { quality_level: 0 });
    assert.equal((await row(pool, id)).q, 0);
  });
});

test("real PostgreSQL: edit sets a grade 0 to 5 on gear that takes one and refuses 6", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const gear = await addItem(pool, "AtreLMG1");
    const schematic = await addItem(pool, "Assassin_Light06_Unique_Top_Schematic", { stats: { FItemStackAndDurabilityStats: [[], { DecayedMaxDurability: 0 }] } });
    await updateInventoryItem(db, PLAYER_ACTOR, gear, { quality_level: 3 });
    await updateInventoryItem(db, PLAYER_ACTOR, schematic, { quality_level: 4 });
    assert.equal((await row(pool, gear)).q, 3);
    assert.equal((await row(pool, schematic)).q, 4);
    await assert.rejects(() => updateInventoryItem(db, PLAYER_ACTOR, gear, { quality_level: 6 }), /grade|0.*5/i);
    assert.equal((await row(pool, gear)).q, 3);
  });
});

test("real PostgreSQL: edit refuses a current durability on an item the game table gives none, and allows it where it has one", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const resource = await addItem(pool, "ScrapMetal"); // an old row with 100/100 written by the old player give
    const gear = await addItem(pool, "AtreLMG1");
    await assert.rejects(() => updateInventoryItem(db, PLAYER_ACTOR, resource, { current_durability: 50 }), /no durability/i);
    assert.equal((await row(pool, resource)).stats.FItemStackAndDurabilityStats[1].CurrentDurability, 100);
    await updateInventoryItem(db, PLAYER_ACTOR, gear, { current_durability: 50 });
    assert.equal((await row(pool, gear)).stats.FItemStackAndDurabilityStats[1].CurrentDurability, 50);
  });
});

test("real PostgreSQL: the player inventory rows say whether an item takes a grade", async (t) => {
  await withDatabase(t, async (pool) => {
    await addItem(pool, "ScrapMetal");
    await addItem(pool, "AtreLMG1");
    await addItem(pool, "Assassin_Light06_Unique_Top_Schematic");
    const { rows } = await playerInventoryAll(pgTransactionalDb(pool), PLAYER_ACTOR);
    const byTemplate = Object.fromEntries(rows.map((r) => [r.template_id, r.takes_grade]));
    assert.deepEqual(byTemplate, { ScrapMetal: false, AtreLMG1: true, Assassin_Light06_Unique_Top_Schematic: true });
  });
});

test("catalog rows carry takesGrade from the same rule as the give paths", () => {
  const byId = Object.fromEntries(withTakesGrade(listCatalogItems(REPO_ROOT, { limit: 10000 })).map((r) => [r.id, r.takesGrade]));
  assert.equal(byId.ScrapMetal, false);
  assert.equal(byId.AtreLMG1, true);
  assert.equal(byId.Assassin_Light06_Unique_Top, true);
  assert.equal(byId.Assassin_Light06_Unique_Top_Schematic, true);
});
