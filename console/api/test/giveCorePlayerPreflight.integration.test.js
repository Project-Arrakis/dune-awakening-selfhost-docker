import test from "node:test";
import assert from "node:assert/strict";
import { giveItemToPlayer, planPlayerBackpackFit, playerGiveItemUnitVolume, preflightPlayerGive } from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BACKPACK, PLAYER_ACTOR, resetPlayerFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615, behaviour step (a): a player give never clamps. The whole quantity must fit the backpack's free item
// slots, free volume and the per-operation row cap, or the give is refused with nothing written.
//
// Fixture (resetPlayerFixture): an offline player whose backpack (id 9001, 40 slots, volume limit 0 = none) holds
// ScrapMetal 100 (slot 0) and MagnetiteOre 50 (slot 2). By the item catalog ScrapMetal is 0.15 volume and a stack is 500, so
// the backpack holds 15 + 15 = 30 volume.
function inDatabase(name, run) {
  test(name, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_give_core_a", unavailableLabel: "the player pre-flight tests" }, async (pool) => {
      await resetPlayerFixture(pool);
      await run(pool);
    });
  });
}
const backpack = (pool, assignments) => pool.query(`update dune.inventories set ${assignments} where id = ${BACKPACK}`);
const backpackRows = async (pool) => (await snapshotRows(pool)).filter((row) => row.inventory_id === BACKPACK).map((row) => `${row.template_id}@${row.position_index}x${row.stack_size}`);
const SEED = ["ScrapMetal@0x100", "MagnetiteOre@2x50"];
const give = (pool, templateId, quantity, extra = {}) => giveItemToPlayer(pgTransactionalDb(pool), PLAYER_ACTOR, { templateId, quantity, ...extra });

inDatabase("real PostgreSQL (a): a quantity that needs more slots than are free is refused, nothing written", async (pool) => {
  await backpack(pool, "max_item_count = 4"); // 2 used, 2 free; ScrapMetal 1200 needs 3 rows
  await assert.rejects(
    () => give(pool, "ScrapMetal", 1200),
    /^Error: Nothing was given: .+ x1,200 does not fit: it needs 3 free item slots, but the player's backpack has 2 free of 4\.$/
  );
  assert.deepEqual(await backpackRows(pool), SEED);
});

inDatabase("real PostgreSQL (a): a backpack with no free slot refuses even one item", async (pool) => {
  await backpack(pool, "max_item_count = 2");
  await assert.rejects(() => give(pool, "ScrapMetal", 5), /does not fit: it needs 1 free item slot, but the player's backpack has 0 free of 2\./);
  assert.deepEqual(await backpackRows(pool), SEED);
});

inDatabase("real PostgreSQL (a): a quantity that fills the free slots exactly is given whole", async (pool) => {
  await backpack(pool, "max_item_count = 5"); // 3 free; 1200 needs exactly 3
  const result = await give(pool, "ScrapMetal", 1200);
  assert.equal(result.given, 1200);
  assert.equal(result.clamped, false);
  assert.equal(result.stacks, 3);
  assert.equal((await backpackRows(pool)).length, 5);
});

inDatabase("real PostgreSQL (a): the volume limit is enforced, and refuses a quantity that does not fit in the free volume", async (pool) => {
  await backpack(pool, "max_item_volume = 40"); // 30 used, 10 free = 66 ScrapMetal at 0.15
  await assert.rejects(
    () => give(pool, "ScrapMetal", 100),
    /does not fit: it needs 15 volume, but the player's backpack has 10 free of 40\.$/
  );
  assert.deepEqual(await backpackRows(pool), SEED);
});

inDatabase("real PostgreSQL (a): the last unit that fits by volume is accepted and the next is refused", async (pool) => {
  await backpack(pool, "max_item_volume = 40");
  await assert.rejects(() => give(pool, "ScrapMetal", 67), /does not fit/);
  assert.deepEqual(await backpackRows(pool), SEED);
  const result = await give(pool, "ScrapMetal", 66);
  assert.equal(result.given, 66);
  assert.equal(result.clamped, false);
});

inDatabase("real PostgreSQL (a): a limit of 0 skips that dimension (no slot limit, no volume limit)", async (pool) => {
  await backpack(pool, "max_item_count = 0, max_item_volume = 0");
  const result = await give(pool, "ScrapMetal", 1200);
  assert.equal(result.given, 1200);
  assert.equal(result.stacks, 3);
});

inDatabase("real PostgreSQL (a): an item with no known volume skips the volume check but still needs its slot", async (pool) => {
  await backpack(pool, "max_item_volume = 1, max_item_count = 41");
  const result = await give(pool, "Polarcap_ColdProtection_Consumable_T2", 30);
  assert.equal(result.given, 30);
  await backpack(pool, "max_item_count = 3");
  await assert.rejects(() => give(pool, "Polarcap_ColdProtection_Consumable_T2", 30), /needs \d free item slots?, but the player's backpack has 0 free of 3/);
});

inDatabase("real PostgreSQL (a): more than the per-operation stack-row cap is refused naming the cap", async (pool) => {
  await backpack(pool, "max_item_count = 0");
  await assert.rejects(() => give(pool, "ScrapMetal", 1000000), /does not fit: it needs more than [\d,]+ stack rows\. Give a smaller quantity or split it into several grants\.$/);
  assert.deepEqual(await backpackRows(pool), SEED);
});

inDatabase("real PostgreSQL (a): a refused augmented give writes no augment slot unlock either", async (pool) => {
  await backpack(pool, "max_item_count = 2");
  const before = JSON.stringify(await snapshotRows(pool));
  await assert.rejects(() => give(pool, "UniqueSword_05", 1, { quality: 0, augments: ["T6_Augment_Melee1"], augmentQuality: 4 }), /does not fit/);
  assert.equal(JSON.stringify(await snapshotRows(pool)), before, "no row of any table changed");
});

inDatabase("real PostgreSQL (a): the best-effort pre-flight refuses a set that needs more slots, and lets a merge into a partial stack pass", async (pool) => {
  await backpack(pool, "max_item_count = 3, max_item_volume = 1000"); // 2 used, 1 free
  const fits = await preflightPlayerGive(pool, PLAYER_ACTOR, [{ templateId: "ScrapMetal", quantity: 66 }]);
  assert.equal(fits.checked, true);
  // ScrapMetal 100 of 500 is a partial stack, so a live ScrapMetal give may merge into it and needs no new slot; each AzuriteOre needs one.
  await assert.rejects(
    () => preflightPlayerGive(pool, PLAYER_ACTOR, [{ templateId: "ScrapMetal", quantity: 10 }, { templateId: "AzuriteOre", quantity: 1 }, { templateId: "AzuriteOre", quantity: 1 }]),
    (error) => error.entryIndex === 2 && /needs 1 free item slot, but the player's backpack has 0 free of 3/.test(error.message)
  );
  assert.deepEqual(await preflightPlayerGive(pool, 999999, [{ templateId: "ScrapMetal", quantity: 1 }]), { checked: false });
});

inDatabase("real PostgreSQL (a): the best-effort pre-flight does not apply the stack-row cap (the console inserts no rows)", async (pool) => {
  await backpack(pool, "max_item_count = 0, max_item_volume = 0");
  const result = await preflightPlayerGive(pool, PLAYER_ACTOR, [{ templateId: "ScrapMetal", quantity: 1000000 }]);
  assert.equal(result.checked, true);
});

// The pure planner: slots and volume accumulate across entries and the first entry that does not fit is the one named.
test("planPlayerBackpackFit accumulates slots and volume and names the first entry that does not fit", () => {
  const state = { maxItemCount: 10, maxItemVolume: 20, currentCount: 5, currentVolume: 10, unknownTemplates: [] };
  const ok = planPlayerBackpackFit(state, [{ templateId: "ScrapMetal", quantity: 20 }, { templateId: "ScrapMetal", quantity: 20 }]);
  assert.equal(ok.state.currentCount, 7);
  assert.equal(Math.round(ok.state.currentVolume * 100) / 100, 16);
  // 10 + 3 + 3 = 16 volume used after two; a third 40 x 0.15 = 6 would reach 22 > 20
  assert.throws(
    () => planPlayerBackpackFit(state, [{ templateId: "ScrapMetal", quantity: 20 }, { templateId: "ScrapMetal", quantity: 20 }, { templateId: "ScrapMetal", quantity: 40 }]),
    (error) => error.entryIndex === 2 && /needs 6 volume, but the player's backpack has 4 free of 20/.test(error.message)
  );
});

test("planPlayerBackpackFit: a backpack holding an item of unknown volume is refused exactly, and warned about in the best-effort check", () => {
  const state = { maxItemCount: 0, maxItemVolume: 20, currentCount: 3, currentVolume: 19.9, unknownTemplates: ["Mystery_Item"] };
  assert.throws(() => planPlayerBackpackFit(state, [{ templateId: "ScrapMetal", quantity: 10 }]), /holds an item with no known volume, so its free volume cannot be calculated safely/);
  assert.throws(() => planPlayerBackpackFit(state, [{ templateId: "ScrapMetal", quantity: 10 }], { live: true }), /items of unknown volume, so the real room is smaller/);
  // An item with zero or unknown volume is not constrained by volume at all, even in that backpack: only slots and stack size apply.
  assert.doesNotThrow(() => planPlayerBackpackFit(state, [{ templateId: "Polarcap_ColdProtection_Consumable_T2", quantity: 10 }]));
});

test("playerGiveItemUnitVolume is the single rule: positive catalog volume constrains, zero or unknown does not", () => {
  assert.equal(playerGiveItemUnitVolume("ScrapMetal"), 0.15);
  assert.equal(playerGiveItemUnitVolume("Polarcap_ColdProtection_Consumable_T2"), 0);
  assert.equal(playerGiveItemUnitVolume("No_Such_Template_Xyz"), 0);
});
