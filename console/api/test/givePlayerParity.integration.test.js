import test from "node:test";
import assert from "node:assert/strict";
import { giveItemToPlayer, giveItemToStorage } from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { INJECTED, failingOnInsert } from "../test-support/failingInsertDb.js";

// Fork issue #1615 (one give path), the player path next to the Storage path.
// Real PostgreSQL. The player's backpack is an inventory like a container's, so
// the Storage give (raw actor id) and the player give can be pointed at the same
// one. For the same item and grade the stored rows are the same, apart from the
// differences listed below, which this file pins on purpose: they are decisions
// still open in #1615, and a later change to them has to change these tests.
//
// KNOWN DIFFERENCE 1 (today): the Storage give writes volume_override (NULL when the
// item has no catalog volume), the player give does not write the column at all.
// (Difference 3, the durability stats, is resolved by #1634: see the durability cases below.)
// KNOWN DIFFERENCE 2 (what #1636 leaves): the default grade of an item that takes a grade is 0 on the
// Storage give and 1 on the player give; an item that takes none is stored as 0 on both.
// A player's backpack stands in for any inventory here; the Storage give's ownership check (#1638) is
// switched off for these parity comparisons and tested on its own in giveStorageOwnership.
const UNCHECKED = { ownershipCheck: false };
const PLAYER_ACTOR = 123;
const BACKPACK = 9001;

function withDatabase(t, run) {
  return withIsolatedDatabase(t, {
    namePrefix: "dune_give_player_parity",
    unavailableLabel: "the player give parity integration test"
  }, async (pool) => {
    await pool.query(`
      create schema dune;
      create table dune.actors(id bigint primary key, class text, owner_account_id bigint, properties jsonb);
      create table dune.player_state(id bigint, player_pawn_id bigint, account_id bigint, player_controller_id bigint, online_status text);
      create table dune.inventories (
        id bigint primary key,
        actor_id bigint not null,
        inventory_type integer not null default 0,
        max_item_count integer not null,
        max_item_volume real not null default 0
      );
      create table dune.items (
        id bigint generated always as identity primary key,
        inventory_id bigint not null references dune.inventories(id) on delete cascade,
        template_id text not null,
        stack_size bigint not null check (stack_size > 0),
        quality_level bigint not null default 0,
        position_index bigint not null check (position_index >= 0),
        stats jsonb not null,
        volume_override real
      );
      insert into dune.actors values (${PLAYER_ACTOR}, 'PlayerCharacter', 44, '{}'::jsonb);
      insert into dune.player_state values (5, ${PLAYER_ACTOR}, 44, 55, 'Offline');
      insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values (${BACKPACK}, ${PLAYER_ACTOR}, 0, 40);
    `);
    return run(pool);
  });
}

async function shape(pool, { withVolume = false, withStats = false } = {}) {
  const { rows } = await pool.query(
    `select template_id, stack_size::text as stack_size, quality_level::text as quality_level
            ${withStats ? ", stats::text as stats" : ""}
            ${withVolume ? ", volume_override::text as volume_override" : ""}
       from dune.items where inventory_id = $1
      order by template_id, stack_size, position_index`, [BACKPACK]);
  return rows;
}

const empty = (pool) => pool.query("delete from dune.items where inventory_id = $1", [BACKPACK]);

const CASES = [
  { name: "one stack", request: { templateId: "ScrapMetal", quantity: 25, quality: 3 }, rows: 1 },
  // The catalog stack size of ScrapMetal is 500, so 4000 is 8 stacks. If that catalog entry changes, `rows` fails first.
  { name: "a quantity that needs more than one stack", request: { templateId: "ScrapMetal", quantity: 4000, quality: 3 }, rows: 8 }
];

for (const { name, request, rows } of CASES) {
  test(`real PostgreSQL: player give and Storage give store the same rows for ${name}`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      await giveItemToPlayer(db, PLAYER_ACTOR, request);
      const viaPlayer = await shape(pool);
      assert.equal(viaPlayer.length, rows, "the player path stored the expected number of stacks");
      await empty(pool);
      await giveItemToStorage(db, PLAYER_ACTOR, request, UNCHECKED);
      assert.deepEqual(await shape(pool), viaPlayer, "same item, same grade: same stored rows");
    });
  });
}

// Fork issue #1634 (decision 6 of #1615, resolved): both gives take the durability of a new item
// from the game's item table (StackAndDurability.MaxDurability in DT_BaseItems_*, build 1.6.0.1),
// which is 100 for an item that has durability and 0 for one that has none. Resources, schematics
// and the like carry only DecayedMaxDurability 0, like a naturally acquired row.
const FULL = { CurrentDurability: 100, MaxDurability: 100, DecayedMaxDurability: 100 };
const NONE = { DecayedMaxDurability: 0 };
const DURABILITY_CASES = [
  ["clothing", "Assassin_Light06_Unique_Top", FULL],
  ["a weapon", "AtreLMG1", FULL],
  ["a vehicle item", "BuggyBoost_0", FULL],
  ["misc equipment", "FullStabilizationBelt", FULL],
  ["a consumable that wears", "ArmorPack_Mentat", FULL],
  ["a resource", "ScrapMetal", NONE],
  ["a weapon-table row without durability", "BasicBuildingTool", NONE],
  ["a consumable without durability", "AntiRadiationPill", NONE],
  ["a schematic", "Assassin_Light06_Unique_Top_Schematic", NONE]
];

for (const [label, templateId, expected] of DURABILITY_CASES) {
  test(`real PostgreSQL: both gives store the game's durability for ${label} (${templateId})`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const durabilityOf = async () => (await shape(pool, { withStats: true }))
        .map((row) => JSON.parse(row.stats).FItemStackAndDurabilityStats?.[1]);
      await giveItemToPlayer(db, PLAYER_ACTOR, { templateId, quantity: 1, quality: 0 });
      assert.deepEqual(await durabilityOf(), [expected], "player give");
      await empty(pool);
      await giveItemToStorage(db, PLAYER_ACTOR, { templateId, quantity: 1, quality: 0 }, UNCHECKED);
      assert.deepEqual(await durabilityOf(), [expected], "Storage give");
    });
  });
}

// Fork issue #1636 (decision 4 of #1615, resolved): grade 0 to 5 on every path, kept only on
// augments, items with augment slots and schematics (the schematic's grade is its rank). On any
// other item the grade is ignored: the default is stored and the result says what was ignored.
async function gradesStored(pool) {
  const { rows } = await pool.query("select quality_level::int as q from dune.items where inventory_id = $1 order by id", [BACKPACK]);
  return rows.map((row) => row.q);
}

const GIVES = [
  ["player give", (db, request) => giveItemToPlayer(db, PLAYER_ACTOR, request)],
  ["Storage give", (db, request) => giveItemToStorage(db, PLAYER_ACTOR, request, UNCHECKED)]
];

for (const [path, give] of GIVES) {
  test(`real PostgreSQL: ${path}: grade is kept on a schematic (its rank), clothing and a weapon`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      for (const [templateId, grade] of [["Assassin_Light06_Unique_Top_Schematic", 4], ["Assassin_Light06_Unique_Top", 2], ["AtreLMG1", 5]]) {
        await empty(pool);
        const result = await give(db, { templateId, quantity: 1, quality: grade });
        assert.deepEqual(await gradesStored(pool), [grade], templateId);
        assert.equal(result.gradeIgnored, undefined, `${templateId}: nothing ignored`);
      }
    });
  });

  test(`real PostgreSQL: ${path}: an id the shipped catalog does not know keeps its grade (a newer game build is never judged)`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const result = await give(db, { templateId: "FutureBuildItem_Xyz", quantity: 1, quality: 3 });
      assert.deepEqual(await gradesStored(pool), [3]);
      assert.equal(result.gradeIgnored, undefined);
    });
  });

  test(`real PostgreSQL: ${path}: a grade on a resource is ignored, stored as 0, and the result says so`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const result = await give(db, { templateId: "ScrapMetal", quantity: 5, quality: 3 });
      assert.deepEqual(await gradesStored(pool), [0]);
      assert.equal(result.gradeIgnored, 3);
    });
  });

  test(`real PostgreSQL: ${path}: the default grade on a resource adds no note`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const result = await give(db, { templateId: "ScrapMetal", quantity: 5 });
      assert.deepEqual(await gradesStored(pool), [0]);
      assert.equal(result.gradeIgnored, undefined);
    });
  });

  test(`real PostgreSQL: ${path}: the grade range is 0 to 5 (a larger grade is refused, nothing is written)`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      for (const quality of [6, 1000000]) {
        await assert.rejects(() => give(db, { templateId: "AtreLMG1", quantity: 1, quality }), /grade|quality/i);
      }
      assert.deepEqual(await gradesStored(pool), []);
    });
  });
}

// Review L3 on #1635: what the game itself stores. A building tool is a weapon-table row whose item table gives it
// no durability; the game's own rows for it hold FCustomizationStats and the durability record only, no FWeaponItemStats
// (157 real rows checked on a copy of the live database). A real weapon keeps FWeaponItemStats.
for (const [label, templateId, expectedKeys] of [
  ["a building tool (weapon table, no durability)", "BasicBuildingTool", ["FCustomizationStats", "FItemStackAndDurabilityStats"]],
  ["a weapon", "AtreLMG1", ["FCustomizationStats", "FItemStackAndDurabilityStats", "FWeaponItemStats"]],
  // A real standalone augment row holds FAugmentItemStats and the durability record, nothing else (12 real rows checked).
  ["a standalone augment", "T6_Augment_Acuracy1", ["FAugmentItemStats", "FItemStackAndDurabilityStats"]]
]) {
  test(`real PostgreSQL: both gives store only the stats the game stores for ${label}`, async (t) => {
    await withDatabase(t, async (pool) => {
      const db = pgTransactionalDb(pool);
      const keysOf = async () => (await shape(pool, { withStats: true })).map((row) => Object.keys(JSON.parse(row.stats)).sort());
      await giveItemToPlayer(db, PLAYER_ACTOR, { templateId, quantity: 1, quality: 0 });
      assert.deepEqual(await keysOf(), [expectedKeys], "player give");
      await empty(pool);
      await giveItemToStorage(db, PLAYER_ACTOR, { templateId, quantity: 1, quality: 0 }, UNCHECKED);
      assert.deepEqual(await keysOf(), [expectedKeys], "Storage give");
    });
  });
}

test("real PostgreSQL: KNOWN DIFFERENCE 1: the Storage give writes volume_override, the player give leaves it unset", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    await giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "ScrapMetal", quantity: 25, quality: 3 });
    const viaPlayer = (await shape(pool, { withVolume: true })).map((row) => row.volume_override);
    await empty(pool);
    await giveItemToStorage(db, PLAYER_ACTOR, { templateId: "ScrapMetal", quantity: 25, quality: 3, itemVolume: 0.5 }, UNCHECKED);
    const viaStorage = (await shape(pool, { withVolume: true })).map((row) => row.volume_override);
    assert.deepEqual(viaPlayer, [null], "the player give never writes volume_override");
    assert.deepEqual(viaStorage, ["0.5"], "the Storage give records the volume it was given");
  });
});

test("real PostgreSQL: KNOWN DIFFERENCE 2 (what is left of it): the default grade of an item that takes one is 1 for a player give and 0 for a Storage give; an item that takes none is 0 on both", async (t) => {
  await withDatabase(t, async (pool) => {
    const db = pgTransactionalDb(pool);
    const stored = async () => (await shape(pool)).map((row) => row.quality_level);
    await giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "AtreLMG1", quantity: 1 });
    assert.deepEqual(await stored(), ["1"]);
    await empty(pool);
    await giveItemToStorage(db, PLAYER_ACTOR, { templateId: "AtreLMG1", quantity: 1 }, UNCHECKED);
    assert.deepEqual(await stored(), ["0"]);
    await empty(pool);
    await giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "ScrapMetal", quantity: 5 });
    assert.deepEqual(await stored(), ["0"]);
  });
});

for (const [label, nth, request] of [["one stack, failing on row 1", 1, { templateId: "ScrapMetal", quantity: 25, quality: 3 }], ["several stacks, failing on stack 3", 3, { templateId: "ScrapMetal", quantity: 4000, quality: 3 }]]) {
  test(`real PostgreSQL: a failure after inserted row ${nth} rolls the player give back completely (${label})`, async (t) => {
    await withDatabase(t, async (pool) => {
      const { db, seen } = failingOnInsert(pool, nth);
      await assert.rejects(() => giveItemToPlayer(db, PLAYER_ACTOR, request), new RegExp(INJECTED));
      assert.equal(seen.fired, true, `the failure was injected after insert statement ${nth} (saw ${seen.inserts})`);
      assert.deepEqual(await shape(pool), [], "a failed give leaves no partial rows");
    });
  });
}
