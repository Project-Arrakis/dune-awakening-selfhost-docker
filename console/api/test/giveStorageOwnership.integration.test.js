import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { fillItemToStorage, giveItemToStorage } from "../src/duneDb.js";
import { pgTransactionalDb } from "../test-support/pgIntegrationDb.js";
import { CHEST, GENERATOR, ORPHAN_PLACEABLE, REFINERY, withBaseContainerDatabase } from "../test-support/baseContainerFixture.js";

// Fork issue #1638 (decision 5 of #1615): the Storage-tab give and fill take a bare actor id. Like the
// base routes they must prove the id is a Storage container that belongs to a base before they write.
// Real PostgreSQL, the shared base-container fixture: CHEST is a storage chest at a base, GENERATOR and
// REFINERY are other kinds of placeable at the same base, ORPHAN_PLACEABLE is a storage chest that belongs
// to no base. A player's backpack is an inventory of an actor that is no placeable at all.
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const PLAYER_ACTOR = 9100;

function withDatabase(t, run) {
  return withBaseContainerDatabase(t, {
    namePrefix: "dune_give_storage_owner",
    unavailableLabel: "the Storage give ownership integration test"
  }, async (pool) => {
    await pool.query("alter table dune.items add column if not exists volume_override real");
    await pool.query("alter table dune.inventories add column if not exists max_item_volume real");
    await pool.query(`
      insert into dune.actors (id, map, partition_id) values (${PLAYER_ACTOR}, 'HaggaBasin', 3);
      insert into dune.inventories (id, actor_id, max_item_count) values (${PLAYER_ACTOR} * 10, ${PLAYER_ACTOR}, 40);
    `);
    return run(pool);
  });
}

const countIn = async (pool, actor) => Number((await pool.query(
  "select count(*) as n from dune.items i join dune.inventories inv on inv.id = i.inventory_id where inv.actor_id = $1", [actor])).rows[0].n);

const GIVE = { templateId: "ScrapMetal", quantity: 5 };

test("real PostgreSQL: the Storage give still works on a storage chest at a base", async (t) => {
  await withDatabase(t, async (pool) => {
    const before = await countIn(pool, CHEST);
    const result = await giveItemToStorage(pgTransactionalDb(pool), CHEST, GIVE);
    assert.equal(result.given, 5);
    assert.ok((await countIn(pool, CHEST)) > before);
  });
});

for (const [label, actor] of [
  ["a generator at the base (not a Storage container)", GENERATOR],
  ["a refinery at the base (Refining, not Storage)", REFINERY],
  ["a storage chest that belongs to no base", ORPHAN_PLACEABLE],
  ["a player's backpack (an actor that is no placeable)", PLAYER_ACTOR]
]) {
  test(`real PostgreSQL: the Storage give refuses ${label} and writes nothing`, async (t) => {
    await withDatabase(t, async (pool) => {
      const before = await countIn(pool, actor);
      await assert.rejects(() => giveItemToStorage(pgTransactionalDb(pool), actor, GIVE), /Storage container|not found|base/i);
      assert.equal(await countIn(pool, actor), before);
    });
  });

  test(`real PostgreSQL: the Storage fill refuses ${label} and writes nothing`, async (t) => {
    await withDatabase(t, async (pool) => {
      const before = await countIn(pool, actor);
      await assert.rejects(() => fillItemToStorage(pgTransactionalDb(pool), REPO_ROOT, actor, GIVE), /Storage container|not found|base/i);
      assert.equal(await countIn(pool, actor), before);
    });
  });
}

test("real PostgreSQL: the Storage give refuses a hologram (a ghost placeable) of a storage chest", async (t) => {
  await withDatabase(t, async (pool) => {
    await pool.query("update dune.placeables set is_hologram = true where id = $1", [CHEST]);
    const before = await countIn(pool, CHEST);
    await assert.rejects(() => giveItemToStorage(pgTransactionalDb(pool), CHEST, GIVE), /Storage container|not found|base/i);
    assert.equal(await countIn(pool, CHEST), before);
  });
});
