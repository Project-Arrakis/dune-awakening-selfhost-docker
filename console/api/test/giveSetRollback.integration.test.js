// A player give set that goes to the database is all or nothing (fork issue #1734): a failure after any inserted row of the set
// leaves no row at all, and the set says it was going to be delivered through the database. Real PostgreSQL, the real set
// runner and the real database grant; only the failure is injected (failingInsertDb.js).
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { giveItemToPlayer } from "../src/duneDb.js";
import { runGiveItemsSet } from "../src/giveItemsSet.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { INJECTED, failingOnInsert } from "../test-support/failingInsertDb.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const PLAYER_ACTOR = 123;
const BACKPACK = 9001;
const ITEMS = [{ itemId: "ScrapMetal", quantity: 2 }, { itemId: "Stone", quantity: 3 }, { itemId: "Stone", quantity: 4 }];
const TARGET = { online: false, actorId: String(PLAYER_ACTOR), actionId: "x" };

function withDatabase(t, run) {
  return withIsolatedDatabase(t, { namePrefix: "dune_give_set_rollback", unavailableLabel: "the give set rollback integration test" }, async (pool) => {
    await pool.query(`
      create schema dune;
      create table dune.actors(id bigint primary key, class text, owner_account_id bigint, properties jsonb);
      create table dune.player_state(id bigint, player_pawn_id bigint, account_id bigint, player_controller_id bigint, online_status text);
      create table dune.inventories (id bigint primary key, actor_id bigint not null, inventory_type integer not null default 0,
        max_item_count integer not null, max_item_volume real not null default 0);
      create table dune.items (id bigint generated always as identity primary key, inventory_id bigint not null references dune.inventories(id) on delete cascade,
        template_id text not null, stack_size bigint not null check (stack_size > 0), quality_level bigint not null default 0,
        position_index bigint not null check (position_index >= 0), stats jsonb not null, volume_override real);
      insert into dune.actors values (${PLAYER_ACTOR}, 'PlayerCharacter', 44, '{}'::jsonb);
      insert into dune.player_state values (5, ${PLAYER_ACTOR}, 44, 55, 'Offline');
      insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values (${BACKPACK}, ${PLAYER_ACTOR}, 0, 40);
    `);
    return run(pool);
  });
}

const runSet = (db) => runGiveItemsSet({
  ctx: { repoRoot: REPO_ROOT, mockMode: false, db },
  playerId: String(PLAYER_ACTOR),
  items: ITEMS,
  target: TARGET,
  grant: async (_playerId, _item, target, plan) => ({
    ok: true,
    operation: "dbGiveItemToPlayer",
    result: await giveItemToPlayer(db, target.actorId, {
      templateId: plan.resolved.itemId, quantity: plan.payload.quantity, quality: plan.databaseGrade,
      augments: plan.payload.augments, augmentQuality: plan.payload.augmentQuality
    }, plan.transaction)
  })
});

const rows = async (pool) => (await pool.query("select template_id, stack_size::int as n from dune.items order by id")).rows;

test("real PostgreSQL: a set for an offline player writes every item in one transaction and says database", async (t) => {
  await withDatabase(t, async (pool) => {
    const outcome = await runSet(pgTransactionalDb(pool));
    assert.equal(outcome.ok, true, JSON.stringify(outcome.body));
    assert.deepEqual(outcome.deliveries, ["database", "database", "database"]);
    assert.deepEqual(await rows(pool), [{ template_id: "ScrapMetal", n: 2 }, { template_id: "Stone", n: 3 }, { template_id: "Stone", n: 4 }]);
  });
});

for (const nth of [1, 2, 3]) {
  test(`real PostgreSQL: a failure after inserted row ${nth} of a set leaves no row at all`, async (t) => {
    await withDatabase(t, async (pool) => {
      const { db, seen } = failingOnInsert(pool, nth);
      const outcome = await runSet(db);
      assert.equal(seen.fired, true, `the failure was injected after insert statement ${nth} (saw ${seen.inserts})`);
      assert.equal(outcome.refused, true);
      assert.equal(outcome.status, 400);
      assert.match(outcome.body.error, new RegExp(`${INJECTED}.*Nothing was granted`));
      assert.deepEqual(await rows(pool), [], "all or nothing");
    });
  });
}

test("real PostgreSQL: a set too big for the backpack is refused before any row is written", async (t) => {
  await withDatabase(t, async (pool) => {
    await pool.query("update dune.inventories set max_item_count = 2");
    const outcome = await runSet(pgTransactionalDb(pool));
    assert.equal(outcome.refused, true);
    assert.match(outcome.body.error, /slot/i);
    assert.deepEqual(await rows(pool), []);
  });
});
