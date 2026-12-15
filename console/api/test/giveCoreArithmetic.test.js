// Unit tests for the arithmetic shared by giveItemToStorage, giveItemToBaseContainer,
// fillItemToStorage and fillItemToBaseContainer (issue #1615, PR 1: pure extraction).
// The characterization suite (giveCoreCharacterization*.integration.test.js) pins the
// four wrappers end to end; these tests pin each extracted piece on its own.
import test from "node:test";
import assert from "node:assert/strict";
import {
  clampQuantityToVolume,
  fillToCapacityQuantity,
  insertContainerStacks,
  planContainerStacks
} from "../src/duneDb.js";

// ---- (a) volume clamp: Give, and Fill with an explicit quantity ----

test("clampQuantityToVolume keeps a quantity that fits", () => {
  assert.deepEqual(clampQuantityToVolume(10, { maxVolume: 100, currentVolume: 0, unitVolume: 1, templateId: "ScrapMetal" }), { quantity: 10, clamped: false });
});

test("clampQuantityToVolume keeps a quantity that fits exactly", () => {
  assert.deepEqual(clampQuantityToVolume(375, { maxVolume: 100, currentVolume: 25, unitVolume: 0.2, templateId: "ScrapMetal" }), { quantity: 375, clamped: false });
});

test("clampQuantityToVolume clamps a quantity that exceeds the remaining volume", () => {
  assert.deepEqual(clampQuantityToVolume(500, { maxVolume: 100, currentVolume: 25, unitVolume: 0.2, templateId: "ScrapMetal" }), { quantity: 375, clamped: true });
});

test("clampQuantityToVolume accepts the last unit despite REAL rounding noise", () => {
  assert.deepEqual(clampQuantityToVolume(5, { maxVolume: 1, currentVolume: 0, unitVolume: 0.333333, templateId: "ScrapMetal" }), { quantity: 3, clamped: true });
});

test("clampQuantityToVolume refuses with the give text when not even one unit fits", () => {
  assert.throws(
    () => clampQuantityToVolume(5, { maxVolume: 10, currentVolume: 9.5, unitVolume: 1, templateId: "ScrapMetal" }),
    { message: "Storage is full by volume (9.5/10.0 used, no room for even 1 unit of ScrapMetal)" }
  );
});

// ---- (a) volume clamp: Fill to capacity ----

test("fillToCapacityQuantity returns what fits by volume", () => {
  assert.equal(fillToCapacityQuantity(375), 375);
});

test("fillToCapacityQuantity caps at 1000000", () => {
  assert.equal(fillToCapacityQuantity(1000000), 1000000);
  assert.equal(fillToCapacityQuantity(Number.MAX_SAFE_INTEGER), 1000000);
});

test("fillToCapacityQuantity refuses with the fill text when no volume remains", () => {
  assert.throws(() => fillToCapacityQuantity(0), { message: "Container is full (no volume remaining)" });
});

// ---- (b) stack plan and clamp-reason rule ----

test("planContainerStacks splits by stack size without a clamp", () => {
  const result = planContainerStacks(250, 100, { maxItemCount: 0, currentCount: 3, volumeClamped: false, toCapacity: false });
  assert.deepEqual(result, { plan: { stacks: [100, 100, 50], total: 250, clamped: false, clampReason: null }, clamped: false, clampReason: null });
});

test("planContainerStacks keeps a single row when the template has no stack data", () => {
  const result = planContainerStacks(250, 0, { maxItemCount: 10, currentCount: 9, volumeClamped: false, toCapacity: false });
  assert.deepEqual(result.plan.stacks, [250]);
  assert.equal(result.clamped, false);
});

test("planContainerStacks reports a volume clamp the plan did not override", () => {
  const result = planContainerStacks(375, 1000, { maxItemCount: 0, currentCount: 0, volumeClamped: true, toCapacity: false });
  assert.deepEqual(result.plan.stacks, [375]);
  assert.equal(result.clamped, true);
  assert.equal(result.clampReason, "volume");
});

test("planContainerStacks: Give reports a slot clamp", () => {
  const result = planContainerStacks(500, 100, { maxItemCount: 10, currentCount: 8, volumeClamped: false, toCapacity: false });
  assert.deepEqual(result.plan.stacks, [100, 100]);
  assert.equal(result.clamped, true);
  assert.equal(result.clampReason, "slots");
});

test("planContainerStacks: a slot clamp overrides an earlier volume clamp", () => {
  const result = planContainerStacks(500, 100, { maxItemCount: 10, currentCount: 8, volumeClamped: true, toCapacity: false });
  assert.equal(result.clamped, true);
  assert.equal(result.clampReason, "slots");
});

test("planContainerStacks: Fill to capacity does not call a slot limit a clamp", () => {
  const result = planContainerStacks(500, 100, { maxItemCount: 10, currentCount: 8, volumeClamped: false, toCapacity: true });
  assert.deepEqual(result.plan.stacks, [100, 100]);
  assert.equal(result.plan.clamped, true);
  assert.equal(result.clamped, false);
  assert.equal(result.clampReason, null);
});

test("planContainerStacks: Fill to capacity still reports the per-operation stack-row cap", () => {
  const result = planContainerStacks(1000000, 1, { maxItemCount: 0, currentCount: 0, volumeClamped: false, toCapacity: true });
  assert.equal(result.plan.stacks.length, 1000);
  assert.equal(result.plan.total, 1000);
  assert.equal(result.clamped, true);
  assert.equal(result.clampReason, "stack-rows");
});

test("planContainerStacks: Give reports the per-operation stack-row cap", () => {
  const result = planContainerStacks(1000000, 1, { maxItemCount: 0, currentCount: 0, volumeClamped: false, toCapacity: false });
  assert.equal(result.clamped, true);
  assert.equal(result.clampReason, "stack-rows");
});

// ---- (c) roll payload load + stats + insert ----

function fakeTx(log, inserts) {
  let nextId = 900;
  return {
    async query(sql, params) {
      if (/insert into dune\.items/.test(sql)) {
        log.push("insert");
        inserts.push({ sql, params });
        nextId += 1;
        return { rows: [{ id: String(nextId), template_id: params[1], stack_size: params[2], quality_level: params[3], position_index: params[4], inventory_id: params[0], volume_override: params[6] ?? null }] };
      }
      if (/FAugmentItemStats/.test(sql)) {
        log.push("roll-standalone");
        return { rows: [] };
      }
      if (/FAugmentedItemStats/.test(sql)) {
        log.push("roll-applied");
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    }
  };
}

function claimerFrom(log, start) {
  return async () => {
    log.push("claimer");
    let next = start;
    return () => next++;
  };
}

test("insertContainerStacks inserts one row per stack with claimed positions and the per-unit volume", async () => {
  const log = [];
  const inserts = [];
  const rows = await insertContainerStacks(fakeTx(log, inserts), new Set(["volume_override"]), {
    inventoryId: 42,
    templateId: "ScrapMetal",
    qualityLevel: 0,
    augmentIds: [],
    augmentQualityLevel: 1,
    itemVolumeNum: 0.15,
    stacks: [3, 2],
    makeClaimPosition: claimerFrom(log, 7)
  });
  assert.deepEqual(log, ["claimer", "insert", "insert"]);
  assert.deepEqual(inserts.map(({ params }) => params.slice(0, 5)), [[42, "ScrapMetal", 3, 0, 7], [42, "ScrapMetal", 2, 0, 8]]);
  assert.deepEqual(inserts.map(({ params }) => params[6]), [0.15, 0.15]);
  assert.equal(typeof inserts[0].params[5], "string");
  assert.deepEqual(rows.map((row) => row.position_index), [7, 8]);
  assert.deepEqual(rows.map((row) => row.stack_size), [3, 2]);
});

test("insertContainerStacks stores a NULL volume_override for an item without a volume", async () => {
  const log = [];
  const inserts = [];
  await insertContainerStacks(fakeTx(log, inserts), new Set(["volume_override"]), {
    inventoryId: 42,
    templateId: "ScrapMetal",
    qualityLevel: 0,
    augmentIds: [],
    augmentQualityLevel: 1,
    itemVolumeNum: 0,
    stacks: [1],
    makeClaimPosition: claimerFrom(log, 0)
  });
  assert.equal(inserts[0].params[6], null);
});

test("insertContainerStacks loads augment rolls before it asks for the position claimer", async () => {
  const log = [];
  const inserts = [];
  await insertContainerStacks(fakeTx(log, inserts), new Set(["volume_override"]), {
    inventoryId: 42,
    templateId: "UniqueSword_05",
    qualityLevel: 1,
    augmentIds: ["T6_Augment_Melee1"],
    augmentQualityLevel: 4,
    itemVolumeNum: 1,
    stacks: [1],
    makeClaimPosition: claimerFrom(log, 0)
  });
  assert.deepEqual(log, ["roll-standalone", "roll-applied", "claimer", "insert"]);
  const stats = JSON.parse(inserts[0].params[5]);
  assert.deepEqual(stats.FAugmentedItemStats[1].AppliedAugments, [{ Name: "T6_Augment_Melee1" }]);
  assert.deepEqual(stats.FAugmentedItemStats[1].AppliedAugmentQualities, [4]);
});

// The grade a standalone augment is rolled at (qualityLevel, not augmentQualityLevel) only selects the roll in
// loadAugmentRollPayloads; it does not reach the stored stats of a standalone augment, so this test pins the
// queries and the stat shape, and the characterization scenario standalone-augment-grade-3 pins the stored row.
test("insertContainerStacks loads a standalone augment's own roll at the item grade", async () => {
  const log = [];
  const inserts = [];
  const queries = [];
  const tx = fakeTx(log, inserts);
  const query = tx.query;
  tx.query = async (sql, params) => {
    queries.push({ sql, params });
    return query(sql, params);
  };
  await insertContainerStacks(tx, new Set(["volume_override"]), {
    inventoryId: 42,
    templateId: "T6_Augment_Acuracy1",
    qualityLevel: 3,
    augmentIds: [],
    augmentQualityLevel: 1,
    itemVolumeNum: 0.5,
    stacks: [1],
    makeClaimPosition: claimerFrom(log, 0)
  });
  assert.deepEqual(log, ["roll-standalone", "roll-applied", "claimer", "insert"]);
  assert.deepEqual(queries[0].params, [["T6_Augment_Acuracy1"]]);
  const stats = JSON.parse(inserts[0].params[5]);
  assert.ok(Array.isArray(stats.FAugmentItemStats), "a standalone augment carries FAugmentItemStats");
  assert.equal(stats.FAugmentedItemStats, undefined);
});
