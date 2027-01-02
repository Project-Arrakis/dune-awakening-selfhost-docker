import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApiKeyStore } from "../src/apiKeys.js";
import * as duneDb from "../src/duneDb.js";
import { ownedMapBody } from "../src/playerOwnedScope.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { withConsole } from "../test-support/refiningConsole.js";

// GET /api/map/owned?access=all against real rows (#1881): the bases ONE signed-in player owns,
// co-owns or is an associate of. Everybody and everything here is invented.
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
function base(id, { ranks = [], level = 3, partition = 1, map = "HaggaBasin" } = {}) {
  return `
    insert into dune.actors (id, class, map, partition_id, transform) values (${id}, '/Game/Totem.Totem_C', '${map}', ${sqlValue(partition)}, row(row(${id},2,3)::dune.vector3)::dune.transform);
    insert into dune.buildings (id) values (${id});
    insert into dune.actor_fgl_entities (actor_id, entity_id) values (${id}, ${id + 50000});
    insert into dune.building_instances (building_id, instance_id, building_type, owner_entity_id, health) values (${id}, 1, 'Foundation', ${id + 50000}, 100), (${id}, 2, 'Wall', ${id + 50000}, 100);
    insert into dune.permission_actor (actor_id, actor_name, actor_type, access_level) values (${id}, 'Base ${id}', 1, ${sqlValue(level)});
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

const LEVELS = [1, 2, 3, 4, 5, 6, 0, null];

test("real PostgreSQL: each level of the base itself, for the owner, a co-owner, an associate and a guild mate without a rank", async (t) => {
  // Gurney owns them all, Hawat co-owns them, Rabban is an associate. Duncan is only in Gurney's guild.
  const sql = LEVELS.map((level, i) => base(1101 + i, { level, ranks: [[G, 1], [H, 2], [R, 3]] })).join("\n");
  await withDatabase(t, sql, async (db) => {
    const ids = async (who) => Object.keys(bases(await ask(db, who, "all")));
    assert.deepEqual(await ids(GURNEY), ["1101", "1102", "1103", "1104", "1105", "1106", "1107", "1108"], "the owner keeps every base, whatever its level");
    assert.deepEqual(await ids(HAWAT), ["1102", "1103", "1104", "1105"], "not when narrowed to the owner (1), nor at a level that is not known");
    assert.deepEqual(await ids(RABBAN), ["1103", "1104", "1105"], "not when narrowed to co-owners (2) or the owner (1), nor at a level that is not known");
    assert.deepEqual(await ids(DUNCAN), [], "a base open to the guild (4) or to everybody (5) is not listed for somebody without a rank");
  });
});

test("real PostgreSQL: without access=all the answer holds owned bases only, so an older map draws no other base as owned", async (t) => {
  const sql = [
    base(1401, { ranks: [[D, 1]] }), base(1402, { ranks: [[G, 1], [D, 2]] }), base(1403, { ranks: [[G, 1], [D, 3]] }), vehicle(1451, { ranks: [[D, 1]] }), vehicle(1452, { ranks: [[G, 1], [D, 2]] }),
  ].join("\n");
  await withDatabase(t, sql, async (db) => {
    const before = await ask(db, DUNCAN);
    assert.deepEqual(before, { found: true, points: [
      { kind: "base", id: "1401", name: "Base 1401", map: "HaggaBasin", x: 1401, y: 2, z: 3 },
      { kind: "vehicle", id: "1451", name: "Bike 1451", map: "HaggaBasin", x: 1451, y: 2, z: 3 },
    ] });
    assert.equal(JSON.stringify(before), '{"found":true,"points":[{"kind":"base","id":"1401","name":"Base 1401","map":"HaggaBasin","x":1401,"y":2,"z":3},{"kind":"vehicle","id":"1451","name":"Bike 1451","map":"HaggaBasin","x":1451,"y":2,"z":3}]}', "byte for byte what it was before access was added");
    assert.deepEqual(await ask(db, DUNCAN, "owner"), before);
    const all = await ask(db, DUNCAN, "all");
    for (const point of before.points) assert.deepEqual(all.points.find((p) => p.id === point.id), { ...point, access: "owner", partition_id: 1 }, "an owned row is the same one, with two more fields");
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
  });
});

test("real PostgreSQL: no id or name of another player or a guild is in the answer", async (t) => {
  const sql = [
    base(1601, { ranks: [[D, 1], [G, 2], [H, 3]] }), base(1602, { ranks: [[G, 1], [D, 2], [R, 3]] }), base(1603, { ranks: [[H, 1], [D, 3]] }), base(1604, { level: 4, ranks: [[G, 1], [D, 3], [R, 2]] }),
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

test("real PostgreSQL: when the level column is missing only owned bases are listed", async (t) => {
  const sql = [base(1901, { ranks: [[G, 1], [D, 3]] }), base(1902, { ranks: [[G, 1], [D, 2]] }), base(1903, { ranks: [[D, 1]] })].join("\n");
  await withDatabase(t, sql, async (db, pool) => {
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1901: "shared", 1902: "co-owner", 1903: "owner" });
    await pool.query("alter table dune.permission_actor rename column access_level to lvl");
    assert.deepEqual(bases(await ask(db, DUNCAN, "all")), { 1903: "owner" });
  });
});

test("real PostgreSQL: without the roster no base is listed, and with an unknown roster column the request fails", async (t) => {
  await withDatabase(t, base(1951, { ranks: [[G, 1], [D, 2]] }), async (db, pool) => {
    await pool.query("alter table dune.permission_actor_rank rename column rank to standing");
    await assert.rejects(duneDb.listMapBases(db, DUNCAN.pawn));
    await pool.query("drop table dune.permission_actor_rank");
    assert.deepEqual(await duneDb.listMapBases(db, DUNCAN.pawn), { rows: [], truncated: false });
  });
});

test("real PostgreSQL: a list that was cut says so, and keeps the player's own bases", async (t) => {
  const own = base(1001, { ranks: [[D, 1]] });
  // Ids below the own base's, so only the order by access can keep it.
  const shared = (n) => Array.from({ length: n }, (_, i) => base(100 + i, { ranks: [[G, 1], [D, 3]] })).join("\n");
  await withDatabase(t, own + shared(199), async (db, pool) => {
    const full = await ask(db, DUNCAN, "all");
    assert.equal(full.points.length, 200);
    assert.equal(full.truncated, false, "exactly 200 is everything");
    await pool.query(base(999, { ranks: [[G, 1], [D, 3]] }));
    const cut = await ask(db, DUNCAN, "all");
    assert.equal(cut.points.length, 200);
    assert.equal(cut.truncated, true);
    assert.deepEqual([cut.points[0].id, cut.points[0].access], ["1001", "owner"]);
    assert.equal("truncated" in await ask(db, DUNCAN), false, "the default answer has no new field");
  });
});

test("real PostgreSQL: with many bases only the player's own are read", async (t) => {
  // 5000 bases of 30 pieces. The player owns 3, is an associate of 300, and has no rank on the rest.
  const many = `
    insert into dune.actors (id, class, map, partition_id, transform) select 100000 + n, '/Game/Totem.Totem_C', 'HaggaBasin', 1, row(row(n,2,3)::dune.vector3)::dune.transform from generate_series(1, 5000) n;
    insert into dune.buildings (id) select 100000 + n from generate_series(1, 5000) n;
    insert into dune.actor_fgl_entities (actor_id, entity_id) select 100000 + n, 200000 + n from generate_series(1, 5000) n;
    insert into dune.building_instances (building_id, instance_id, building_type, owner_entity_id, health) select 100000 + n, i, 'Wall', 200000 + n, 100 from generate_series(1, 5000) n, generate_series(1, 30) i;
    insert into dune.permission_actor (actor_id, actor_name, actor_type, access_level) select 100000 + n, 'Many ' || n, 1, 3 from generate_series(1, 5000) n;
    insert into dune.permission_actor_rank (permission_actor_id, player_id, rank) select 100000 + n, case when n <= 3 then ${D} else 900000 + n % 400 end, 1 from generate_series(1, 5000) n;
    insert into dune.permission_actor_rank (permission_actor_id, player_id, rank) select 100000 + n, ${D}, 3 from generate_series(4, 303) n;
    analyze;`;
  await withDatabase(t, many, async (db, pool) => {
    let main = null;
    const recording = { query: (text, values) => { if (/building_instances/.test(text)) main = { text, values }; return pool.query(text, values); } };
    assert.equal((await duneDb.listMapBases(recording, DUNCAN.pawn)).rows.length, 200);
    const plan = (await pool.query(`explain (analyze, buffers) ${main.text}`, main.values)).rows.map((r) => r["QUERY PLAN"]);
    t.diagnostic(`5000 bases, 150000 pieces, a player with 303 bases:\n${plan.join("\n")}`);
    // Not the roster: this player's 303 of its 5300 rows are quicker to find by reading it once.
    assert.deepEqual(plan.filter((line) => /Seq Scan on building_instances/.test(line)), [], "the pieces are read by index");

    const time = async (fn) => {
      const ms = [];
      for (let i = 0; i < 21; i += 1) { const from = performance.now(); await fn(); ms.push(performance.now() - from); }
      return ms.sort((a, b) => a - b)[10].toFixed(1);
    };
    for (const [label, who] of [["303 bases", DUNCAN], ["no base", HAWAT]]) {
      t.diagnostic(`median of 21, ${label}: default ${await time(() => ask(db, who))} ms, access=all ${await time(() => ask(db, who, "all"))} ms`);
    }
  });
});

// The real server over real HTTP, with real keys.
test("real HTTP: who may ask, what access does, and that only the account hash says for whom", { timeout: 120000 }, async (t) => {
  const keys = {};
  await withConsole(t, {
    env: { ADMIN_AUTH_DISABLED: "0", ADMIN_PASSWORD: "Fixture-Owned-Map-Password-123", ADMIN_ALLOWED_IPS: "", DUNE_CONFIGURED_ADMIN_ALLOWED_IPS: "", ADMIN_SECURE_COOKIES: "0" },
    prepare: async (pool) => {
      await pool.query(SCHEMA);
      await pool.query(SEED);
      await pool.query([base(2001, { ranks: [[D, 1]] }), base(2002, { ranks: [[G, 1], [D, 2]] }), base(2003, { ranks: [[G, 1], [D, 3]] }), base(2004, { ranks: [[G, 1]] })].join("\n"));
    },
    beforeStart: async ({ root }) => {
      mkdirSync(join(root, "runtime/secrets"), { recursive: true });
      const store = createApiKeyStore({ file: join(root, "runtime/secrets/api-keys.json") });
      keys.owned = (await store.create({ name: "owned map", scopes: { ownedmap: "read" } })).secret;
      keys.maps = (await store.create({ name: "maps only", scopes: { maps: "read" } })).secret;
    }
  }, async ({ call, logs }) => {
    const get = (query, { key = keys.owned, hash = sha(DUNCAN.steam), headers = {} } = {}) => call("GET", `/api/map/owned${query}`, {
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(hash ? { "x-account-hash": hash } : {}), ...headers }
    });
    const seen = (response) => { assert.equal(response.status, 200, `${response.text}\n${logs()}`); return bases(response.body); };

    assert.equal((await get("?access=all", { key: null })).status, 401, "no session and no key");
    assert.equal((await get("?access=all", { key: keys.maps })).status, 403, "a maps key");

    const all = await get("?access=all");
    assert.deepEqual(seen(all), { 2001: "owner", 2002: "co-owner", 2003: "shared" }, "access reaches the list");
    assert.equal(all.headers.get("cache-control"), "private, no-store");
    const before = await get("");
    assert.deepEqual(seen(before), { 2001: undefined }, "owned only, without the new fields");
    assert.equal((await get("?access=owner")).text, before.text);

    for (const bad of ["?access=", "?access=ALL", "?access=public", "?access=shared", "?access=all&access=all", "?access=all&access=owner"]) {
      const refused = await get(bad);
      assert.equal(refused.status, 400, `${bad}: ${refused.text}`);
      assert.deepEqual(refused.body, { error: "access must be owner or all." }, bad);
    }

    // Another player's ids, beside the caller's own hash or in place of it, in the query or in a header.
    const wanted = { playerId: GURNEY.pawn, player_controller_id: GURNEY.controller, accountId: GURNEY.account, steamId: GURNEY.steam, "x-account-hash": sha(GURNEY.steam) };
    for (const [name, value] of Object.entries(wanted)) {
      assert.equal((await get(`?access=all&${name}=${value}`)).text, all.text, `${name} beside the hash changes nothing`);
      assert.equal((await get(`?access=all&${name}=${value}`, { hash: null })).status, 400, `${name} is no replacement for the hash`);
    }
    assert.equal((await get("?access=all", { headers: { "x-player-id": String(GURNEY.pawn) } })).text, all.text);
    for (const hash of [String(GURNEY.pawn), GURNEY.steam, `${sha(DUNCAN.steam)}, ${sha(GURNEY.steam)}`]) assert.equal((await get("?access=all", { hash })).status, 400, hash);
    assert.equal((await get(`?access=all&accountHash=${sha(GURNEY.steam)}`)).status, 400, "a hash in the URL");
  });
});
