import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  addBaseContainerItem,
  fillItemToBaseContainer,
  fillItemToStorage,
  giveItemToBaseContainer,
  giveItemToPlayer,
  giveItemToStorage,
  giveMultipleItemsToBaseContainer
} from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BUILDING_ACTOR, CHEST } from "../test-support/baseContainerFixture.js";
import { PLAYER_ACTOR, resetBaseFixture, resetPlayerFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615 (one shared give core): every write path must roll back completely when any
// statement inside its transaction fails. Real PostgreSQL. The statement to fail is found by a stable
// fragment of its SQL text; the statement runs, then the injected error is thrown, so a failure after
// an insert leaves the row in the transaction when the error lands. Each case asserts that the
// injection really fired, that the call rejected with it, and that every row is exactly as before.
// (giveParity.integration.test.js holds the older "after the first insert" cases.)
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CHEST_INVENTORY = CHEST * 10;

const POINTS = {
  // Storage-tab ownership proof (requireStorageTabTarget).
  ownership: /for share of p/,
  // The Storage-tab target inventory read and lock.
  storageLock: /from dune\.inventories\s+where actor_id = \$1\s+order by id\s+limit 1\s+for update/,
  // The base ownership resolve and inventory lock (resolveOwnedStorageContainer, and the add's own copy).
  baseLock: /for update of inv/,
  // The player's backpack read and lock.
  playerLock: /where actor_id = \$1 and inventory_type = 0/,
  count: /select count\(\*\)::int as count from dune\.items where inventory_id = \$1/,
  volume: /select template_id, stack_size, (?:volume_override|null::real as volume_override) from dune\.items where inventory_id = \$1/,
  rollPayload: /stats \? 'FAugmentItemStats'/,
  insert: /insert into dune\.items/
};

function injecting(pool, pattern, occurrence) {
  const real = pgTransactionalDb(pool);
  const state = { hits: 0, fired: false };
  const db = {
    query: real.query,
    transaction: (fn) => real.transaction((tx) => fn({
      query: async (text, values) => {
        const result = await tx.query(text, values);
        if (pattern.test(String(text))) {
          state.hits += 1;
          if (state.hits === occurrence) {
            state.fired = true;
            throw new Error("injected failure in the give-core characterization");
          }
        }
        return result;
      }
    }))
  };
  return { db, state };
}

// A volume-capped chest (1000, 195 used) so the volume read runs, 45 slots, 3 used.
const volumeCapped = (pool) => pool.query(`update dune.inventories set max_item_volume = 1000 where id = ${CHEST_INVENTORY}`);
const SCRAP_1200 = { templateId: "ScrapMetal", quantity: 1200, itemVolume: 0.15 };
const AUGMENT = { templateId: "T6_Augment_Acuracy1", quantity: 1, quality: 3, itemVolume: 0.5 };

const MODES = {
  "storage give": { reset: resetBaseFixture, setup: volumeCapped, call: (db, request) => giveItemToStorage(db, CHEST, request), lock: "storageLock", ownership: true },
  "base give": { reset: resetBaseFixture, setup: volumeCapped, call: (db, request) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, request), lock: "baseLock" },
  "storage fill": { reset: resetBaseFixture, setup: volumeCapped, call: (db, request) => fillItemToStorage(db, REPO_ROOT, CHEST, request), lock: "storageLock", ownership: true },
  "base fill": { reset: resetBaseFixture, setup: volumeCapped, call: (db, request) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, request), lock: "baseLock" },
  "batch give": { reset: resetBaseFixture, setup: volumeCapped, call: (db, request) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items: [SCRAP_1200, request] }), lock: "baseLock", secondItem: true },
  // The add places one row of at most one stack, so there is no second insert to fail.
  "add": { reset: resetBaseFixture, setup: volumeCapped, call: (db, request) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { ...request, itemId: request.templateId, templateId: undefined, itemVolume: undefined }), lock: "baseLock", noSecondInsert: true },
  // The player give has no volume check, so there is no volume read to fail.
  "player give": { reset: resetPlayerFixture, setup: null, call: (db, request) => giveItemToPlayer(db, PLAYER_ACTOR, { ...request, itemVolume: undefined }), lock: "playerLock", noVolume: true }
};

const CASES = [];
for (const [mode, spec] of Object.entries(MODES)) {
  if (spec.ownership) CASES.push([mode, "the Storage-tab ownership proof", "ownership", 1, SCRAP_1200]);
  CASES.push([mode, "the target lock / resolve query", spec.lock, 1, SCRAP_1200]);
  CASES.push([mode, "the item count query", "count", 1, SCRAP_1200]);
  if (!spec.noVolume) CASES.push([mode, "the volume-state read", "volume", 1, SCRAP_1200]);
  CASES.push([mode, "the augment roll-payload load", "rollPayload", 1, AUGMENT]);
  if (!spec.noSecondInsert) CASES.push([mode, "the 2nd insert of a several-stack give", "insert", 2, SCRAP_1200]);
  // The batch's first item writes three rows; the failure then lands on the second item's insert.
  if (spec.secondItem) CASES.push([mode, "an insert of the second item, after the first item's rows", "insert", 4, { templateId: "CopperBar", quantity: 10, itemVolume: 0.25 }]);
}

for (const [mode, label, point, occurrence, request] of CASES) {
  test(`real PostgreSQL: a failure at ${label} rolls the ${mode} back completely`, async (t) => {
    const spec = MODES[mode];
    await withIsolatedDatabase(t, {
      namePrefix: "dune_give_core_failures",
      unavailableLabel: "the give-core failure-injection test"
    }, async (pool) => {
      await spec.reset(pool);
      if (spec.setup) await spec.setup(pool);
      const before = await snapshotRows(pool);
      const { db, state } = injecting(pool, POINTS[point], occurrence);
      await assert.rejects(() => spec.call(db, request), /injected failure in the give-core characterization/);
      assert.equal(state.fired, true, `the injection at ${point} (occurrence ${occurrence}) was reached`);
      assert.deepEqual(await snapshotRows(pool), before, "every row is exactly as before");
      // Sanity: the same call without the injection succeeds and writes, so the cases above are not vacuous.
      const control = await spec.call(pgTransactionalDb(pool), request);
      assert.equal(control.ok, true);
      assert.notDeepEqual(await snapshotRows(pool), before, "the uninjected control call writes rows");
    });
  });
}
