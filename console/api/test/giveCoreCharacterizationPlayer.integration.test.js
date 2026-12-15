import test from "node:test";
import { giveItemToPlayer } from "../src/duneDb.js";
import { withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BACKPACK, PLAYER_ACTOR, captureSnapshot, goldenSuite, resetPlayerFixture } from "../test-support/giveCoreGolden.js";

// Fork issue #1615 (one shared give core): golden snapshots of the player give as it behaves today,
// the seventh write function next to the six container paths in giveCoreCharacterization. See
// test-support/giveCoreGolden.js for what a snapshot holds and how to regenerate the golden file.
//
// Real PostgreSQL, the player fixture rebuilt for every scenario: an offline player whose backpack
// (40 slots) holds ScrapMetal 100 in slot 0 and MagnetiteOre 50 in slot 2, slot 1 free.
const golden = goldenSuite("player");

const backpack = (assignments) => (pool) => pool.query(`update dune.inventories set ${assignments} where id = ${BACKPACK}`);
const SETUPS = {
  roomy: null,
  slotLimited: backpack("max_item_count = 4"),
  fullSlots: backpack("max_item_count = 2"),
  unlimited: backpack("max_item_count = 0"),
  // A volume limit far below what is in the backpack: since #1615 (a) the player give checks volume and refuses.
  tinyVolume: backpack("max_item_volume = 1"),
  online: (pool) => pool.query(`update dune.player_state set online_status = 'Online' where player_pawn_id = ${PLAYER_ACTOR}`)
};

const CASES = [
  ["resource-25", "roomy", { templateId: "ScrapMetal", quantity: 25 }],
  ["resource-1200-several-stacks", "roomy", { templateId: "ScrapMetal", quantity: 1200 }],
  ["resource-1200-slot-limited-refuses", "slotLimited", { templateId: "ScrapMetal", quantity: 1200 }],
  ["resource-1200-unlimited", "unlimited", { templateId: "ScrapMetal", quantity: 1200 }],
  ["resource-5-full-slots-refuses", "fullSlots", { templateId: "ScrapMetal", quantity: 5 }],
  ["resource-100-volume-limit-refuses", "tinyVolume", { templateId: "ScrapMetal", quantity: 100 }],
  ["resource-grade-3-ignored", "roomy", { templateId: "ScrapMetal", quantity: 5, quality: 3 }],
  ["resource-grade-0", "roomy", { templateId: "ScrapMetal", quantity: 5, quality: 0 }],
  ["no-catalog-volume-30", "roomy", { templateId: "Polarcap_ColdProtection_Consumable_T2", quantity: 30 }],
  ["weapon-grade-4", "roomy", { templateId: "AtreLMG1", quantity: 1, quality: 4 }],
  ["weapon-default-grade", "roomy", { templateId: "AtreLMG1", quantity: 1 }],
  ["weapon-3-several-rows", "roomy", { templateId: "AtreLMG1", quantity: 3, quality: 2 }],
  ["schematic-grade-4", "roomy", { templateId: "Assassin_Light06_Unique_Top_Schematic", quantity: 1, quality: 4 }],
  ["uncatalogued-7-grade-2", "roomy", { templateId: "FutureBuildItem_Xyz", quantity: 7, quality: 2 }],
  ["standalone-augment-grade-3", "roomy", { templateId: "T6_Augment_Acuracy1", quantity: 1, quality: 3 }],
  ["pre-augmented-weapon-offline", "roomy", { templateId: "UniqueSword_05", quantity: 1, quality: 0, augments: ["T6_Augment_Melee1"], augmentQuality: 4 }],
  ["pre-augmented-weapon-online-refused", "online", { templateId: "UniqueSword_05", quantity: 1, quality: 0, augments: ["T6_Augment_Melee1"], augmentQuality: 4 }],
  ["pre-augmented-weapon-online-allowed", "online", { templateId: "UniqueSword_05", quantity: 1, quality: 0, augments: ["T6_Augment_Melee1"], augmentQuality: 4, allowOnlinePreAugmented: true }],
  ["resource-online", "online", { templateId: "ScrapMetal", quantity: 5 }],
  ["augment-on-a-resource-refused", "roomy", { templateId: "ScrapMetal", quantity: 1, augments: ["T6_Augment_Melee1"] }],
  ["grade-6-refused", "roomy", { templateId: "AtreLMG1", quantity: 1, quality: 6 }],
  ["quantity-0-refused", "roomy", { templateId: "ScrapMetal", quantity: 0 }]
];

const SCENARIOS = CASES.map(([name, setup, request]) => {
  if (!Object.hasOwn(SETUPS, setup)) throw new Error(`unknown setup ${setup}`);
  return { name, setup: SETUPS[setup], run: (db) => giveItemToPlayer(db, PLAYER_ACTOR, request) };
});
SCENARIOS.push({ name: "player-not-found", setup: null, run: (db) => giveItemToPlayer(db, 999999, { templateId: "ScrapMetal", quantity: 5 }) });

test("real PostgreSQL: give-core golden snapshots of the player give", async (t) => {
  await withIsolatedDatabase(t, {
    namePrefix: "dune_give_core_golden_player",
    unavailableLabel: "the player give-core characterization test"
  }, async (pool) => {
    for (const { name, setup, run } of SCENARIOS) {
      await t.test(name, async () => {
        await resetPlayerFixture(pool);
        if (setup) await setup(pool);
        golden.check(name, await captureSnapshot(pool, run));
      });
    }
    await t.test("every scenario is in the golden file and matches it", () => golden.summary());
  });
});
