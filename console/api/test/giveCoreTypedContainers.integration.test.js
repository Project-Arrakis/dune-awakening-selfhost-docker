import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  addBaseContainerItem,
  fillItemToBaseContainer,
  fillItemToStorage,
  giveItemToStorage,
  giveItemToBaseContainer,
  giveMultipleItemsToBaseContainer,
  requireFillToCapacityBasis
} from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BUILDING_ACTOR, CHEST } from "../test-support/baseContainerFixture.js";
import { resetBaseFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615 item (b): the base container give, fill and batch accept any catalog item; the only
// product restriction left is what a type-restricted container itself accepts. These tests pin both halves
// on real PostgreSQL: every one of the six typed containers takes exactly its own items and refuses
// everything else (including an id the catalog does not carry) with nothing written, and a plain storage
// container takes anything the slots and volume allow, schematics and zero-volume items included.
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CHEST_INVENTORY = CHEST * 10;
const CATALOG = new Map(JSON.parse(readFileSync(new URL("../../../runtime/data/admin-items.json", import.meta.url), "utf8")).map((item) => [item.id, item]));
const volumeOf = (id) => Number(CATALOG.get(id)?.volume) || 0;

function inDatabase(name, run) {
  test(name, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_give_core_typed", unavailableLabel: "the typed-container give tests" }, async (pool) => {
      await resetBaseFixture(pool);
      await run(pool);
    });
  });
}

const setType = (pool, type) => pool.query(`update dune.placeables set building_type = '${type}' where id = ${CHEST}`);
const chestRows = async (pool) => (await snapshotRows(pool))
  .filter((row) => row.inventory_id === CHEST_INVENTORY)
  .map((row) => `${row.template_id}@${row.position_index}x${row.stack_size}`);
const SEED_ROWS = ["ScrapMetal@0x500", "MagnetiteOre@1x200", "ScrapMetal@2x400"];

// One item each container's own list names (a tag member or a listed id) and one item of another type.
const TYPES = [
  { type: "C4SchematicContainer_Placeable", name: "Schematic Archive", own: "Schematic_UniqueForgeLegs", foreign: "CopperBar" },
  { type: "C4OreContainer_Placeable", name: "Mineral Vault", own: "CopperBar", foreign: "Schematic_UniqueForgeLegs" },
  { type: "C4SandContainer_Placeable", name: "Sand Silo", own: "SpiceSand", foreign: "CopperBar" },
  { type: "C4ComponentsContainer_Placeable", name: "Salvage Locker", own: "T4MysaTarilComponent2", foreign: "CopperBar" },
  { type: "C4MedicalContainer_Placeable", name: "Medical Storage Bin", own: "HealthPack_Channeled", foreign: "CopperBar" },
  { type: "C4AmmoContainer_Placeable", name: "Ammunition Chest", own: "HeavyAmmo", foreign: "CopperBar" }
];
// Single gives omit the list when nothing was refused; the batch carries an empty one.
const skipped = (result) => result.skippedNotAccepted || [];
const UNKNOWN_ID = "NotInTheCatalog_Invented";

const request = (id, quantity = 3) => ({ templateId: id, quantity, itemVolume: volumeOf(id) });
const PATHS = [
  ["give", (db, id) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, request(id))],
  ["fill", (db, id) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, request(id))],
  ["add", (db, id) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: id, quantity: 3 })],
  ["batch", (db, id) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items: [request(id)] })]
];

for (const { type, name, own, foreign } of TYPES) {
  for (const [path, call] of PATHS) {
    inDatabase(`real PostgreSQL (b): ${path} on a ${name} takes its own item and refuses another type's item, writing nothing`, async (pool) => {
      await setType(pool, type);
      const db = pgTransactionalDb(pool);
      if (path === "batch") {
        // A batch is all or nothing: the refused item stops the whole request with an error that names it.
        await assert.rejects(() => call(db, foreign), new RegExp(`^Error: Nothing was given\\. Item 1 .*is not allowed\\..*not on the allowed-item list of ${name}\\.`));
      } else {
        const refused = await call(db, foreign);
        assert.deepEqual(refused.skippedNotAccepted.map((entry) => entry.templateId), [foreign], `${path}: ${foreign} is not on the ${name} list`);
        assert.match(refused.skippedNotAccepted[0].reason, new RegExp(`not on the allowed-item list of ${name}`));
      }
      assert.deepEqual(await chestRows(pool), SEED_ROWS, "a refused item writes nothing");
      const accepted = await call(db, own);
      assert.deepEqual(skipped(accepted), [], `${path}: ${own} is on the ${name} list`);
      assert.ok((await chestRows(pool)).some((row) => row.startsWith(`${own}@`)), `${own} was written`);
    });

    inDatabase(`real PostgreSQL (b/F2): ${path} on a ${name} refuses an id the catalog does not carry, writing nothing`, async (pool) => {
      await setType(pool, type);
      if (path === "batch") {
        await assert.rejects(() => call(pgTransactionalDb(pool), UNKNOWN_ID), new RegExp(`^Error: Nothing was given\\. Item 1 .*is not allowed\\..*${UNKNOWN_ID}`));
      } else {
        const refused = await call(pgTransactionalDb(pool), UNKNOWN_ID);
        assert.deepEqual(refused.skippedNotAccepted.map((entry) => entry.templateId), [UNKNOWN_ID]);
      }
      assert.deepEqual(await chestRows(pool), SEED_ROWS, "an unknown id writes nothing");
    });
  }
}

inDatabase("real PostgreSQL (b/F2): the Medical Storage Bin still takes the one id its own list names that the catalog lacks", async (pool) => {
  assert.equal(CATALOG.has("B1C4_Unique_Consumable"), false, "the catalog still lacks it; drop this test when it gains it");
  await setType(pool, "C4MedicalContainer_Placeable");
  const result = await giveItemToBaseContainer(pgTransactionalDb(pool), BUILDING_ACTOR, CHEST, { templateId: "B1C4_Unique_Consumable", quantity: 2, itemVolume: 0 });
  assert.deepEqual(skipped(result), []);
  assert.ok((await chestRows(pool)).some((row) => row.startsWith("B1C4_Unique_Consumable@")));
});

// A plain storage container: no list, so anything the catalog carries goes in, bounded by slots and volume.
const PLAIN_ITEMS = ["Schematic_UniqueForgeLegs", "WormTooth", "HealthPack_Channeled", "HeavyAmmo", "SteelBar"];
for (const id of PLAIN_ITEMS) {
  for (const [path, call] of PATHS) {
    inDatabase(`real PostgreSQL (b): ${path} on a plain storage container takes ${id} (no group restriction)`, async (pool) => {
      const result = await call(pgTransactionalDb(pool), id);
      assert.deepEqual(skipped(result), []);
      assert.ok((await chestRows(pool)).some((row) => row.startsWith(`${id}@`)), `${id} was written`);
    });
  }
}

inDatabase("real PostgreSQL (b): a zero-volume item in a volume-limited plain container is bounded by slots and stack size only", async (pool) => {
  await pool.query(`update dune.inventories set max_item_volume = 195, max_item_count = 4 where id = ${CHEST_INVENTORY}`);
  // 195 of 195 volume is used by the seed rows, yet WormTooth (volume 0, stack 1) goes in until the slots run out.
  const result = await giveItemToBaseContainer(pgTransactionalDb(pool), BUILDING_ACTOR, CHEST, request("WormTooth", 5));
  assert.equal(result.given, 1, "one free slot, stack size 1");
  assert.equal(result.clamped, true);
  assert.equal(result.clampReason, "slots");
});

// Fill to capacity needs a stack size or a volume to fill against.
const NO_BASIS = "ContractItem";
for (const [label, call] of [
  ["base fill", (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, { templateId: NO_BASIS, quantity: 0, itemVolume: 0 })],
  ["Storage fill", (db) => fillItemToStorage(db, REPO_ROOT, CHEST, { templateId: NO_BASIS, quantity: 0, itemVolume: 0 })]
]) {
  inDatabase(`real PostgreSQL (b/F5): ${label} to capacity of an item with no stack size and no volume is refused, writing nothing`, async (pool) => {
    assert.equal(Boolean(CATALOG.get(NO_BASIS)?.stackSize) || Boolean(CATALOG.get(NO_BASIS)?.volume), false, "the fixture item really has neither");
    await assert.rejects(() => call(pgTransactionalDb(pool)), /has no stack size or volume in the item catalog, so it cannot be filled to capacity\. Enter a quantity instead\./);
    assert.deepEqual(await chestRows(pool), SEED_ROWS);
  });
}

test("fill to capacity needs a stack size or a volume, either one", () => {
  assert.throws(() => requireFillToCapacityBasis(NO_BASIS, 0), /cannot be filled to capacity/);
  assert.doesNotThrow(() => requireFillToCapacityBasis("SteelBar", 0), "a known stack size is enough");
  assert.doesNotThrow(() => requireFillToCapacityBasis(NO_BASIS, 0.5), "a known volume is enough");
});

// An item with no catalogued stack size is split one unit per row (stack size 1), never written as one row of the
// whole quantity.
inDatabase("real PostgreSQL (b): an item with no catalogued stack size gives one row per unit", async (pool) => {
  assert.equal(Boolean(CATALOG.get(NO_BASIS)?.stackSize), false);
  await pool.query(`update dune.inventories set max_item_volume = 0, max_item_count = 45 where id = ${CHEST_INVENTORY}`);
  const result = await giveItemToBaseContainer(pgTransactionalDb(pool), BUILDING_ACTOR, CHEST, { templateId: NO_BASIS, quantity: 3, itemVolume: 0 });
  assert.equal(result.given, 3);
  assert.equal(result.stacks, 3, "one row per unit, not one row of three");
  assert.deepEqual(result.insertedStacks.map((row) => row.stack_size), ["1", "1", "1"]);
});

// Decision B (#1615 b): a resident item with no known volume counts as 0 in a PLAIN container's volume sum, so
// one odd row never blocks every later give. A type-restricted container keeps refusing, because the Console
// cannot say how full it really is.
const UNKNOWN_RESIDENT = "TotallyUncataloguedResidentItem";
const SCRAP_REQUEST = { templateId: "ScrapMetal", quantity: 3, itemVolume: 0.5 };
async function capVolumeWithUnknownResident(pool) {
  await pool.query(`update dune.inventories set max_item_volume = 5000, max_item_count = 45 where id = ${CHEST_INVENTORY}`);
  await pool.query(`
    insert into dune.items (inventory_id, template_id, stack_size, position_index, stats)
    values (${CHEST_INVENTORY}, '${UNKNOWN_RESIDENT}', 5, 10, '{}'::jsonb)`);
}
const UNKNOWN_VOLUME_PATHS = [
  ["give", (db) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, SCRAP_REQUEST)],
  ["fill", (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, SCRAP_REQUEST)],
  ["add", (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 3 })],
  ["batch", (db) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items: [SCRAP_REQUEST] })]
];
for (const [path, call] of UNKNOWN_VOLUME_PATHS) {
  inDatabase(`real PostgreSQL (b/B): ${path} on a plain container counts an unknown-volume resident as 0 and gives`, async (pool) => {
    await capVolumeWithUnknownResident(pool);
    const result = await call(pgTransactionalDb(pool));
    assert.equal(result.ok, true);
    assert.ok((await chestRows(pool)).some((row) => row.startsWith("ScrapMetal@") && !SEED_ROWS.includes(row)), `${path} wrote the new ScrapMetal row`);
  });

  // Mineral Vault takes ore and refined bars; give it an item on its own list.
  inDatabase(`real PostgreSQL (b/B): ${path} on a typed container still refuses when a resident has no known volume`, async (pool) => {
    await setType(pool, "C4OreContainer_Placeable");
    await capVolumeWithUnknownResident(pool);
    const before = await chestRows(pool);
    const own = { templateId: "CopperBar", quantity: 3, itemVolume: volumeOf("CopperBar") || 0.5 };
    const call2 = {
      give: (db) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, own),
      fill: (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, own),
      add: (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "CopperBar", quantity: 3 }),
      batch: (db) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items: [own] })
    }[path];
    await assert.rejects(() => call2(pgTransactionalDb(pool)), /volume cannot be calculated safely/);
    assert.deepEqual(await chestRows(pool), before, "a refusal writes nothing");
  });
}

// Review P2-1: an id the container's own list names but the catalog cannot size must not lock the container.
inDatabase("real PostgreSQL (b/B): a listed resident with no known volume does not lock a typed container", async (pool) => {
  await setType(pool, "C4MedicalContainer_Placeable");
  await pool.query(`update dune.inventories set max_item_volume = 5000, max_item_count = 45 where id = ${CHEST_INVENTORY}`);
  await pool.query(`
    insert into dune.items (inventory_id, template_id, stack_size, position_index, stats)
    values (${CHEST_INVENTORY}, 'B1C4_Unique_Consumable', 2, 10, '{}'::jsonb)`);
  const result = await giveItemToBaseContainer(pgTransactionalDb(pool), BUILDING_ACTOR, CHEST, request("HealthPack_Channeled"));
  assert.equal(result.ok, true);
  assert.ok((await chestRows(pool)).some((row) => row.startsWith("HealthPack_Channeled@")));
});

// Review P2-2: the other four decision-B call sites keep the typed refusal too (Storage give, Storage fill,
// and both fill-to-capacity forms).
const TYPED_OWN = { templateId: "CopperBar", quantity: 3, itemVolume: volumeOf("CopperBar") || 0.5 };
const TYPED_CAPACITY = { ...TYPED_OWN, quantity: 0 };
for (const [label, call] of [
  ["Storage give", (db) => giveItemToStorage(db, CHEST, TYPED_OWN)],
  ["Storage fill", (db) => fillItemToStorage(db, REPO_ROOT, CHEST, TYPED_OWN)],
  ["Storage fill to capacity", (db) => fillItemToStorage(db, REPO_ROOT, CHEST, TYPED_CAPACITY)],
  ["base fill to capacity", (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, TYPED_CAPACITY)]
]) {
  inDatabase(`real PostgreSQL (b/B): ${label} on a typed container still refuses when a resident has no known volume`, async (pool) => {
    await setType(pool, "C4OreContainer_Placeable");
    await capVolumeWithUnknownResident(pool);
    const before = await chestRows(pool);
    await assert.rejects(() => call(pgTransactionalDb(pool)), /volume cannot be calculated safely/);
    assert.deepEqual(await chestRows(pool), before, "a refusal writes nothing");
  });
}
