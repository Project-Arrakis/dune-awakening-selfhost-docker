import test from "node:test";
import assert from "node:assert/strict";
import { addBaseContainerItem } from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BUILDING_ACTOR, CHEST } from "../test-support/baseContainerFixture.js";
import { resetBaseFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615, phase 2d: the slot add under a volume cap, for the quantities the golden scenarios do not
// reach (they only add quantities that the remaining volume cuts). CHEST holds 195 volume (ScrapMetal 0.15 a unit);
// with a 198 cap, 3.0 volume is left = exactly 20 ScrapMetal. An add that fits whole must place exactly the request
// and report no clamp; the boundary must not clamp; one unit over must clamp to 20.
const CHEST_INVENTORY = CHEST * 10;

const CASES = [
  ["fits whole with room to spare", 1000, 5, { placed: 5, clamped: false, reason: null }],
  ["fits exactly the remaining volume", 198, 20, { placed: 20, clamped: false, reason: null }],
  ["one unit over the remaining volume", 198, 21, { placed: 20, clamped: true, reason: "volume" }]
];

for (const [label, cap, quantity, expected] of CASES) {
  test(`real PostgreSQL: add under a volume cap, ${label}`, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_give_core_add_fit", unavailableLabel: "the add volume-fit test" }, async (pool) => {
      await resetBaseFixture(pool);
      await pool.query(`update dune.inventories set max_item_volume = ${cap} where id = ${CHEST_INVENTORY}`);
      const result = await addBaseContainerItem(pgTransactionalDb(pool), BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity });
      assert.equal(result.added.quantity, expected.placed);
      assert.equal(result.clamped, expected.clamped);
      assert.equal(result.clampReason, expected.reason);
      assert.equal(result.requested, quantity);
      const rows = (await snapshotRows(pool)).filter((row) => row.inventory_id === CHEST_INVENTORY && row.position_index === 44);
      assert.deepEqual(rows.map((row) => [row.template_id, row.stack_size, row.volume_override]), [["ScrapMetal", expected.placed, null]]);
    });
  });
}
