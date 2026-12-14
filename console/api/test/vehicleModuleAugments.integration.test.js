import test from "node:test";
import assert from "node:assert/strict";
import { augmentVehicleModule, inspectVehicleModuleAugment } from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// Mounted vehicle parts are dune.vehicle_modules rows, not dune.items rows. A
// part that carries augments keeps them under the same key an item uses,
// stats->'FAugmentedItemStats', as [[], { AppliedAugments, AppliedAugmentRollData,
// AppliedAugmentQualities }]; a part with none holds [[], {}]. These tests use
// exactly that stored shape.

const SCHEMA = `
  create schema dune;

  create table dune.actors (
    id bigint primary key,
    class text,
    owner_account_id bigint,
    state text,
    map text,
    partition_id bigint
  );
  create table dune.player_state (
    id bigint primary key,
    account_id bigint,
    player_controller_id bigint,
    player_pawn_id bigint,
    online_status text
  );
  create table dune.vehicle_modules (
    id bigint primary key,
    vehicle_id bigint not null,
    template_id text not null,
    stats jsonb,
    quality_level smallint
  );
  create table dune.items (
    id bigint primary key,
    template_id text,
    stats jsonb,
    quality_level smallint
  );
  create table dune.specialization_keystones_map (id smallint primary key, name text);
  create table dune.purchased_specialization_keystones (
    player_id bigint not null,
    keystone_id bigint not null,
    primary key (player_id, keystone_id)
  );
`;

const OWNER = { pawn: 100, account: 10, controller: 110 };
const OTHER = { pawn: 101, account: 20, controller: 120 };

const ORNI_PSU = "OrnithopterMediumGenerator_PolarCap_6_Unique";
const BUGGY_PSU = "BuggyGenerator_PolarCap_6_Unique";

const AIR = "T6_Augment_Vehicle_AirHandling1";
const HEAT = "T6_Augment_Vehicle_HeatReduction1";
const GROUND = "T6_Augment_Vehicle_GroundHandling1";
const ARMOR = "T6_Augment_Vehicle_Armor1";

const durabilityStats = [[], { CurrentDurability: 1750, MaxDurability: 1750, DecayedMaxDurability: 1750 }];
const customizationStats = [[], { SomeCustomization: true }];
const waterStats = [[], { WaterLevel: 12.5 }];

function moduleStats(augmentedItemStats) {
  const stats = {
    FCustomizationStats: customizationStats,
    FVehicleModuleDurabilityStats: durabilityStats,
    FVehicleModuleWaterStorageStats: waterStats
  };
  if (augmentedItemStats !== undefined) stats.FAugmentedItemStats = augmentedItemStats;
  return JSON.stringify(stats);
}

const EMPTY = [[], {}];
const INSTALLED = [[], {
  AppliedAugments: [{ Name: HEAT }],
  AppliedAugmentRollData: [{ StatRolls: [0.5, 0.25, 0.75, 1], AppliedEffectIndices: [] }],
  AppliedAugmentQualities: [5]
}];

async function withDatabase(t, run) {
  return withIsolatedDatabase(t, {
    namePrefix: "vehicle_module_augments",
    unavailableLabel: "the vehicle module augment integration test"
  }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(`
      insert into dune.actors (id, class, owner_account_id, state, map, partition_id) values
        (${OWNER.pawn}, '/Game/PlayerCharacter', ${OWNER.account}, 'Default', 'Survival_1', 1),
        (${OTHER.pawn}, '/Game/PlayerCharacter', ${OTHER.account}, 'Default', 'Survival_1', 1),
        (200, '/Game/Vehicle', ${OWNER.account}, 'Default', 'Survival_1', 1),
        (201, '/Game/Vehicle', ${OWNER.account}, 'Default', 'Survival_1', 1),
        (300, '/Game/Vehicle', ${OTHER.account}, 'Default', 'Survival_1', 1);
      insert into dune.player_state (id, account_id, player_controller_id, player_pawn_id, online_status) values
        (1, ${OWNER.account}, ${OWNER.controller}, ${OWNER.pawn}, 'Offline'),
        (2, ${OTHER.account}, ${OTHER.controller}, ${OTHER.pawn}, 'Offline');
      insert into dune.specialization_keystones_map (id, name) values
        (222, 'Crafting_CraftingKeystone_VehicleAugmentSlots9'),
        (228, 'Crafting_CraftingKeystone_VehicleAugmentSlots81');
      insert into dune.vehicle_modules (id, vehicle_id, template_id, stats) values
        (1, 200, '${ORNI_PSU}', '${moduleStats(EMPTY)}'),
        (2, 200, 'OrnithopterMediumInventory_5', '${moduleStats(EMPTY)}'),
        (3, 201, '${BUGGY_PSU}', '${moduleStats(INSTALLED)}'),
        (4, 200, 'OrnithopterMediumGenerator_6', '${moduleStats(EMPTY)}'),
        (5, 300, '${BUGGY_PSU}', '${moduleStats(EMPTY)}'),
        (6, 201, '${ORNI_PSU}', '${moduleStats()}');
    `);
    return run(pgTransactionalDb(pool), pool);
  });
}

const stats = async (pool, id) => (await pool.query("select stats from dune.vehicle_modules where id=$1", [id])).rows[0].stats;
const snapshot = async (pool) => (await pool.query("select id, stats from dune.vehicle_modules order by id")).rows;
const keystones = async (pool) => (await pool.query("select player_id, keystone_id from dune.purchased_specialization_keystones order by keystone_id")).rows;
const apply = (db, augments, overrides = {}) => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments, augmentQuality: 5, ...overrides });

test("real PostgreSQL: augments are written to a mounted PSU in the stored item shape and nothing else in its stats changes", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const before = await snapshot(pool);
    const result = await apply(db, [AIR, HEAT]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.augments, [AIR, HEAT]);
    assert.deepEqual(result.previous, []);

    const after = await stats(pool, 1);
    assert.deepEqual(after.FAugmentedItemStats[0], []);
    assert.deepEqual(after.FAugmentedItemStats[1].AppliedAugments, [{ Name: AIR }, { Name: HEAT }]);
    assert.deepEqual(after.FAugmentedItemStats[1].AppliedAugmentQualities, [5, 5]);
    const rolls = after.FAugmentedItemStats[1].AppliedAugmentRollData;
    assert.equal(rolls.length, 2);
    for (const roll of rolls) {
      assert.ok(roll.StatRolls.length > 0 && roll.StatRolls.every((value) => value === 1));
      assert.deepEqual(roll.AppliedEffectIndices, []);
    }
    // Only FAugmentedItemStats may change: durability, water and customization stay byte-identical.
    assert.deepEqual(after.FVehicleModuleDurabilityStats, durabilityStats);
    assert.deepEqual(after.FVehicleModuleWaterStorageStats, waterStats);
    assert.deepEqual(after.FCustomizationStats, customizationStats);
    // No other part of any vehicle is touched.
    const rest = (await snapshot(pool)).filter((row) => row.id !== "1" && row.id !== 1);
    assert.deepEqual(rest, before.filter((row) => Number(row.id) !== 1));
  });
});

test("real PostgreSQL: a part whose stats have no augment key at all gets one", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 6, augments: [AIR], augmentQuality: 5 });
    const after = await stats(pool, 6);
    assert.deepEqual(after.FAugmentedItemStats[1].AppliedAugments, [{ Name: AIR }]);
    assert.deepEqual(after.FVehicleModuleDurabilityStats, durabilityStats);
  });
});

test("real PostgreSQL: keeping an installed augment keeps its stored roll and grade, adding one beside it does not re-roll it", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const result = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [HEAT, ARMOR], augmentQuality: 2 });
    assert.deepEqual(result.previous, [HEAT]);
    const after = (await stats(pool, 3)).FAugmentedItemStats[1];
    assert.deepEqual(after.AppliedAugments, [{ Name: HEAT }, { Name: ARMOR }]);
    assert.deepEqual(after.AppliedAugmentRollData[0], { StatRolls: [0.5, 0.25, 0.75, 1], AppliedEffectIndices: [] });
    assert.equal(after.AppliedAugmentQualities[0], 5);
    assert.ok(after.AppliedAugmentQualities[1] >= 2);
  });
});

test("real PostgreSQL: an empty selection removes every augment and leaves the stored empty form", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const result = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [] });
    assert.deepEqual(result.augments, []);
    assert.deepEqual(result.previous, [HEAT]);
    const after = await stats(pool, 3);
    assert.deepEqual(after.FAugmentedItemStats, [[], {}]);
    assert.deepEqual(after.FVehicleModuleDurabilityStats, durabilityStats);
    assert.deepEqual(after.FVehicleModuleWaterStorageStats, waterStats);
  });
});

test("real PostgreSQL: removing one of two augments leaves the other as it was", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [HEAT, ARMOR], augmentQuality: 5 });
    await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [HEAT] });
    const after = (await stats(pool, 3)).FAugmentedItemStats[1];
    assert.deepEqual(after.AppliedAugments, [{ Name: HEAT }]);
    assert.deepEqual(after.AppliedAugmentRollData, [{ StatRolls: [0.5, 0.25, 0.75, 1], AppliedEffectIndices: [] }]);
    assert.deepEqual(after.AppliedAugmentQualities, [5]);
  });
});

test("real PostgreSQL: applying the same set twice gives the same stored result", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await apply(db, [AIR, HEAT]);
    const first = await stats(pool, 1);
    await apply(db, [AIR, HEAT]);
    assert.deepEqual(await stats(pool, 1), first);
  });
});

test("real PostgreSQL: no character's progression is written, because the edit is made on the vehicle", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query("create table dune.specialization_tracks (player_id bigint, track_type text, xp_amount bigint, level real)");
    await apply(db, [AIR, HEAT]);
    assert.equal((await keystones(pool)).length, 0);
    assert.equal((await pool.query("select count(*)::int as n from dune.specialization_tracks")).rows[0].n, 0);
  });
});

test("real PostgreSQL: stats outside the augment key keep their stored bytes, including numbers JavaScript would round", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query(`update dune.vehicle_modules set stats = '{"FVehicleModuleDurabilityStats":[[],{"CurrentDurability":1750.0,"Big":9007199254740993}],"FAugmentedItemStats":[[],{}]}'::jsonb where id = 1`);
    const before = (await pool.query("select (stats - 'FAugmentedItemStats')::text as rest from dune.vehicle_modules where id = 1")).rows[0].rest;
    await apply(db, [AIR]);
    const after = (await pool.query("select (stats - 'FAugmentedItemStats')::text as rest from dune.vehicle_modules where id = 1")).rows[0].rest;
    assert.equal(after, before);
    assert.match(after, /9007199254740993/);
  });
});

test("real PostgreSQL: removing the augments keeps any other key stored beside them", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query(`update dune.vehicle_modules set stats = jsonb_set(stats, '{FAugmentedItemStats,1,Extra}', '7'::jsonb) where id = 3`);
    await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [] });
    assert.deepEqual((await stats(pool, 3)).FAugmentedItemStats, [[], { Extra: 7 }]);
  });
});

const refusals = [
  ["a part that cannot carry augments (a non-unique PSU)", (db) => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 200, moduleId: 4, augments: [AIR] }), /cannot carry augments|no supported augment slots/i],
  ["a storage module", (db) => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 200, moduleId: 2, augments: [AIR] }), /cannot carry augments|no supported augment slots/i],
  ["an augment that does not fit that vehicle (ground handling on an ornithopter PSU)", (db) => apply(db, [GROUND]), /Cannot apply T6_Augment_Vehicle_GroundHandling1/],
  ["an item that is not an augment", (db) => apply(db, ["Buggy_Chassis_6"]), /Cannot apply/],
  ["more augments than the PSU has slots", (db) => apply(db, [AIR, HEAT, ARMOR]), /supports up to 2/],
  ["a part that is not on the named vehicle", (db) => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 1, augments: [AIR] }), /not found/i],
  ["a vehicle owned by someone else", (db) => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 300, moduleId: 5, augments: [AIR] }), /not owned by the selected player/i],
  ["a request with no augment list (which must not be read as remove-all)", (db) => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3 }), /must be a list/],
  ["a player that does not exist", (db) => augmentVehicleModule(db, 9999, { vehicleId: 200, moduleId: 1, augments: [AIR] }), /player/i]
];

for (const [name, run, message] of refusals) {
  test(`real PostgreSQL: refuses ${name} and writes nothing`, async (t) => {
    await withDatabase(t, async (db, pool) => {
      const before = await snapshot(pool);
      await assert.rejects(() => run(db), message);
      assert.deepEqual(await snapshot(pool), before);
      assert.equal((await keystones(pool)).length, 0);
    });
  });
}

test("real PostgreSQL: a template that has augment slots but is not a vehicle PSU is refused by the PSU rule itself, even when asked to remove", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query("update dune.vehicle_modules set template_id = $1 where id = 4", ["HoltzmanShieldActiveDrain_Unique_01"]);
    const before = await snapshot(pool);
    for (const augments of [[], [AIR]]) {
      await assert.rejects(() => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 200, moduleId: 4, augments }), /Only a vehicle power supply unit/);
    }
    assert.deepEqual(await snapshot(pool), before);
  });
});

test("real PostgreSQL: refuses while the owner is online, or another character on the same account is", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const before = await snapshot(pool);
    await pool.query("update dune.player_state set online_status='Online' where id=1");
    await assert.rejects(() => apply(db, [AIR]), /offline/i);
    await pool.query("update dune.player_state set online_status='Offline' where id=1");
    await pool.query(`insert into dune.player_state (id, account_id, player_controller_id, player_pawn_id, online_status)
      values (3, ${OWNER.account}, 130, 103, 'Online')`);
    await assert.rejects(() => apply(db, [AIR]), /offline/i);
    assert.deepEqual(await snapshot(pool), before);
  });
});

for (const state of ["Travel", "VehicleBackup", "VehicleRecovery"]) {
  test(`real PostgreSQL: refuses a vehicle that is ${state} and writes nothing`, async (t) => {
    await withDatabase(t, async (db, pool) => {
      await pool.query("update dune.actors set state=$1 where id=200", [state]);
      const before = await snapshot(pool);
      await assert.rejects(() => apply(db, [AIR]), /In Transit|Vehicle Backup|Stored for Recovery/);
      assert.deepEqual(await snapshot(pool), before);
    });
  });
}

test("real PostgreSQL: refuses when the game update that adds vehicle augment slots is missing, writing nothing", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query("delete from dune.specialization_keystones_map");
    const before = await snapshot(pool);
    await assert.rejects(() => apply(db, [AIR]), /Blood and Ice/);
    assert.deepEqual(await snapshot(pool), before);
  });
});

test("real PostgreSQL: a database that cannot tell a vehicle's lifecycle state is refused rather than assumed idle", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query("alter table dune.actors drop column state");
    const before = await snapshot(pool);
    await assert.rejects(() => apply(db, [AIR]), /lifecycle state/);
    await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [AIR] }), /lifecycle state/);
    assert.deepEqual(await snapshot(pool), before);
  });
});

test("real PostgreSQL: a failure after the stats are built rolls back, including the keystone unlock", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query(`create function dune.fail_module_update() returns trigger language plpgsql as $$ begin raise exception 'forced failure'; end $$;
      create trigger fail_module_update before update on dune.vehicle_modules for each row execute function dune.fail_module_update();`);
    const before = await snapshot(pool);
    await assert.rejects(() => apply(db, [AIR]), /forced failure/);
    assert.deepEqual(await snapshot(pool), before);
    assert.equal((await keystones(pool)).length, 0);
  });
});

test("real PostgreSQL: the preflight names the vehicle's map partition and applies the same refusals without writing", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const before = await snapshot(pool);
    const inspection = await inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [AIR, HEAT] });
    assert.equal(inspection.ok, true);
    assert.equal(inspection.module.templateId, ORNI_PSU);
    assert.equal(inspection.target.partitionId, 1);
    assert.equal(inspection.target.actorMap, "Survival_1");
    assert.equal(inspection.target.connected, false);
    assert.equal(inspection.restartSupported, false);
    await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [GROUND] }), /Cannot apply/);
    await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 300, moduleId: 5, augments: [AIR] }), /not owned/i);
    await pool.query("update dune.player_state set online_status='Online' where id=1");
    await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [AIR] }), /offline/i);
    assert.deepEqual(await snapshot(pool), before);
  });
});

test("real PostgreSQL: the preflight reports a connected map server so the route can stop it first", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query(`
      create table dune.world_partition (partition_id bigint primary key, map text, dimension_index int, server_id text);
      insert into dune.world_partition values (1, 'Survival_1', 0, 'fixture-server');`);
    const stopped = await inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [AIR] });
    assert.equal(stopped.restartSupported, true);
    assert.equal(stopped.target.partitionMap, "Survival_1");
    assert.equal(stopped.target.connected, false);
    const client = await pool.connect();
    try {
      await client.query("set application_name = 'DuneSandbox - fixture-server'");
      const running = await inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [AIR] });
      assert.equal(running.target.connected, true);
    } finally {
      client.release();
    }
  });
});

// Copilot review on the 1592 draft: an entry that is not a template id must be refused, not dropped. A list such
// as [null] used to normalise to the empty list and silently removed every installed augment.
test("real PostgreSQL: a list with an empty or non-string entry is refused instead of being read as remove-all", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const before = await snapshot(pool);
    for (const augments of [[null], [false], [""], [0], [AIR, null], [AIR, ""], [{}]]) {
      await assert.rejects(() => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments }), /augment/i, JSON.stringify(augments));
      await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments }), /augment/i, JSON.stringify(augments));
    }
    assert.deepEqual(await snapshot(pool), before, "nothing was removed");
    // An explicitly empty list still removes them all.
    const result = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [] });
    assert.deepEqual(result.augments, []);
  });
});

// Copilot review on the 1592 draft: the Blood and Ice check must run for every edit, including remove-all, and in the
// preflight, so an unsupported database is refused before the route takes a backup or stops a map.
test("real PostgreSQL: the update check also refuses a remove-all write and the preflight", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query("delete from dune.specialization_keystones_map");
    const before = await snapshot(pool);
    await assert.rejects(() => augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [] }), /Blood and Ice/);
    await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 200, moduleId: 1, augments: [AIR] }), /Blood and Ice/);
    await assert.rejects(() => inspectVehicleModuleAugment(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [] }), /Blood and Ice/);
    assert.deepEqual(await snapshot(pool), before);
  });
});

// Verification round 2 (f): a map that is connected when the write runs must stop the write, whatever the route saw
// earlier. The row is locked first, so nothing is changed and the whole transaction rolls back.
test("real PostgreSQL: a write while the vehicle's map server is connected is refused and changes nothing", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query(`
      create table dune.world_partition (partition_id bigint primary key, map text, dimension_index int, server_id text);
      insert into dune.world_partition values (1, 'Survival_1', 0, 'fixture-server');`);
    const before = await snapshot(pool);
    const client = await pool.connect();
    try {
      await client.query("set application_name = 'DuneSandbox - fixture-server'");
      await assert.rejects(() => apply(db, [AIR]), /still connected to the database, so the part was not changed/);
      assert.deepEqual(await snapshot(pool), before);
    } finally {
      client.release(true); // closes the connection, so its application_name does not stay in the pool
    }
    // The same write goes through once no server holds a connection for that map.
    const result = await apply(db, [AIR]);
    assert.equal(result.ok, true);
    assert.deepEqual((await stats(pool, 1)).FAugmentedItemStats[1].AppliedAugments, [{ Name: AIR }]);
  });
});

test("real PostgreSQL: a vehicle on no partition is written whatever map servers are connected", async (t) => {
  await withDatabase(t, async (db, pool) => {
    await pool.query(`
      create table dune.world_partition (partition_id bigint primary key, map text, dimension_index int, server_id text);
      insert into dune.world_partition values (1, 'Survival_1', 0, 'fixture-server');
      update dune.actors set partition_id = 0 where id = 200;`);
    const client = await pool.connect();
    try {
      await client.query("set application_name = 'DuneSandbox - fixture-server'");
      const result = await apply(db, [AIR]);
      assert.equal(result.ok, true);
    } finally {
      client.release(true); // closes the connection, so its application_name does not stay in the pool
    }
  });
});

// Verification round 2 (h): stored entries that the rewrite drops (a repeated name, or an entry with no name) are
// counted and reported instead of vanishing.
test("real PostgreSQL: duplicate and nameless stored augment entries are counted in the result when the edit rewrites the list", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const damaged = [[], {
      AppliedAugments: [{ Name: HEAT }, { Name: HEAT }, {}, "", { Name: ARMOR }],
      AppliedAugmentRollData: [{ StatRolls: [0.5], AppliedEffectIndices: [] }, { StatRolls: [0.5], AppliedEffectIndices: [] }, {}, {}, { StatRolls: [1], AppliedEffectIndices: [] }],
      AppliedAugmentQualities: [5, 5, 1, 1, 2]
    }];
    await pool.query("update dune.vehicle_modules set stats = jsonb_set(stats, '{FAugmentedItemStats}', $1::jsonb) where id = 3", [JSON.stringify(damaged)]);
    const result = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [HEAT, ARMOR], augmentQuality: 2 });
    assert.equal(result.droppedStoredEntries, 3);
    assert.deepEqual(result.droppedRepeatedAugments, [HEAT]);
    assert.equal(result.droppedUnnamedEntries, 2);
    const after = (await stats(pool, 3)).FAugmentedItemStats[1];
    assert.deepEqual(after.AppliedAugments, [{ Name: HEAT }, { Name: ARMOR }]);
  });
});

test("real PostgreSQL: a clean stored list reports no dropped entries", async (t) => {
  await withDatabase(t, async (db) => {
    const result = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [HEAT, ARMOR], augmentQuality: 2 });
    assert.equal(result.droppedStoredEntries, 0);
  });
});

// Round 3 (4): a repeat of an augment the edit itself removes is not an extra loss.
test("real PostgreSQL: a repeated stored augment that the edit removes is not counted as dropped by the rewrite", async (t) => {
  await withDatabase(t, async (db, pool) => {
    const repeated = [[], {
      AppliedAugments: [{ Name: HEAT }, { Name: HEAT }],
      AppliedAugmentRollData: [{ StatRolls: [0.5], AppliedEffectIndices: [] }, { StatRolls: [0.5], AppliedEffectIndices: [] }],
      AppliedAugmentQualities: [5, 5]
    }];
    await pool.query("update dune.vehicle_modules set stats = jsonb_set(stats, '{FAugmentedItemStats}', $1::jsonb) where id = 3", [JSON.stringify(repeated)]);
    const replaced = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [ARMOR], augmentQuality: 2 });
    assert.equal(replaced.droppedStoredEntries, 0);
    assert.deepEqual(replaced.droppedRepeatedAugments, []);
    await pool.query("update dune.vehicle_modules set stats = jsonb_set(stats, '{FAugmentedItemStats}', $1::jsonb) where id = 3", [JSON.stringify(repeated)]);
    const kept = await augmentVehicleModule(db, OWNER.pawn, { vehicleId: 201, moduleId: 3, augments: [HEAT], augmentQuality: 2 });
    assert.equal(kept.droppedStoredEntries, 1);
    assert.deepEqual(kept.droppedRepeatedAugments, [HEAT]);
  });
});
