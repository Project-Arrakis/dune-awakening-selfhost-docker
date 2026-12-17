import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_STACK_ROWS_PER_OPERATION,
  decideBackpackGrant,
  decideBatchEntry,
  decideContainerGrant,
  effectiveBackpackLimits
} from "../src/duneDb/capacityDecision.js";

// Fork issue #1702, part 1: one capacity decision for every give, fill and add route. These tests pin the decision on its
// own (pure numbers in, plan or refusal out); the routes are tested against real PostgreSQL in the give-core integration
// tests (giveCore*.integration.test.js) and giveRoute.integration.test.js.

const open = { max: 0, used: 0 };

test("container give: a quantity that fits is accepted whole and split by stack size", () => {
  const out = decideContainerGrant({ templateId: "ScrapMetal", quantity: 1200, stackSize: 500, unitVolume: 0.15, slots: { max: 10, used: 2 }, volume: { max: 1000, current: 30 } });
  assert.equal(out.clamped, false);
  assert.equal(out.clampReason, null);
  assert.deepEqual(out.plan.stacks, [500, 500, 200]);
  assert.equal(out.plan.total, 1200);
  assert.equal(out.quantity, 1200);
});

test("container give: a full container refuses and the refusal names the slots", () => {
  assert.throws(
    () => decideContainerGrant({ templateId: "ScrapMetal", quantity: 5, stackSize: 500, unitVolume: 0, slots: { max: 10, used: 10 }, volume: null }),
    /^Error: Storage is full by item slot count \(10 of 10 slots used\)\.$/
  );
});

test("container give: a quantity over the free volume is cut to what fits and reported as a volume clamp", () => {
  const out = decideContainerGrant({ templateId: "ScrapMetal", quantity: 100, stackSize: 500, unitVolume: 0.15, slots: open, volume: { max: 40, current: 30 } });
  assert.equal(out.clamped, true);
  assert.equal(out.clampReason, "volume");
  assert.equal(out.quantity, 66);
  assert.equal(out.plan.total, 66);
});

test("container give: no room for even one unit by volume is refused with the numbers", () => {
  assert.throws(
    () => decideContainerGrant({ templateId: "ScrapMetal", quantity: 5, stackSize: 500, unitVolume: 0.15, slots: open, volume: { max: 30, current: 30 } }),
    /^Error: Storage is full by volume \(30\.0\/30\.0 used, no room for even 1 unit of ScrapMetal\)$/
  );
});

test("container give: a quantity over the free slots is cut to the slots, reason slots", () => {
  const out = decideContainerGrant({ templateId: "ScrapMetal", quantity: 1200, stackSize: 500, unitVolume: 0, slots: { max: 4, used: 2 }, volume: null });
  assert.equal(out.clamped, true);
  assert.equal(out.clampReason, "slots");
  assert.deepEqual(out.plan.stacks, [500, 500]);
});

test("container give: the per-operation row cap is reported as stack-rows", () => {
  const out = decideContainerGrant({ templateId: "Spice", quantity: 5000, stackSize: 1, unitVolume: 0, slots: open, volume: null });
  assert.equal(out.clamped, true);
  assert.equal(out.clampReason, "stack-rows");
  assert.equal(out.plan.stacks.length, MAX_STACK_ROWS_PER_OPERATION);
});

test("container give: an item with no stack size is one row of the whole quantity", () => {
  const out = decideContainerGrant({ templateId: "CustomThing", quantity: 7, stackSize: 0, unitVolume: 0, slots: open, volume: null });
  assert.deepEqual(out.plan.stacks, [7]);
});

test("container fill to capacity: as much as the free volume holds is not a clamp", () => {
  const out = decideContainerGrant({ templateId: "ScrapMetal", quantity: 0, toCapacity: true, stackSize: 500, unitVolume: 0.15, slots: open, volume: { max: 40, current: 30 } });
  assert.equal(out.clamped, false);
  assert.equal(out.plan.total, 66);
});

test("container fill to capacity: nothing left by volume is refused", () => {
  assert.throws(
    () => decideContainerGrant({ templateId: "ScrapMetal", quantity: 0, toCapacity: true, stackSize: 500, unitVolume: 0.15, slots: open, volume: { max: 30, current: 30 } }),
    /^Error: Container is full \(no volume remaining\)$/
  );
});

test("container fill to capacity: an uncapped container fills to the 1,000,000 ceiling", () => {
  const out = decideContainerGrant({ templateId: "ScrapMetal", quantity: 0, toCapacity: true, stackSize: 500, unitVolume: 0.15, slots: open, volume: null });
  assert.equal(out.quantity, 1000000);
  assert.equal(out.clamped, true);
  assert.equal(out.clampReason, "stack-rows");
});

test("batch entry: an entry that fits whole returns its plan and refuses nothing", () => {
  const out = decideBatchEntry({ stackSize: 500, quantity: 700, unitVolume: 0.15, slots: { max: 10, used: 3 }, volume: { max: 1000, current: 10 }, rowCap: 1000 });
  assert.equal(out.refusal, null);
  assert.deepEqual(out.plan.stacks, [500, 200]);
});

test("batch entry: each way an entry does not fit names its reason and how many fit", () => {
  assert.deepEqual(
    decideBatchEntry({ stackSize: 500, quantity: 5, unitVolume: 0, slots: open, volume: null, rowCap: 0 }).refusal,
    { reason: "rows", fitted: 0 }
  );
  assert.deepEqual(
    decideBatchEntry({ stackSize: 500, quantity: 5, unitVolume: 0, slots: { max: 3, used: 3 }, volume: null, rowCap: 1000 }).refusal,
    { reason: "slots", fitted: 0 }
  );
  assert.deepEqual(
    decideBatchEntry({ stackSize: 500, quantity: 100, unitVolume: 0.15, slots: open, volume: { max: 40, current: 30 }, rowCap: 1000 }).refusal,
    { reason: "volume", fitted: 66 }
  );
  assert.deepEqual(
    decideBatchEntry({ stackSize: 500, quantity: 5, unitVolume: 0.15, slots: open, volume: { max: 30, current: 30 }, rowCap: 1000 }).refusal,
    { reason: "volume", fitted: 0 }
  );
  assert.deepEqual(
    decideBatchEntry({ stackSize: 500, quantity: 1200, unitVolume: 0, slots: { max: 4, used: 2 }, volume: null, rowCap: 1000 }).refusal,
    { reason: "slots", fitted: 1000 }
  );
});

test("backpack limits: a stored 0 or negative limit is not enforced, shown as 40 slots and 225 volume", () => {
  assert.deepEqual(effectiveBackpackLimits({ max_item_count: 0, max_item_volume: 0 }), {
    maxSlots: 0, maxVolume: 0, slotsEnforced: false, volumeEnforced: false, displaySlots: 40, displayVolume: 225
  });
  assert.deepEqual(effectiveBackpackLimits({ max_item_count: -1, max_item_volume: 0 }), {
    maxSlots: 0, maxVolume: 0, slotsEnforced: false, volumeEnforced: false, displaySlots: 40, displayVolume: 225
  });
  assert.deepEqual(effectiveBackpackLimits({ max_item_count: 60, max_item_volume: 350 }), {
    maxSlots: 60, maxVolume: 350, slotsEnforced: true, volumeEnforced: true, displaySlots: 60, displayVolume: 350
  });
  assert.deepEqual(effectiveBackpackLimits(undefined), {
    maxSlots: 0, maxVolume: 0, slotsEnforced: false, volumeEnforced: false, displaySlots: 40, displayVolume: 225
  });
});

test("backpack: a grant that fits returns one plan per item", () => {
  const plans = decideBackpackGrant({
    limits: { maxSlots: 40, maxVolume: 225 }, usedSlots: 2, usedVolume: 30,
    items: [{ templateId: "ScrapMetal", quantity: 1200, stackSize: 500, unitVolume: 0.15 }]
  });
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].stacks, [500, 500, 200]);
});

test("backpack: too few slots refuses with the slots it needs, the free slots and the used slots", () => {
  assert.throws(
    () => decideBackpackGrant({
      limits: { maxSlots: 4, maxVolume: 0 }, usedSlots: 2, usedVolume: 0,
      items: [{ templateId: "ScrapMetal", quantity: 1200, stackSize: 500, unitVolume: 0.15 }]
    }),
    /^Error: Not enough free backpack slots for ScrapMetal: it needs 3 slots and 2 are free \(2 of 4 used\)\.$/
  );
  assert.throws(
    () => decideBackpackGrant({
      limits: { maxSlots: 2, maxVolume: 0 }, usedSlots: 2, usedVolume: 0,
      items: [{ templateId: "ScrapMetal", quantity: 5, stackSize: 500, unitVolume: 0 }]
    }),
    /^Error: Not enough free backpack slots for ScrapMetal: it needs 1 slot and 0 are free \(2 of 2 used\)\.$/
  );
});

test("backpack: too little volume refuses with the volume it needs, the free volume and the used volume", () => {
  assert.throws(
    () => decideBackpackGrant({
      limits: { maxSlots: 40, maxVolume: 40 }, usedSlots: 2, usedVolume: 30,
      items: [{ templateId: "ScrapMetal", quantity: 100, stackSize: 500, unitVolume: 0.15 }]
    }),
    /^Error: Not enough backpack volume for ScrapMetal: it needs 15 and 10 is free \(30 of 40 used\)\.$/
  );
});

test("backpack: the second item sees the slots and volume the first one uses", () => {
  assert.throws(
    () => decideBackpackGrant({
      limits: { maxSlots: 3, maxVolume: 0 }, usedSlots: 1, usedVolume: 0,
      items: [
        { templateId: "ScrapMetal", quantity: 1000, stackSize: 500, unitVolume: 0 },
        { templateId: "MagnetiteOre", quantity: 10, stackSize: 500, unitVolume: 0 }
      ]
    }),
    /^Error: Not enough free backpack slots for MagnetiteOre: it needs 1 slot and 0 are free \(3 of 3 used\)\.$/
  );
});

test("backpack: a limit stored as 0 is not enforced, so a large grant passes", () => {
  const plans = decideBackpackGrant({
    limits: { maxSlots: 0, maxVolume: 0 }, usedSlots: 500, usedVolume: 9999,
    items: [{ templateId: "ScrapMetal", quantity: 5000, stackSize: 500, unitVolume: 0.15 }]
  });
  assert.equal(plans[0].stacks.length, 10);
});

test("backpack refusals are marked as capacity refusals, so the live grant can tell them from a read error", () => {
  const refusals = [
    () => decideBackpackGrant({ limits: { maxSlots: 2, maxVolume: 0 }, usedSlots: 2, usedVolume: 0, items: [{ templateId: "ScrapMetal", quantity: 5, stackSize: 500, unitVolume: 0 }] }),
    () => decideBackpackGrant({ limits: { maxSlots: 0, maxVolume: 40 }, usedSlots: 0, usedVolume: 40, items: [{ templateId: "ScrapMetal", quantity: 5, stackSize: 500, unitVolume: 0.15 }] }),
    () => decideBackpackGrant({ limits: { maxSlots: 0, maxVolume: 0 }, usedSlots: 0, usedVolume: 0, items: [{ templateId: "Spice", quantity: 5000, stackSize: 1, unitVolume: 0 }] })
  ];
  for (const refuse of refusals) assert.throws(refuse, (error) => error.capacity === true);
});

test("backpack: a grant over the per-operation row cap is refused with the stack limit text", () => {
  assert.throws(
    () => decideBackpackGrant({
      limits: { maxSlots: 0, maxVolume: 0 }, usedSlots: 0, usedVolume: 0,
      items: [{ templateId: "Spice", quantity: 5000, stackSize: 1, unitVolume: 0 }]
    }),
    /^Error: This grant exceeds the 1000 stack limit\. Try a smaller quantity\.$/
  );
});

test("backpack: the last unit that fits by volume is accepted, the next is refused", () => {
  const items = (quantity) => [{ templateId: "ScrapMetal", quantity, stackSize: 500, unitVolume: 0.15 }];
  const limits = { maxSlots: 0, maxVolume: 40 };
  assert.equal(decideBackpackGrant({ limits, usedSlots: 0, usedVolume: 30, items: items(66) }).length, 1);
  assert.throws(() => decideBackpackGrant({ limits, usedSlots: 0, usedVolume: 30, items: items(67) }), /^Error: Not enough backpack volume for ScrapMetal: /);
});

// duneDb.js is 18k lines and cannot be loaded here without a database, so the Add path's call is pinned on its source: Add
// also runs on a schema without items.volume_override, and the volume read must be told so (as it was before the shared decision).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

test("the Add path tells the volume read whether items.volume_override exists", () => {
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../src/duneDb.js"), "utf8");
  const start = source.indexOf("const addVolume = await containerVolumeFor(");
  assert.notEqual(start, -1);
  const call = source.slice(start, start + 420);
  assert.match(call, /hasVolumeOverride: \(await columnsFor\(tx, "items"\)\)\.has\("volume_override"\)/);
  const helper = source.slice(source.indexOf("async function containerVolumeFor("), source.indexOf("async function containerVolumeFor(") + 520);
  assert.match(helper, /inventoryVolumeState\(tx, inventory\.id, typeof volumeOverride === "function"/);
});
