import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  addBaseContainerItem,
  fillItemToBaseContainer,
  fillItemToStorage,
  giveItemToBaseContainer,
  giveItemToStorage,
  giveMultipleItemsToBaseContainer
} from "../src/duneDb.js";
import { withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import {
  BUILDING_ACTOR,
  CHEST,
  GENERATOR,
  ORPHAN_PLACEABLE,
  OTHER_BUILDING_ACTOR,
  OTHER_CHEST,
  REFINERY
} from "../test-support/baseContainerFixture.js";
import { captureSnapshot, goldenSuite, resetBaseFixture } from "../test-support/giveCoreGolden.js";

// Fork issue #1615 (one shared give core): golden snapshots of the six container write functions as
// they behave today -- the Storage-tab give and fill (bare actor id), the base give and fill (ownership
// proved), the base batch give and the base slot add. A later refactor onto one core must keep every
// snapshot identical; a deliberate behaviour change has to change the golden file in the same PR.
// See test-support/giveCoreGolden.js for what a snapshot holds and how to regenerate the file.
//
// Real PostgreSQL, the shared base-container fixture rebuilt for every scenario: CHEST is a storage
// chest (45 slots) at the base BUILDING_ACTOR, holding ScrapMetal 500 (slot 0), MagnetiteOre 200
// (slot 1) and ScrapMetal 400 (slot 2): 195 volume by the catalog (0.15 and 0.3 per unit).
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CHEST_INVENTORY = CHEST * 10;
const golden = goldenSuite("container");

const sql = (text) => (pool) => pool.query(text);
const inventory = (assignments) => sql(`update dune.inventories set ${assignments} where id = ${CHEST_INVENTORY}`);

// Capacities, set on the chest before the call.
const SETUPS = {
  roomy: null,
  // Slot 1 freed: the lowest-free rule takes it, the highest-free rule takes slot 44.
  gappy: sql(`delete from dune.items where inventory_id = ${CHEST_INVENTORY} and position_index = 1`),
  // 5 slots, 3 used: room for two rows.
  slotLimited: inventory("max_item_count = 5"),
  // 198 volume, 195 used: 3.0 left, 20 ScrapMetal at 0.15.
  volumeLimited: inventory("max_item_volume = 198"),
  // 195 volume, 195 used: not one unit of anything with a volume.
  volumeNoRoom: inventory("max_item_volume = 195"),
  fullSlots: inventory("max_item_count = 3"),
  unlimited: inventory("max_item_count = 0, max_item_volume = 0"),
  // A resident item with no known volume in a volume-capped container.
  unknownResident: async (pool) => {
    await pool.query(`insert into dune.items (inventory_id, template_id, stack_size, position_index, stats)
      values (${CHEST_INVENTORY}, 'FutureBuildItem_Resident', 5, 10, '{}'::jsonb)`);
    await inventory("max_item_volume = 1000")(pool);
  },
  // The top slot taken while the chest is not full (what a give leaves behind).
  topSlotTaken: sql(`insert into dune.items (inventory_id, template_id, stack_size, position_index, stats)
    values (${CHEST_INVENTORY}, 'ScrapMetal', 1, 44, '{}'::jsonb)`),
  // A 1.6.0 type-restricted container: the Mineral Vault.
  typed: sql(`update dune.placeables set building_type = 'C4OreContainer_Placeable' where id = ${CHEST}`),
  hologram: sql(`update dune.placeables set is_hologram = true where id = ${CHEST}`)
};

const SCRAP = (quantity, extra = {}) => ({ templateId: "ScrapMetal", quantity, itemVolume: 0.15, ...extra });
const NO_VOLUME_ITEM = "Polarcap_ColdProtection_Consumable_T2"; // catalogued, stack size 20, no catalog volume
const SCHEMATIC = "Assassin_Light06_Unique_Top_Schematic";
const UNCATALOGUED = "FutureBuildItem_Xyz";

// Requests both the give and the fill are run with (the quantity is never 0 here: 0 means "to
// capacity" for a fill and is refused by a give; both are pinned separately below).
const SHARED_CASES = [
  ["scrap-1-roomy", "roomy", SCRAP(1)],
  ["scrap-250-roomy", "roomy", SCRAP(250)],
  ["scrap-1200-roomy-several-stacks", "roomy", SCRAP(1200)],
  ["scrap-1200-gappy", "gappy", SCRAP(1200)],
  ["scrap-1200-slot-limited", "slotLimited", SCRAP(1200)],
  ["scrap-1200-top-slot-taken", "topSlotTaken", SCRAP(1200)],
  ["scrap-100-volume-limited", "volumeLimited", SCRAP(100)],
  ["scrap-100-volume-limited-no-item-volume-sent", "volumeLimited", { templateId: "ScrapMetal", quantity: 100 }],
  ["scrap-1-volume-no-room", "volumeNoRoom", SCRAP(1)],
  ["scrap-5-full-slots", "fullSlots", SCRAP(5)],
  ["scrap-1200-unlimited", "unlimited", SCRAP(1200)],
  ["scrap-5-unknown-resident-volume", "unknownResident", SCRAP(5)],
  ["scrap-5-grade-3-ignored", "roomy", SCRAP(5, { quality: 3 })],
  ["no-catalog-volume-30-roomy", "roomy", { templateId: NO_VOLUME_ITEM, quantity: 30 }],
  ["no-catalog-volume-30-volume-limited", "volumeLimited", { templateId: NO_VOLUME_ITEM, quantity: 30 }],
  ["weapon-2-grade-3", "roomy", { templateId: "AtreLMG1", quantity: 2, quality: 3, itemVolume: 5 }],
  ["schematic-1-grade-4", "roomy", { templateId: SCHEMATIC, quantity: 1, quality: 4 }],
  ["uncatalogued-7-grade-2", "roomy", { templateId: UNCATALOGUED, quantity: 7, quality: 2 }],
  ["standalone-augment-grade-3", "roomy", { templateId: "T6_Augment_Acuracy1", quantity: 1, quality: 3, itemVolume: 0.5 }],
  ["pre-augmented-weapon", "roomy", { templateId: "UniqueSword_05", quantity: 1, augments: ["T6_Augment_Melee1"], augmentQuality: 4, itemVolume: 1 }],
  ["typed-container-refuses-spicesand", "typed", { templateId: "SpiceSand", quantity: 5, itemVolume: 0.15 }],
  ["typed-container-accepts-copperbar", "typed", { templateId: "CopperBar", quantity: 5, itemVolume: 0.25 }],
  ["grade-6-refused", "roomy", { templateId: "AtreLMG1", quantity: 1, quality: 6 }]
];

const GIVE_ONLY_CASES = [
  ["quantity-0-refused", "roomy", SCRAP(0)]
];

const FILL_ONLY_CASES = [
  ["to-capacity-roomy", "roomy", SCRAP(0)],
  ["to-capacity-gappy", "gappy", SCRAP(0)],
  ["to-capacity-slot-limited", "slotLimited", SCRAP(0)],
  ["to-capacity-volume-limited", "volumeLimited", SCRAP(0)],
  ["to-capacity-volume-no-room", "volumeNoRoom", SCRAP(0)],
  ["to-capacity-full-slots", "fullSlots", SCRAP(0)],
  // Storage tab: hits the per-operation row limit. Base container: refused, because a container with no slot limit and
  // no volume limit has no measurable capacity (upstream rule, taken in the upstream sync).
  ["to-capacity-unlimited-hits-row-limit", "unlimited", SCRAP(0)],
  ["to-capacity-no-catalog-volume", "roomy", { templateId: NO_VOLUME_ITEM, quantity: 0 }],
  ["to-capacity-typed-container-refuses-spicesand", "typed", { templateId: "SpiceSand", quantity: 0, itemVolume: 0.15 }]
];

const PATHS = {
  "storage-give": (request) => (db) => giveItemToStorage(db, CHEST, request),
  "base-give": (request) => (db) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, request),
  "storage-fill": (request) => (db) => fillItemToStorage(db, REPO_ROOT, CHEST, request),
  "base-fill": (request) => (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, request)
};

const SCENARIOS = [];
function scenario(name, setup, run) {
  if (typeof setup === "string" && !Object.hasOwn(SETUPS, setup)) throw new Error(`unknown setup ${setup}`);
  SCENARIOS.push({ name, setup: typeof setup === "string" ? SETUPS[setup] : setup, run });
}

for (const [path, call] of Object.entries(PATHS)) {
  const cases = [...SHARED_CASES, ...(path.endsWith("give") ? GIVE_ONLY_CASES : FILL_ONLY_CASES)];
  for (const [name, setup, request] of cases) scenario(`${path}/${name}`, setup, call(request));
}

// Targets the Storage tab does not list, and the ghost of a chest it does.
const STORAGE_REFUSALS = [
  ["generator", GENERATOR, "roomy"],
  ["refinery", REFINERY, "roomy"],
  ["chest-tied-to-no-base", ORPHAN_PLACEABLE, "roomy"],
  ["actor-that-does-not-exist", 999999, "roomy"],
  ["hologram-chest", CHEST, "hologram"]
];
for (const [name, actor, setup] of STORAGE_REFUSALS) {
  scenario(`storage-give/refuses-${name}`, setup, (db) => giveItemToStorage(db, actor, SCRAP(5)));
  scenario(`storage-fill/refuses-${name}`, setup, (db) => fillItemToStorage(db, REPO_ROOT, actor, SCRAP(5)));
}

// The base routes prove the container belongs to the base and is in the Storage group.
const BASE_REFUSALS = [
  ["another-bases-chest", BUILDING_ACTOR, OTHER_CHEST],
  ["chest-through-another-base", OTHER_BUILDING_ACTOR, CHEST],
  ["refinery-not-storage-group", BUILDING_ACTOR, REFINERY],
  ["generator-not-listed", BUILDING_ACTOR, GENERATOR],
  ["chest-tied-to-no-base", BUILDING_ACTOR, ORPHAN_PLACEABLE]
];
for (const [name, base, placeable] of BASE_REFUSALS) {
  scenario(`base-give/refuses-${name}`, "roomy", (db) => giveItemToBaseContainer(db, base, placeable, SCRAP(5)));
  scenario(`base-fill/refuses-${name}`, "roomy", (db) => fillItemToBaseContainer(db, REPO_ROOT, base, placeable, SCRAP(5)));
  scenario(`batch/refuses-${name}`, "roomy", (db) => giveMultipleItemsToBaseContainer(db, base, placeable, { items: [SCRAP(5)] }));
  scenario(`add/refuses-${name}`, "roomy", (db) => addBaseContainerItem(db, base, placeable, { itemId: "ScrapMetal", quantity: 5 }));
}

// The batch give: one transaction, one shared slot and volume state, a shared per-operation row
// budget (1000 rows), per-item result rows, and (fork issue #1615, operator decision 2026-12-15) all or nothing:
// the first item that does not fit whole refuses the whole batch and nothing is written.
const batch = (items) => (db) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items });
const BATCH_CASES = [
  ["one-item", "roomy", [SCRAP(25)]],
  ["several-items", "roomy", [
    SCRAP(25),
    { templateId: "CopperBar", quantity: 10, itemVolume: 0.25 },
    { templateId: "AtreLMG1", quantity: 1, quality: 2, itemVolume: 5 },
    { templateId: NO_VOLUME_ITEM, quantity: 5 },
    { templateId: UNCATALOGUED, quantity: 3, quality: 1 }
  ]],
  ["several-items-gappy", "gappy", [SCRAP(1200), { templateId: "CopperBar", quantity: 10, itemVolume: 0.25 }]],
  // 800 rows, then 300 more wanted with 200 left in the budget: the second item would be clamped by "stack-rows",
  // so the whole batch is refused and the first item's rows are not written either.
  ["row-budget-refuses-mid-item", "unlimited", [
    SCRAP(400000),
    { templateId: "CopperBar", quantity: 150000, itemVolume: 0.25 },
    { templateId: NO_VOLUME_ITEM, quantity: 5 }
  ]],
  // Exactly 1000 rows, not clamped: the next item finds the budget spent, so the whole batch is refused.
  ["row-budget-spent-refuses-next-item", "unlimited", [SCRAP(500000), { templateId: "CopperBar", quantity: 5, itemVolume: 0.25 }]],
  // 3.0 volume left: 10 fit whole (1.5), the next would be cut from 50 to 10: the whole batch is refused.
  ["refuses-when-volume-runs-out-mid-batch", "volumeLimited", [SCRAP(10), SCRAP(50), { templateId: "CopperBar", quantity: 5, itemVolume: 0.25 }]],
  // Two free slots: two items fit, the third finds the chest full: the whole batch is refused.
  ["refuses-when-slots-run-out-mid-batch", "slotLimited", [
    SCRAP(25),
    { templateId: "CopperBar", quantity: 10, itemVolume: 0.25 },
    { templateId: "AtreLMG1", quantity: 1, itemVolume: 5 },
    SCRAP(5)
  ]],
  ["refuses-slot-clamp-within-one-item", "slotLimited", [SCRAP(1200), SCRAP(5)]],
  ["refuses-no-volume-room", "volumeNoRoom", [SCRAP(5), { templateId: NO_VOLUME_ITEM, quantity: 5 }]],
  ["refuses-full-slots", "fullSlots", [SCRAP(5)]],
  ["volume-limited-no-item-volume-sent", "volumeLimited", [{ templateId: "ScrapMetal", quantity: 100 }]],
  // Unlike the single give, the batch reads the volume of a volume-capped container up front.
  ["unknown-resident-volume-item-without-volume", "unknownResident", [{ templateId: NO_VOLUME_ITEM, quantity: 5 }]],
  // A type-restricted container refuses the whole batch for an item it does not accept (nothing is skipped).
  ["typed-container-refuses-whole-batch", "typed", [
    { templateId: "CopperBar", quantity: 5, itemVolume: 0.25 },
    { templateId: "SpiceSand", quantity: 5, itemVolume: 0.15 },
    SCRAP(5)
  ]],
  // A full typed container: the first item does not fit, so the batch is refused naming it.
  ["typed-container-full-refuses-whole-batch", async (pool) => { await SETUPS.typed(pool); await SETUPS.fullSlots(pool); }, [
    { templateId: "CopperBar", quantity: 5, itemVolume: 0.25 },
    { templateId: "SpiceSand", quantity: 5, itemVolume: 0.15 },
    SCRAP(5)
  ]],
  ["grades-and-augments", "roomy", [
    SCRAP(5, { quality: 3 }),
    { templateId: SCHEMATIC, quantity: 1, quality: 4 },
    { templateId: "T6_Augment_Acuracy1", quantity: 1, quality: 3, itemVolume: 0.5 },
    { templateId: "UniqueSword_05", quantity: 1, augments: ["T6_Augment_Melee1"], augmentQuality: 4, itemVolume: 1 }
  ]],
  ["empty-list-refused", "roomy", []],
  ["more-than-50-items-refused", "roomy", Array.from({ length: 51 }, () => SCRAP(1))],
  ["one-bad-item-refuses-all", "roomy", [SCRAP(5), { templateId: "AtreLMG1", quantity: 1, quality: 6 }]]
];
for (const [name, setup, items] of BATCH_CASES) scenario(`batch/${name}`, setup, batch(items));

// The slot add: exactly one row in one slot, never merged or split; the catalog volume is used when
// the caller sends none.
const add = (request) => (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, request);
const ADD_CASES = [
  ["normal", "roomy", { itemId: "ScrapMetal", quantity: 25 }],
  ["stack-clamp", "roomy", { itemId: "ScrapMetal", quantity: 1200 }],
  ["stack-clamp-no-catalog-volume", "roomy", { itemId: NO_VOLUME_ITEM, quantity: 30 }],
  ["volume-clamp", "volumeLimited", { itemId: "ScrapMetal", quantity: 100 }],
  ["stack-and-volume-clamp", "volumeLimited", { itemId: "ScrapMetal", quantity: 1200 }],
  ["volume-no-room", "volumeNoRoom", { itemId: "ScrapMetal", quantity: 1 }],
  ["explicit-item-volume", "volumeLimited", { itemId: "ScrapMetal", quantity: 100, itemVolume: 0.3 }],
  ["slot-full", "fullSlots", { itemId: "ScrapMetal", quantity: 5 }],
  ["gappy-uses-max-plus-one", "gappy", { itemId: "ScrapMetal", quantity: 5 }],
  ["top-slot-taken", "topSlotTaken", { itemId: "ScrapMetal", quantity: 5 }],
  ["unlimited", "unlimited", { itemId: "ScrapMetal", quantity: 5 }],
  ["unknown-resident-volume", "unknownResident", { itemId: "ScrapMetal", quantity: 5 }],
  ["uncatalogued-grade-2", "volumeLimited", { itemId: UNCATALOGUED, quantity: 3, quality: 2 }],
  ["weapon-grade-3", "roomy", { itemId: "AtreLMG1", quantity: 1, quality: 3 }],
  ["resource-grade-3-ignored", "roomy", { itemId: "ScrapMetal", quantity: 5, quality: 3 }],
  ["standalone-augment-grade-3", "roomy", { itemId: "T6_Augment_Acuracy1", quantity: 1, quality: 3 }],
  ["pre-augmented-weapon", "roomy", { itemId: "UniqueSword_05", quantity: 1, augments: ["T6_Augment_Melee1"], augmentQuality: 4 }],
  ["typed-container-refuses-spicesand", "typed", { itemId: "SpiceSand", quantity: 5 }],
  ["typed-container-accepts-copperbar", "typed", { itemId: "CopperBar", quantity: 5 }],
  ["quantity-0-refused", "roomy", { itemId: "ScrapMetal", quantity: 0 }]
];
for (const [name, setup, request] of ADD_CASES) scenario(`add/${name}`, setup, add(request));

test("real PostgreSQL: give-core golden snapshots of the container give, fill, batch and add paths", async (t) => {
  await withIsolatedDatabase(t, {
    namePrefix: "dune_give_core_golden",
    unavailableLabel: "the give-core characterization test"
  }, async (pool) => {
    for (const { name, setup, run } of SCENARIOS) {
      await t.test(name, async () => {
        await resetBaseFixture(pool);
        if (setup) await setup(pool);
        golden.check(name, await captureSnapshot(pool, run));
      });
    }
    await t.test("every scenario is in the golden file and matches it", () => golden.summary());
  });
});
