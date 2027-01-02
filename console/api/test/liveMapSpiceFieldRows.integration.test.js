import test from "node:test";
import assert from "node:assert/strict";
import { addonOpsResourcesSummary, listSpicefieldTypes, liveMapSpiceFieldRows, liveMapFlourSandFieldRows } from "../src/duneDb.js";
import { liveMapSpice } from "../src/services/liveMapSpice.js";
import { playerPortalMapSnapshot } from "../src/services/publicDirectory.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// Real column types/constraints pulled from dune2's live schema -- notably
// resourcefield_state's actual primary key is (field_id, map,
// dimension_index), not field_id alone: the same field_id genuinely repeats
// across Deep Desert's two dimensions (confirmed live), so the query under
// test must be dimension-aware rather than treating field_id as unique.
// field_kind_id is gone from the live table entirely (dropped in the same
// game update that reshaped dune.markers) -- spice vs. flour sand is now
// told apart solely by flour sand's single fixed value_remaining tier
// (60,000), so this fixture omits the column too.
//
// resourcefield_state.map and world_partition.map are different namespaces
// (confirmed live) -- resourcefield_state uses the friendly game-map name
// ("DeepDesert"/"HaggaBasin"), world_partition uses the server's internal
// instance name ("DeepDesert_1"/"Survival_1" for Hagga Basin). Fixtures
// below use the real internal names for world_partition so this test
// actually exercises the join's name translation, not just its shape.
const SCHEMA = `
  create schema dune;
  create table dune.resourcefield_state (
    field_id bigint not null,
    map text not null,
    dimension_index integer not null,
    spawn_time double precision not null,
    value_remaining bigint not null,
    primary key (field_id, map, dimension_index)
  );
  create table dune.world_partition (
    partition_id bigint primary key,
    server_id text,
    map text not null,
    dimension_index integer not null,
    blocked boolean not null default false,
    label text
  );
`;

test("real PostgreSQL: liveMapSpiceFieldRows resolves partition_id per dimension via the map-name translation, covers all tiers, classifies size by threshold, and includes Hagga Basin", async (t) => {
  await withIsolatedDatabase(t, {
    namePrefix: "dune_spice_rows",
    unavailableLabel: "the live-spice-rows integration test",
    createFailLabel: "the live-spice-rows integration test"
  }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(`
      insert into dune.world_partition (partition_id, map, dimension_index, label) values
        (8, 'DeepDesert_1', 0, 'PvP'),
        (59, 'DeepDesert_1', 1, 'PvE'),
        (1, 'Survival_1', 0, 'Hagga Basin');

      -- The exact field_id collision confirmed live: same physical position,
      -- both dimensions, both currently Large.
      insert into dune.resourcefield_state (field_id, map, dimension_index, spawn_time, value_remaining) values
        (9205150785405452288, 'DeepDesert', 0, 0, 2500000),
        (9205150785405452288, 'DeepDesert', 1, 0, 2500000),
        -- Medium spice, exact tier value -- now included, since the Large-only threshold was widened.
        (1234567890123456, 'DeepDesert', 0, 0, 150000),
        -- Small spice, exact tier value.
        (1234567890123457, 'DeepDesert', 0, 0, 5000),
        -- Between the Small and Medium thresholds (not an exact tier value) -- classifies as
        -- Medium by the threshold rule. Also stands in for the known, accepted imprecision: a
        -- genuinely-Large field drained down into this same range would classify identically,
        -- and the query has no way to tell the two apart.
        (1234567890123458, 'DeepDesert', 0, 0, 75000),
        -- Flour sand at its one fixed tier -- must be excluded from spice results even though
        -- it lands inside the Small/Medium boundary range numerically.
        (2222222222222222, 'DeepDesert', 0, 0, 60000),
        -- Hagga Basin only ever has Small-tier spice (confirmed live) -- resolves against the
        -- Survival_1 partition, not filtered out (no map filter passed to this query).
        (3333333333333333, 'HaggaBasin', 0, 0, 5000);
    `);

    const db = pgTransactionalDb(pool);
    const result = await liveMapSpiceFieldRows(db, "");

    assert.equal(result.capabilities.spiceActive, true);
    assert.equal(result.rows.length, 6);
    const byFieldId = Object.fromEntries(result.rows.map((row) => [`${row.field_id}:${row.partition_id}`, row]));
    assert.equal(byFieldId["9205150785405452288:8"].size, "Large");
    assert.equal(byFieldId["9205150785405452288:59"].size, "Large");
    assert.equal(byFieldId["1234567890123456:8"].size, "Medium");
    assert.equal(byFieldId["1234567890123457:8"].size, "Small");
    assert.equal(byFieldId["1234567890123458:8"].size, "Medium");
    assert.equal(byFieldId["3333333333333333:1"].map, "HaggaBasin");
    assert.equal(byFieldId["3333333333333333:1"].size, "Small");
  });
});

test("real PostgreSQL: liveMapFlourSandFieldRows returns only the 60,000 tier, no value threshold, and resolves Hagga Basin's partition too", async (t) => {
  await withIsolatedDatabase(t, {
    namePrefix: "dune_flour_sand_rows",
    unavailableLabel: "the flour-sand-rows integration test",
    createFailLabel: "the flour-sand-rows integration test"
  }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(`
      insert into dune.world_partition (partition_id, map, dimension_index, label) values
        (8, 'DeepDesert_1', 0, 'PvP'),
        (1, 'Survival_1', 0, 'Hagga Basin');

      insert into dune.resourcefield_state (field_id, map, dimension_index, spawn_time, value_remaining) values
        (4444444444444444, 'DeepDesert', 0, 0, 60000),
        -- Large spice at the same map/dimension -- must be excluded (not the 60,000 tier).
        (5555555555555555, 'DeepDesert', 0, 0, 2500000),
        -- Flour sand on Hagga Basin (confirmed live) -- resolves against the Survival_1 partition.
        (6666666666666667, 'HaggaBasin', 0, 0, 60000);
    `);

    const db = pgTransactionalDb(pool);
    const result = await liveMapFlourSandFieldRows(db, "");

    assert.equal(result.capabilities.flourSand, true);
    assert.equal(result.rows.length, 2);
    const byFieldId = Object.fromEntries(result.rows.map((row) => [row.field_id, row]));
    assert.equal(byFieldId["4444444444444444"].partition_id, 8);
    assert.equal(byFieldId["4444444444444444"].value_remaining, 60000);
    assert.equal(byFieldId["6666666666666667"].map, "HaggaBasin");
    assert.equal(byFieldId["6666666666666667"].partition_id, 1);
  });
});

test("real PostgreSQL: rows survive when world_partition has no matching row (confirmed live: Deep Desert partitions can momentarily deregister)", async (t) => {
  await withIsolatedDatabase(t, {
    namePrefix: "dune_spice_rows_no_partition",
    unavailableLabel: "the no-partition-row integration test",
    createFailLabel: "the no-partition-row integration test"
  }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(`
      -- world_partition deliberately empty -- reproduces the live bug where
      -- Deep Desert's partition rows were briefly absent and an inner join
      -- silently dropped every real spice/flour-sand row.
      insert into dune.resourcefield_state (field_id, map, dimension_index, spawn_time, value_remaining) values
        (6666666666666666, 'DeepDesert', 0, 0, 2500000),
        (7777777777777777, 'DeepDesert', 0, 0, 60000);
    `);

    const db = pgTransactionalDb(pool);
    const spice = await liveMapSpiceFieldRows(db, "DeepDesert");
    const flourSand = await liveMapFlourSandFieldRows(db, "DeepDesert");

    assert.equal(spice.rows.length, 1);
    assert.equal(spice.rows[0].field_id, "6666666666666666");
    assert.equal(spice.rows[0].partition_id, null);
    assert.equal(flourSand.rows.length, 1);
    assert.equal(flourSand.rows[0].field_id, "7777777777777777");
    assert.equal(flourSand.rows[0].partition_id, null);
  });
});

// A copy of a map (a second Deep Desert, a sietch) that was deleted leaves its
// fields behind: nothing in world_partition has their dimension_index any more.
// The same field_id in two copies is on purpose, see the primary key above.
const COPIES_SCHEMA = `${SCHEMA}
  insert into dune.resourcefield_state (field_id, map, dimension_index, spawn_time, value_remaining) values
    (101, 'DeepDesert', 0, 0, 2500000), (102, 'DeepDesert', 0, 0, 60000),
    (101, 'DeepDesert', 1, 0, 2500000), (103, 'DeepDesert', 1, 0, 150000), (104, 'DeepDesert', 1, 0, 60000),
    (105, 'DeepDesert', 2, 0, 5000), (106, 'DeepDesert', 2, 0, 60000),
    (201, 'HaggaBasin', 0, 0, 5000), (202, 'HaggaBasin', 0, 0, 60000),
    (203, 'HaggaBasin', 3, 0, 5000), (204, 'HaggaBasin', 3, 0, 60000);
`;
const HAGGA_ONLY = "(1, 'server-a', 'Survival_1', 0, false)";
const ONE_DEEP_DESERT = `${HAGGA_ONLY}, (8, 'server-b', 'DeepDesert_1', 0, false)`;
const TWO_DEEP_DESERTS = `${ONE_DEEP_DESERT}, (40, 'server-c', 'DeepDesert_1', 1, false)`;

async function withCopies(t, name, partitions, run, change = "") {
  await withIsolatedDatabase(t, {
    namePrefix: `dune_copies_${name}`,
    unavailableLabel: "the deleted-map-copy integration test",
    createFailLabel: "the deleted-map-copy integration test"
  }, async (pool) => {
    await pool.query(COPIES_SCHEMA);
    if (partitions) await pool.query(`insert into dune.world_partition (partition_id, server_id, map, dimension_index, blocked) values ${partitions}`);
    if (change) await pool.query(change);
    await run(pgTransactionalDb(pool));
  });
}

const shown = (result) => result.rows.map((row) => `${row.map} ${row.field_id} ${row.partition_id}`).sort();
const spiceAndFlour = async (db, map = "") => [shown(await liveMapSpiceFieldRows(db, map)), shown(await liveMapFlourSandFieldRows(db, map))];

test("real PostgreSQL: fields of a deleted copy are left out when one copy is left", async (t) => {
  await withCopies(t, "one", ONE_DEEP_DESERT, async (db) => {
    assert.deepEqual(await spiceAndFlour(db, "DeepDesert"), [["DeepDesert 101 8"], ["DeepDesert 102 8"]]);
    assert.deepEqual(await spiceAndFlour(db), [
      ["DeepDesert 101 8", "HaggaBasin 201 1"],
      ["DeepDesert 102 8", "HaggaBasin 202 1"]
    ]);
  });
});

test("real PostgreSQL: fields of a deleted copy are left out when two copies are left", async (t) => {
  await withCopies(t, "two", TWO_DEEP_DESERTS, async (db) => {
    assert.deepEqual(await spiceAndFlour(db, "DeepDesert"), [
      ["DeepDesert 101 40", "DeepDesert 101 8", "DeepDesert 103 40"],
      ["DeepDesert 102 8", "DeepDesert 104 40"]
    ]);
  });
});

test("real PostgreSQL: fields of a deleted copy are left out on a server that still has field_kind_id", async (t) => {
  await withCopies(t, "kind", ONE_DEEP_DESERT, async (db) => {
    assert.deepEqual(await spiceAndFlour(db, "DeepDesert"), [["DeepDesert 101 8"], ["DeepDesert 102 8"]]);
    assert.deepEqual((await listSpicefieldTypes(db)).activeFields.map((row) => `${row.map_name} ${row.field_id} ${row.dimension_index}`), ["DeepDesert 101 0", "HaggaBasin 201 0"]);
  }, `alter table dune.resourcefield_state add column field_kind_id integer;
      update dune.resourcefield_state set field_kind_id = case when value_remaining = 60000 then 0 else 1 end;`);
});

test("real PostgreSQL: a copy that exists and is stopped keeps its fields", async (t) => {
  await withCopies(t, "stopped", `${ONE_DEEP_DESERT}, (40, null, 'DeepDesert_1', 1, true)`, async (db) => {
    assert.deepEqual(await spiceAndFlour(db, "DeepDesert"), [
      ["DeepDesert 101 40", "DeepDesert 101 8", "DeepDesert 103 40"],
      ["DeepDesert 102 8", "DeepDesert 104 40"]
    ]);
  });
});

test("real PostgreSQL: a map without any partition row keeps all its fields, and another map is not affected", async (t) => {
  await withCopies(t, "none", HAGGA_ONLY, async (db) => {
    assert.deepEqual(await spiceAndFlour(db), [
      ["DeepDesert 101 null", "DeepDesert 101 null", "DeepDesert 103 null", "DeepDesert 105 null", "HaggaBasin 201 1"],
      ["DeepDesert 102 null", "DeepDesert 104 null", "DeepDesert 106 null", "HaggaBasin 202 1"]
    ]);
    assert.deepEqual((await listSpicefieldTypes(db)).activeFields.map((row) => `${row.map_name} ${row.field_id} ${row.dimension_index}`), [
      "DeepDesert 101 0", "DeepDesert 101 1", "DeepDesert 103 1", "DeepDesert 105 2", "HaggaBasin 201 0"
    ]);
  });
});

test("real PostgreSQL: without a partition table the list of active fields is as before", async (t) => {
  await withCopies(t, "table", "", async (db) => {
    assert.equal((await listSpicefieldTypes(db)).activeFields.length, 6);
  }, "drop table dune.world_partition;");
});

test("real PostgreSQL: the map, the public map, the list of active fields and the resource summary agree after a copy was deleted", async (t) => {
  await withCopies(t, "agree", TWO_DEEP_DESERTS, async (db) => {
    const remembered = [];
    const readMap = (database, map) => liveMapSpice(database, {}, map, {
      resolveCycle: async () => ({ seed: "sample-seed", nextCycleAt: null }),
      decodePosition: () => ({ x: 1, y: 2 }),
      persistObservedFields: (file, seed, fields) => remembered.push(...fields.map((field) => field.field_id))
    });
    const byType = (rows, type) => rows.filter((row) => row.type === type).map((row) => `${row.map} ${row.id} ${row.partition_id ?? row.partitionId}`).sort();
    const spice = ["DeepDesert 101 40", "DeepDesert 101 8", "DeepDesert 103 40"];
    const flour = ["DeepDesert 102 8", "DeepDesert 104 40"];

    const map = await readMap(db, "DeepDesert");
    assert.deepEqual(byType(map.rows, "spice_active"), spice);
    assert.deepEqual(byType(map.rows, "flour_sand"), flour);
    // Seen fields are kept in a file for the week. One of a deleted copy can be
    // from an earlier week, and would be kept under the wrong one.
    assert.deepEqual(remembered.sort(), ["101", "101", "103"]);

    const publicMap = await playerPortalMapSnapshot({}, db, { fetchPoi: async () => ({ capabilities: {}, rows: [] }), fetchSpice: readMap });
    assert.deepEqual(byType(publicMap.rows, "spice_active"), [...spice, "HaggaBasin 201 1"]);
    assert.deepEqual(byType(publicMap.rows, "flour_sand"), [...flour, "HaggaBasin 202 1"]);

    const list = (await listSpicefieldTypes(db)).activeFields;
    assert.deepEqual(list.map((row) => `${row.map_name} ${row.field_id} ${row.dimension_index}`), ["DeepDesert 101 0", "DeepDesert 101 1", "DeepDesert 103 1", "HaggaBasin 201 0"]);

    const summary = await addonOpsResourcesSummary(db, {});
    assert.equal(summary.deepDesert.summary.totalActiveFields, spice.length);
    assert.equal(summary.haggaBasin.summary.totalActiveFields, 1);
  });
});
