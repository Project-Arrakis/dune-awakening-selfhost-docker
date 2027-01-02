import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as duneDb from "../src/duneDb.js";
import { ownedMapBody } from "../src/playerOwnedScope.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

// GET /api/map/owned?access=all against real rows (#1881): the bases ONE signed-in player owns,
// co-owns or has other access to. Everybody and everything here is invented.
const SCHEMA = `
  create schema dune;
  create type dune.vector3 as (x double precision, y double precision, z double precision);
  create type dune.transform as (location dune.vector3);
  create table dune.accounts (id bigint primary key, platform_name text, platform_id text);
  create table dune.actors (id bigint primary key, class text, map text, partition_id bigint, owner_account_id bigint, state text not null default 'Default', transform dune.transform);
  create table dune.buildings (id bigint primary key, owner_id bigint);
  create table dune.building_instances (building_id bigint not null, instance_id integer not null, building_type text, owner_entity_id bigint, health real, primary key (building_id, instance_id));
  create index building_instances_owner_entity_id_idx on dune.building_instances (owner_entity_id);
  create table dune.fgl_entities (entity_id bigint primary key, components jsonb);
  create table dune.actor_fgl_entities (actor_id bigint not null, entity_id bigint not null unique, primary key (actor_id, entity_id));
  create table dune.permission_actor (actor_id bigint primary key, actor_name text, actor_type smallint, access_level smallint, is_child boolean default false);
  create table dune.permission_actor_rank (
    permission_actor_id bigint not null references dune.permission_actor(actor_id) on delete cascade,
    player_id bigint not null,
    rank smallint not null,
    primary key (permission_actor_id, player_id)
  );
  create index permission_actor_rank_player_id_fk_idx on dune.permission_actor_rank (player_id);
  create table dune.player_state (id bigint, account_id bigint, player_controller_id bigint, player_pawn_id bigint, character_name text, online_status text default 'Offline');
  create table dune.placeables (id bigint primary key, owner_entity_id bigint, health real, building_type text, is_hologram boolean not null default false);
  create table dune.vehicles (id bigint primary key);
  create table dune.vehicle_modules (id bigint primary key, vehicle_id bigint not null, template_id text not null, stats jsonb);
  create table dune.guilds (guild_id bigint primary key, guild_name text);
  create table dune.guild_members (player_id bigint not null, guild_id bigint, role_id smallint);
`;

const person = (n, name) => ({ name, steam: `7656119800000000${n}`, account: 810000 + n, controller: 820000 + n, pawn: 830000 + n });
const DUNCAN = person(1, "Duncan");
const GURNEY = person(2, "Gurney"); // in Duncan's guild
const HAWAT = person(3, "Hawat"); // in no guild
const RABBAN = person(4, "Rabban"); // in another guild
const PEOPLE = [DUNCAN, GURNEY, HAWAT, RABBAN];
const GUILD = 840001;
const OTHER_GUILD = 840002;

const addPerson = (p) => `
  insert into dune.accounts (id, platform_name, platform_id) values (${p.account}, 'steam', '${p.steam}');
  insert into dune.actors (id, class, owner_account_id) values (${p.pawn}, '/Game/BP_PlayerCharacter.BP_PlayerCharacter_C', ${p.account}), (${p.controller}, null, ${p.account});
  insert into dune.player_state (id, account_id, player_controller_id, player_pawn_id, character_name) values (${p.account}, ${p.account}, ${p.controller}, ${p.pawn}, '${p.name}');`;

const sqlValue = (v) => (v === null ? "null" : v);
// ranks: [[player id, rank], ...]. level: permission_actor.access_level of the base itself.
function base(id, { ranks = [], level = 3, child = false, partition = 1, map = "HaggaBasin" } = {}) {
  return `
    insert into dune.actors (id, class, map, partition_id, transform) values (${id}, '/Game/Totem.Totem_C', '${map}', ${sqlValue(partition)}, row(row(${id},2,3)::dune.vector3)::dune.transform);
    insert into dune.buildings (id) values (${id});
    insert into dune.actor_fgl_entities (actor_id, entity_id) values (${id}, ${id + 50000});
    insert into dune.building_instances (building_id, instance_id, building_type, owner_entity_id, health) values (${id}, 1, 'Foundation', ${id + 50000}, 100), (${id}, 2, 'Wall', ${id + 50000}, 100);
    insert into dune.permission_actor (actor_id, actor_name, actor_type, access_level, is_child) values (${id}, 'Base ${id}', 1, ${sqlValue(level)}, ${child});
    ${ranks.map(([player, rank]) => `insert into dune.permission_actor_rank (permission_actor_id, player_id, rank) values (${id}, ${player}, ${rank});`).join("\n")}`;
}

function vehicle(id, { ranks, partition = 1 }) {
  return `
    insert into dune.actors (id, class, map, partition_id, transform) values (${id}, '/Game/Vehicles/BP_Sandbike.BP_Sandbike_C', 'HaggaBasin', ${sqlValue(partition)}, row(row(${id},2,3)::dune.vector3)::dune.transform);
    insert into dune.vehicles (id) values (${id});
    insert into dune.permission_actor (actor_id, actor_name, actor_type, access_level) values (${id}, 'Bike ${id}', 2, 3);
    ${ranks.map(([player, rank]) => `insert into dune.permission_actor_rank (permission_actor_id, player_id, rank) values (${id}, ${player}, ${rank});`).join("\n")}`;
}

const D = DUNCAN.controller;
const G = GURNEY.controller;
const H = HAWAT.controller;
const R = RABBAN.controller;

const SEED = `
  ${PEOPLE.map(addPerson).join("\n")}
  insert into dune.guilds (guild_id, guild_name) values (${GUILD}, 'Atreides Guard'), (${OTHER_GUILD}, 'Harkonnen Guard');
  insert into dune.guild_members (player_id, guild_id, role_id) values (${D}, ${GUILD}, 1), (${G}, ${GUILD}, 100), (${R}, ${OTHER_GUILD}, 100);
`;

async function withDatabase(t, sql, run) {
  return withIsolatedDatabase(t, { namePrefix: "dune_owned_map_access", unavailableLabel: "the owned map access integration test" }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(SEED);
    if (sql) await pool.query(sql);
    return run(pgTransactionalDb(pool), pool);
  });
}

const sha = (text) => createHash("sha256").update(text).digest("hex");
const ask = (db, who, access) => ownedMapBody({ duneDb, db, accountHash: sha(who.steam), ...(access ? { access } : {}) });
const bases = (body) => Object.fromEntries(body.points.filter((p) => p.kind === "base").map((p) => [p.id, p.access]));

test("real PostgreSQL: each roster rank gives its own access, and an unknown rank gives none", async (t) => {
  const sql = [
    base(1001, { ranks: [[D, 1], [G, 3]] }),
    base(1002, { ranks: [[G, 1], [D, 2]] }),
    base(1003, { ranks: [[H, 1], [D, 3]] }),
    base(1004, { ranks: [[G, 1]] }), // no access
    base(1005, { ranks: [[G, 1], [D, 4]] }), // ranks the game does not have
    base(1006, { ranks: [[G, 1], [D, 0]] }),
    base(1007, { ranks: [[G, 1], [DUNCAN.pawn, 2]] }), // not the controller id: the game ignores such a row
  ].join("\n");
  await withDatabase(t, sql, async (db) => {
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1001: "owner", 1002: "co-owner", 1003: "shared" });
    assert.deepEqual(bases(await ask(db, GURNEY, "all")), { 1001: "shared", 1002: "owner", 1004: "owner", 1005: "owner", 1006: "owner", 1007: "owner" });
  });
});

test("real PostgreSQL: each access level, for a guild member, a player of another guild and one without a guild", async (t) => {
  // Every base is Gurney's; nobody else is on a roster.
  const sql = [1, 2, 3, 4, 5, 6, 0, null].map((level, i) => base(1101 + i, { level, ranks: [[G, 1]] })).join("\n");
  await withDatabase(t, sql, async (db) => {
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1104: "shared" }, "guild level only; public and unknown levels are left out");
    assert.deepEqual(bases(await ask(db, RABBAN, "all")), {}, "another guild");
    assert.deepEqual(bases(await ask(db, HAWAT, "all")), {}, "no guild");
    assert.equal(Object.keys(bases(await ask(db, GURNEY, "all"))).length, 8, "the owner keeps every base, whatever its level");
  });
});

test("real PostgreSQL: a guild base is listed only for the guild of its one owner", async (t) => {
  const sql = [
    base(1201, { level: 4, ranks: [[R, 1], [G, 2]] }), // a guild mate only co-owns it: it is open to Rabban's guild, not Duncan's
    base(1202, { level: 4, ranks: [[G, 1], [R, 1]] }), // two owners: whose guild is not known
    base(1203, { level: 4, ranks: [[G, 1], [D, 7]] }), // an unknown rank of the caller is not read as guild access
    base(1204, { level: 4, ranks: [[G, 1], [D, 2]] }), // the roster rank wins, and the base comes once
    base(1205, { level: 4, ranks: [] }), // no owner
    base(1206, { level: 4, child: true, ranks: [[G, 1]] }), // a piece of a base, not a base
    base(1207, { level: 5, ranks: [[R, 1], [D, 3]] }), // public, and the caller is on the roster
  ].join("\n");
  await withDatabase(t, sql, async (db) => {
    const body = await ask(db, DUNCAN, "all");
    assert.deepEqual(bases(body), { 1204: "co-owner", 1207: "shared" });
    assert.equal(body.points.length, 2, "no base twice");
  });
});

test("real PostgreSQL: two players without a guild row value are not one guild, and leaving the guild ends the access", async (t) => {
  await withDatabase(t, base(1301, { level: 4, ranks: [[G, 1]] }), async (db, pool) => {
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1301: "shared" });
    await pool.query(`update dune.guild_members set guild_id = null where player_id in (${D}, ${G})`);
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), {});
    await pool.query(`update dune.guild_members set guild_id = ${GUILD} where player_id in (${D}, ${G})`);
    await pool.query(`delete from dune.guild_members where player_id = ${D}`);
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), {});
  });
});

test("real PostgreSQL: an id of another id space in guild_members gives nobody access", async (t) => {
  // Actor and account ids are counted apart, so the same number can mean two people.
  const sql = base(1351, { level: 4, ranks: [[G, 1]] });
  await withDatabase(t, sql, async (db, pool) => {
    await pool.query(`insert into dune.guild_members (player_id, guild_id) values (${HAWAT.account}, ${GUILD}), (${HAWAT.pawn}, ${GUILD})`);
    assert.deepEqual(bases(await ask(db, HAWAT, "all")), {});
  });
});

test("real PostgreSQL: without access=all the answer holds owned bases only, so an older map draws no other base as owned", async (t) => {
  const sql = [
    base(1401, { ranks: [[D, 1]] }), base(1402, { ranks: [[G, 1], [D, 2]] }), base(1403, { ranks: [[G, 1], [D, 3]] }), base(1404, { level: 4, ranks: [[G, 1]] }),
    vehicle(1451, { ranks: [[D, 1]] }), vehicle(1452, { ranks: [[G, 1], [D, 2]] }),
  ].join("\n");
  await withDatabase(t, sql, async (db) => {
    const before = await ask(db, DUNCAN);
    assert.deepEqual(before, { found: true, points: [
      { kind: "base", id: "1401", name: "Base 1401", map: "HaggaBasin", x: 1401, y: 2, z: 3, access: "owner", partition_id: 1 },
      { kind: "vehicle", id: "1451", name: "Bike 1451", map: "HaggaBasin", x: 1451, y: 2, z: 3, access: "owner", partition_id: 1 },
    ] });
    assert.deepEqual(await ask(db, DUNCAN, "owner"), before);
    const all = await ask(db, DUNCAN, "all");
    for (const point of before.points) assert.deepEqual(all.points.find((p) => p.id === point.id), point, "an owned row reads the same both ways");
    assert.deepEqual(all.points.filter((p) => p.kind === "vehicle").map((p) => p.id), ["1451"], "vehicles stay owned only");
  });
});

test("real PostgreSQL: with two copies of a map each base and vehicle names its own copy", async (t) => {
  const sql = [
    base(1501, { ranks: [[D, 1]], partition: 7 }), base(1502, { ranks: [[D, 1]], partition: 8 }), base(1503, { ranks: [[G, 1], [D, 3]], partition: 8 }),
    base(1504, { ranks: [[D, 1]], partition: null }), base(1505, { ranks: [[D, 1]], partition: 0 }),
    vehicle(1551, { ranks: [[D, 1]], partition: 8 }), vehicle(1552, { ranks: [[D, 1]], partition: null }),
  ].join("\n");
  await withDatabase(t, sql, async (db) => {
    const copies = (body) => Object.fromEntries(body.points.map((p) => [p.id, p.partition_id]));
    assert.deepEqual(copies(await ask(db, DUNCAN, "all")), { 1501: 7, 1502: 8, 1503: 8, 1504: null, 1505: null, 1551: 8, 1552: null });
    assert.deepEqual(copies(await ask(db, DUNCAN)), { 1501: 7, 1502: 8, 1504: null, 1505: null, 1551: 8, 1552: null });
  });
});

test("real PostgreSQL: no id or name of another player or a guild is in the answer", async (t) => {
  const sql = [
    base(1601, { ranks: [[D, 1], [G, 2], [H, 3]] }), base(1602, { ranks: [[G, 1], [D, 2], [R, 3]] }), base(1603, { ranks: [[H, 1], [D, 3]] }), base(1604, { level: 4, ranks: [[G, 1], [R, 2]] }),
    vehicle(1651, { ranks: [[D, 1], [G, 2]] }),
  ].join("\n");
  await withDatabase(t, sql, async (db) => {
    const body = await ask(db, DUNCAN, "all");
    assert.equal(body.points.length, 5);
    for (const point of body.points) assert.deepEqual(Object.keys(point).sort(), ["access", "id", "kind", "map", "name", "partition_id", "x", "y", "z"]);
    const text = JSON.stringify(body);
    for (const p of PEOPLE) for (const secret of [p.name, p.steam, p.account, p.controller, p.pawn]) assert.ok(!text.includes(String(secret)), `${p.name}: ${secret}`);
    for (const secret of [GUILD, OTHER_GUILD, "Guard", "guild", "rank"]) assert.ok(!text.includes(String(secret)), String(secret));
  });
});

test("real PostgreSQL: an unknown account and a character that has not entered the world answer the same", async (t) => {
  await withDatabase(t, base(1701, { ranks: [[D, 1]] }), async (db, pool) => {
    const unknown = await ownedMapBody({ duneDb, db, accountHash: sha("nobody"), access: "all" });
    assert.deepEqual(unknown, { found: false, points: [] });
    await pool.query(`update dune.player_state set player_pawn_id = 0 where player_controller_id = ${D}`);
    assert.deepEqual(await ask(db, DUNCAN, "all"), unknown);
  });
});

test("real PostgreSQL: a picked-up base and one without a place are not listed", async (t) => {
  const sql = [base(1801, { ranks: [[D, 2], [G, 1]] }), base(1802, { ranks: [[D, 2], [G, 1]] }), base(1803, { ranks: [[D, 2], [G, 1]] })].join("\n");
  await withDatabase(t, sql, async (db, pool) => {
    await pool.query("delete from dune.permission_actor where actor_id = 1801"); // the game's pick-up removes the permission rows
    await pool.query("update dune.actors set transform = null where id = 1802");
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1803: "co-owner" });
  });
});

for (const [what, change] of [
  ["guild_members is missing", "drop table dune.guild_members"],
  ["guild_members.guild_id is missing", "alter table dune.guild_members rename column guild_id to clan"],
  ["guild_members.player_id is missing", "alter table dune.guild_members rename column player_id to member"],
  ["permission_actor.access_level is missing", "alter table dune.permission_actor rename column access_level to lvl"],
  ["permission_actor.is_child is missing", "alter table dune.permission_actor rename column is_child to part"],
]) {
  test(`real PostgreSQL: when ${what}, guild bases are left out and the roster still works`, async (t) => {
    const sql = [base(1901, { ranks: [[G, 1], [D, 3]] }), base(1902, { level: 4, ranks: [[G, 1]] })].join("\n");
    await withDatabase(t, sql, async (db, pool) => {
      assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1901: "shared", 1902: "shared" });
      await pool.query(change);
      assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1901: "shared" });
    });
  });
}

test("real PostgreSQL: without the roster no base is listed, and with an unknown roster column the request fails", async (t) => {
  await withDatabase(t, base(1951, { level: 4, ranks: [[G, 1], [D, 2]] }), async (db, pool) => {
    await pool.query("alter table dune.permission_actor_rank rename column rank to standing");
    await assert.rejects(duneDb.listMapBases(db, DUNCAN.pawn));
    await pool.query("drop table dune.permission_actor_rank");
    assert.deepEqual(await duneDb.listMapBases(db, DUNCAN.pawn), { rows: [] });
  });
});

test("real PostgreSQL: with many bases the answer is capped, keeps the player's own first, and reads only their bases", async (t) => {
  const own = [1, 2, 3].map((n) => base(1000 + n, { ranks: [[D, 1]] })).join("\n");
  // 5000 bases of 30 pieces: 300 of a guild mate at guild level, the rest of strangers at every level.
  const many = `
    insert into dune.actors (id, class, map, partition_id, transform) select 100000 + n, '/Game/Totem.Totem_C', 'HaggaBasin', 1, row(row(n,2,3)::dune.vector3)::dune.transform from generate_series(1, 5000) n;
    insert into dune.buildings (id) select 100000 + n from generate_series(1, 5000) n;
    insert into dune.actor_fgl_entities (actor_id, entity_id) select 100000 + n, 200000 + n from generate_series(1, 5000) n;
    insert into dune.building_instances (building_id, instance_id, building_type, owner_entity_id, health) select 100000 + n, i, 'Wall', 200000 + n, 100 from generate_series(1, 5000) n, generate_series(1, 30) i;
    insert into dune.permission_actor (actor_id, actor_name, actor_type, access_level) select 100000 + n, 'Many ' || n, 1, case when n <= 300 then 4 else 1 + n % 5 end from generate_series(1, 5000) n;
    insert into dune.permission_actor_rank (permission_actor_id, player_id, rank) select 100000 + n, case when n <= 300 then ${G} else 900000 + n % 400 end, 1 from generate_series(1, 5000) n;
    insert into dune.guild_members (player_id, guild_id) select 900000 + n, 850000 + n / 20 from generate_series(0, 399) n;
    analyze;`;
  await withDatabase(t, own + many, async (db, pool) => {
    const body = await ask(db, DUNCAN, "all");
    const points = body.points.filter((p) => p.kind === "base");
    assert.equal(points.length, 200);
    assert.deepEqual(points.slice(0, 4).map((p) => p.access), ["owner", "owner", "owner", "shared"]);

    let main = null;
    const recording = { query: (text, values) => { if (/building_instances/.test(text)) main = { text, values }; return pool.query(text, values); } };
    await duneDb.listMapBases(recording, DUNCAN.pawn);
    const plan = (await pool.query(`explain (analyze, buffers) ${main.text}`, main.values)).rows.map((r) => r["QUERY PLAN"]);
    t.diagnostic(`5003 bases, 150006 pieces, guild member with 303 bases:\n${plan.join("\n")}`);
    assert.ok(!plan.some((line) => /Seq Scan on (building_instances|permission_actor_rank)/.test(line)), "the big tables are read by index");

    const time = async (fn) => {
      const ms = [];
      for (let i = 0; i < 21; i += 1) { const from = performance.now(); await fn(); ms.push(performance.now() - from); }
      return ms.sort((a, b) => a - b)[10].toFixed(1);
    };
    for (const [label, who] of [["guild member, 303 bases", DUNCAN], ["no guild, no base", HAWAT]]) {
      t.diagnostic(`median of 21, ${label}: access=owner ${await time(() => ask(db, who))} ms, access=all ${await time(() => ask(db, who, "all"))} ms`);
    }
  });
});
