// Fork issue #1742: a blueprint import (and a community install, which runs the same function) writes one Solido Replicator item
// into the player's backpack, so it asks the shared backpack capacity decision the give routes ask, before it writes anything.
// Real PostgreSQL: a refusal writes no item and no blueprint rows, a failure after the item was inserted rolls everything back,
// a stored limit of 0 is not enforced (no invented 40), and a backpack that is full by volume refuses.
import test from "node:test";
import assert from "node:assert/strict";
import { importBlueprint } from "../src/blueprints.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

const PAWN = 5001;
const BACKPACK = 100;

const SCHEMA = `
  create schema dune;
  create sequence dune.items_id_seq;
  create table dune.inventories (id bigint primary key, actor_id bigint, inventory_type integer, max_item_count integer, max_item_volume real);
  create table dune.items (
    id bigint primary key default nextval('dune.items_id_seq'),
    inventory_id bigint references dune.inventories(id) on delete cascade,
    stack_size bigint not null, position_index bigint not null, template_id text not null,
    stats jsonb not null, quality_level bigint not null default 0, volume_override real
  );
  create table dune.player_state (player_pawn_id bigint, online_status text);
  create table dune.building_blueprints (id bigserial primary key, item_id bigint, player_id bigint, building_blueprint_map text);
  create table dune.building_blueprint_instances (
    building_blueprint_id bigint not null, instance_id integer not null, building_type text not null,
    transform real[] not null, hologram boolean, provides_stability boolean, health integer,
    constraint no_poison check (building_type <> 'poison')
  );
  create table dune.building_blueprint_placeables (building_blueprint_id bigint not null, placeable_id integer not null, building_type text not null, transform real[] not null, hologram boolean);
  create table dune.building_blueprint_pentashields (building_blueprint_id bigint not null, placeable_id integer not null, scale smallint[] not null);
  insert into dune.player_state values (${PAWN}, 'Offline');
`;

const FILE = { name: "Capacity Test", instances: [{ instance_id: 1, building_type: "foundation", x: 0, y: 0, z: 0, rotation: 0 }] };
const POISONED = { name: "Poisoned", instances: [{ instance_id: 1, building_type: "foundation", x: 0, y: 0, z: 0, rotation: 0 }, { instance_id: 2, building_type: "poison", x: 1, y: 0, z: 0, rotation: 0 }] };

async function withBackpack(t, { maxItemCount, maxItemVolume, rows = [] }, run) {
  await withIsolatedDatabase(t, { namePrefix: "dune_blueprint_capacity", unavailableLabel: "the blueprint capacity integration test" }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query("insert into dune.inventories values ($1, $2, 0, $3, $4)", [BACKPACK, PAWN, maxItemCount, maxItemVolume]);
    for (const [index, row] of rows.entries()) {
      await pool.query(
        "insert into dune.items (inventory_id, stack_size, position_index, template_id, stats, volume_override) values ($1, $2, $3, $4, '{}'::jsonb, $5)",
        [BACKPACK, row.stack ?? 1, index, row.template ?? "ScrapMetal", row.volume ?? null]);
    }
    const counts = async () => Object.fromEntries(await Promise.all(["items", "building_blueprints", "building_blueprint_instances"].map(async (table) =>
      [table, Number((await pool.query(`select count(*) as n from dune.${table}`)).rows[0].n)])));
    await run({ pool, db: pgTransactionalDb(pool), counts });
  });
}

const rows = (count) => Array.from({ length: count }, () => ({ template: "ScrapMetal" }));

test("real PostgreSQL: a backpack with a free slot takes one Solido Replicator item and its blueprint rows", async (t) => {
  await withBackpack(t, { maxItemCount: 5, maxItemVolume: 100, rows: rows(4) }, async ({ pool, db, counts }) => {
    const before = await counts();
    const result = await importBlueprint(db, PAWN, FILE, "capacity-test.json");
    assert.equal(result.ok, true);
    const after = await counts();
    assert.equal(after.items, before.items + 1);
    assert.equal(after.building_blueprints, 1);
    assert.equal(after.building_blueprint_instances, 1);
    const item = (await pool.query("select inventory_id, template_id, stack_size, position_index from dune.items where id = $1", [result.itemId])).rows[0];
    assert.equal(Number(item.inventory_id), BACKPACK);
    assert.equal(item.template_id, "BuildingBlueprint_CopyDevice");
    assert.equal(Number(item.stack_size), 1);
    assert.equal(Number(item.position_index), 4, "one past the highest position, as before");
  });
});

test("real PostgreSQL: a backpack full by slots refuses with the shared text and writes nothing", async (t) => {
  await withBackpack(t, { maxItemCount: 4, maxItemVolume: 100, rows: rows(4) }, async ({ db, counts }) => {
    const before = await counts();
    await assert.rejects(importBlueprint(db, PAWN, FILE, "capacity-test.json"),
      (error) => /Not enough free backpack slots for BuildingBlueprint_CopyDevice/.test(error.message) && error.capacity === true);
    assert.deepEqual(await counts(), before, "no item row, no blueprint row, no instance row");
  });
});

test("real PostgreSQL: a stored slot limit of 0 or none is not enforced: no invented limit of 40", async (t) => {
  for (const maxItemCount of [0, null]) {
    await withBackpack(t, { maxItemCount, maxItemVolume: 0, rows: rows(60) }, async ({ db, counts }) => {
      const before = await counts();
      const result = await importBlueprint(db, PAWN, FILE, "capacity-test.json");
      assert.equal(result.ok, true, `max_item_count ${maxItemCount}`);
      assert.equal((await counts()).items, before.items + 1);
    });
  }
});

test("real PostgreSQL: a backpack full by volume refuses, and one with room for 0.2 takes it", async (t) => {
  // The Solido Replicator takes 0.2 of volume (the item data) and a stack of one.
  await withBackpack(t, { maxItemCount: 40, maxItemVolume: 1, rows: [{ template: "ScrapMetal", volume: 0.9 }] }, async ({ db, counts }) => {
    const before = await counts();
    await assert.rejects(importBlueprint(db, PAWN, FILE, "capacity-test.json"),
      (error) => /Not enough backpack volume for BuildingBlueprint_CopyDevice/.test(error.message) && error.capacity === true);
    assert.deepEqual(await counts(), before, "a volume refusal writes nothing");
  });
  await withBackpack(t, { maxItemCount: 40, maxItemVolume: 1, rows: [{ template: "ScrapMetal", volume: 0.75 }] }, async ({ db, counts }) => {
    const before = await counts();
    assert.equal((await importBlueprint(db, PAWN, FILE, "capacity-test.json")).ok, true);
    assert.equal((await counts()).items, before.items + 1);
  });
});

test("real PostgreSQL: a failure after the item was inserted rolls the item and every blueprint row back", async (t) => {
  await withBackpack(t, { maxItemCount: 5, maxItemVolume: 100, rows: rows(2) }, async ({ db, counts }) => {
    const before = await counts();
    await assert.rejects(importBlueprint(db, PAWN, POISONED, "poisoned.json"), /no_poison/);
    assert.deepEqual(await counts(), before, "the item row, the blueprint row and the first instance are gone");
  });
});

test("real PostgreSQL: a missing backpack keeps its own error and writes nothing", async (t) => {
  await withBackpack(t, { maxItemCount: 5, maxItemVolume: 100 }, async ({ pool, db, counts }) => {
    await pool.query("delete from dune.inventories");
    const before = await counts();
    await assert.rejects(importBlueprint(db, PAWN, FILE, "capacity-test.json"), /Inventory not found for player pawn 5001/);
    assert.deepEqual(await counts(), before);
  });
});
