// POST /api/give with mode "delete" against a real server and real PostgreSQL (fork issue #1740).
//
// The unified route reads the mode, target and selection, then runs the matching old route's handler, so what is proven here is
// the wiring and the two behaviour changes of this issue: each of the eight old delete routes (D1 to D8) reached through the new
// route deletes the same rows with the same answer shape and the same audit entry; the phrase, the pending-delete check and the
// one-transaction rule still hold; the inventory pick of POST /api/storage/{id}/remove-items is fixed (a vehicle's cargo hold
// only, a Storage-tab chest only, nothing else); the authorization narrows and never widens; and every old route carries the
// notice, the note in its answer, a counter and one log line.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createApiKeyStore } from "../src/apiKeys.js";
import { startTestConsole } from "../test-support/consoleHttp.js";
import { pgConnectionConfig, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { SCHEMA, SEED, CHEST, GENERATOR, REFINERY, BUILDING_ACTOR, ENTITY_ID, CLAIM_ACTOR, OTHER_CHEST } from "../test-support/baseContainerFixture.js";
import { OLD_GIVE_ROUTES } from "../src/giveRouteCalls.js";
import { DEFAULT_POLICIES } from "../src/policy.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const PLAYER = "71001"; // backpack 9001, offline
const PLAYER_BACKPACK = 9001;
const VEHICLE = 9500;
const COMPONENT_HOLD = 95001; // the lowest inventory id of the vehicle: the one the old remove-items picked
const COMPONENT_HOLD_2 = 95002;
const CARGO_HOLD = 95009;
const TWO_HOLD_CHEST = 9600;
const CHEST_INV = CHEST * 10;

const EXTRA_SCHEMA = `
  alter table dune.actors add column class text;
  alter table dune.inventories add column inventory_type integer;
  alter table dune.inventories add column max_item_volume real;
  alter table dune.items add column volume_override real;
  create table dune.accounts(id bigint primary key, "user" text, funcom_id text);
  create table dune.player_state(id bigint, player_pawn_id bigint, account_id bigint, player_controller_id bigint,
    online_status text, character_name text);
  create table dune.vehicles (id bigint primary key references dune.actors(id) on delete cascade);

  insert into dune.actors (id, class, owner_account_id, map, partition_id) values (${PLAYER}, 'BP_DunePlayerCharacter_C', 71002, 'HaggaBasin', 1);
  insert into dune.accounts values (71002, '000000000000AA01', 'Offline#1');
  insert into dune.player_state values (5, ${PLAYER}, 71002, 7, 'Offline', 'Offline One');
  insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values (${PLAYER_BACKPACK}, ${PLAYER}, 0, 40);

  insert into dune.actors (id, map, partition_id, class) values (${VEHICLE}, 'HaggaBasin', 3, 'BP_Buggy_C');
  insert into dune.vehicles (id) values (${VEHICLE});
  insert into dune.permission_actor (actor_id, actor_name) values (${VEHICLE}, 'Sandy Buggy'), (${CHEST}, 'Ore Locker');
  insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values
    (${COMPONENT_HOLD}, ${VEHICLE}, null, null),
    (${COMPONENT_HOLD_2}, ${VEHICLE}, null, null),
    (${CARGO_HOLD}, ${VEHICLE}, 0, 20);
  update dune.inventories set inventory_type = 0 where actor_id = ${CHEST};

  -- A chest at the same base with two storage inventories: the delete cannot tell which one is meant.
  insert into dune.actors (id, map, partition_id) values (${TWO_HOLD_CHEST}, 'HaggaBasin', 3);
  insert into dune.placeables (id, owner_entity_id, building_type) values (${TWO_HOLD_CHEST}, ${ENTITY_ID}, 'storagecontainer_placeable');
  insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values
    (${TWO_HOLD_CHEST * 10}, ${TWO_HOLD_CHEST}, 0, 30), (${TWO_HOLD_CHEST * 10 + 1}, ${TWO_HOLD_CHEST}, 0, 30);
`;

function pgEnv(database) {
  const cfg = pgConnectionConfig(database);
  if (cfg.connectionString) {
    const url = new URL(cfg.connectionString);
    url.pathname = `/${database}`;
    return { ADMIN_DATABASE_URL: url.toString() };
  }
  return { DUNE_DB_HOST: cfg.host, DUNE_DB_PORT: String(cfg.port), DUNE_DB_NAME: database, DUNE_DB_USER: cfg.user, DUNE_DB_PASSWORD: cfg.password };
}

function makeRepoRoot(policies) {
  const root = mkdtempSync(join(tmpdir(), "dune-give-delete-http-"));
  mkdirSync(join(root, "runtime/generated"), { recursive: true });
  mkdirSync(join(root, "console/web/dist"), { recursive: true });
  symlinkSync(resolve(REPO_ROOT, "runtime/data"), join(root, "runtime/data"));
  writeFileSync(join(root, "VERSION"), "test\n");
  if (policies) writeFileSync(join(root, "runtime/generated/iam-policies.json"), JSON.stringify(policies));
  return root;
}

async function withServer(t, run, { policies, keys } = {}) {
  return withIsolatedDatabase(t, { namePrefix: "dune_give_delete_http", unavailableLabel: "the unified delete HTTP integration test" }, async (pool, database) => {
    await pool.query(SCHEMA);
    await pool.query(SEED);
    await pool.query(EXTRA_SCHEMA);
    const root = makeRepoRoot(policies);
    // With `keys` (name -> scopes) the Console runs with authentication on and the calls can carry a key as a bearer token.
    const secrets = {};
    if (keys) {
      mkdirSync(join(root, "runtime/secrets"), { recursive: true });
      const store = createApiKeyStore({ file: join(root, "runtime/secrets/api-keys.json") });
      for (const [name, scopes] of Object.entries(keys)) secrets[name] = (await store.create({ name, scopes })).secret;
    }
    const authEnv = keys ? { ADMIN_AUTH_DISABLED: "0", ADMIN_PASSWORD: "Fixture-Give-Delete-Password-123", ADMIN_ALLOWED_IPS: "", DUNE_CONFIGURED_ADMIN_ALLOWED_IPS: "", ADMIN_SECURE_COOKIES: "0" } : { ADMIN_AUTH_DISABLED: "1" };
    const service = startTestConsole({ DUNE_DOCKER_DIR: root, ...authEnv, ADMIN_STATIC_DIR: join(root, "console/web/dist"), ...pgEnv(database) });
    try {
      const base = await service.ready;
      const call = async (method, path, body, keyName) => {
        const headers = { "content-type": "application/json", ...(keyName ? { authorization: `Bearer ${secrets[keyName]}` } : {}) };
        const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        let data = null;
        try { data = await response.json(); } catch { /* no body */ }
        return { status: response.status, body: data, headers: response.headers };
      };
      const audits = (action) => {
        const file = join(root, "runtime/generated/web-admin-audit.jsonl");
        if (!existsSync(file)) return [];
        return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.action === action);
      };
      await run({ pool, call, root, audits, getOutput: service.getOutput });
    } finally {
      await service.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// Adds one stack per template to an inventory and returns the new item ids, in order.
async function seedRows(pool, inventoryId, templates, stack = 10) {
  const ids = [];
  for (const template of templates) {
    const next = Number((await pool.query("select coalesce(max(position_index) + 1, 0) as n from dune.items where inventory_id = $1", [inventoryId])).rows[0].n);
    const row = await pool.query(
      "insert into dune.items (inventory_id, template_id, stack_size, position_index, stats) values ($1, $2, $3, $4, '{}'::jsonb) returning id::text as id",
      [inventoryId, template, stack, next]);
    ids.push(row.rows[0].id);
  }
  return ids;
}
// Ordered by the number (the alias is text, and "10" sorts before "9").
const idsIn = async (pool, inventoryId) => (await pool.query("select id::text as id from dune.items where inventory_id = $1 order by dune.items.id", [inventoryId])).rows.map((row) => row.id);
const stackOf = async (pool, itemId) => Number((await pool.query("select stack_size from dune.items where id = $1", [itemId])).rows[0]?.stack_size ?? 0);
const totalRows = async (pool) => Number((await pool.query("select count(*) as n from dune.items")).rows[0].n);

const BASE_TARGET = { type: "baseContainer", baseId: BUILDING_ACTOR, containerId: CHEST };
const VEHICLE_TARGET = { type: "vehicle", vehicleId: VEHICLE };
const STORAGE_CHEST = { type: "storage", actorId: CHEST };
const STORAGE_VEHICLE = { type: "storage", actorId: VEHICLE };
const PLAYER_TARGET = { type: "player", playerId: PLAYER };
const BASE_PATH = `/api/bases/${BUILDING_ACTOR}/containers/${CHEST}`;
const VEHICLE_PATH = `/api/vehicles/${VEHICLE}/storage`;
const del = (target, selection, confirmation) => ({ mode: "delete", target, selection, confirmation });

test("real HTTP: a base container delete (one with a count, several, all) removes what the old route removes, with its answer and audit entry", async (t) => {
  await withServer(t, async ({ pool, call, audits }) => {
    const [oldOne, newOne] = await seedRows(pool, CHEST_INV, ["Stone", "Stone"]);
    const oneOld = await call("DELETE", `${BASE_PATH}/items/${oldOne}`, { confirmation: "DELETE ITEM", count: 4 });
    const oneNew = await call("POST", "/api/give", del(BASE_TARGET, { itemId: newOne, count: 4 }, "DELETE ITEM"));
    assert.equal(oneOld.status, 200, JSON.stringify(oneOld.body));
    assert.equal(oneNew.status, 200, JSON.stringify(oneNew.body));
    assert.equal(oneNew.body.supported, true);
    assert.deepEqual(Object.keys(oneNew.body.result).sort(), Object.keys(oneOld.body.result).sort());
    assert.equal(await stackOf(pool, oldOne), 6);
    assert.equal(await stackOf(pool, newOne), 6, "a partial delete takes the same count through the unified route");

    const [a, b, c, d] = await seedRows(pool, CHEST_INV, ["Stone", "Stone", "Stone", "Stone"]);
    const manyOld = await call("DELETE", `${BASE_PATH}/items`, { confirmation: "DELETE ITEMS", itemIds: [a, b] });
    const manyNew = await call("POST", "/api/give", del(BASE_TARGET, { itemIds: [c, d] }, "DELETE ITEMS"));
    assert.equal(manyOld.status, 200, JSON.stringify(manyOld.body));
    assert.equal(manyNew.status, 200, JSON.stringify(manyNew.body));
    assert.deepEqual(Object.keys(manyNew.body.result).sort(), Object.keys(manyOld.body.result).sort());
    const left = await idsIn(pool, CHEST_INV);
    for (const id of [a, b, c, d]) assert.equal(left.includes(id), false, `item ${id} is gone`);
    assert.ok(left.includes(oldOne) && left.includes(newOne), "the rows not named are still there");

    const all = await call("POST", "/api/give", del(BASE_TARGET, { all: true }, "DELETE ALL ITEMS"));
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(await idsIn(pool, CHEST_INV), []);
    assert.equal((await idsIn(pool, REFINERY * 10)).length, 0, "the refinery had no rows and none appeared");
    // One audit entry per call, under the old route's own name, with the old route's own detail keys.
    assert.equal(audits("bases.container-item-delete").length, 2);
    assert.equal(audits("bases.container-items-delete").length, 2);
    assert.equal(audits("bases.container-all-items-delete").length, 1);
    const [first, second] = audits("bases.container-item-delete");
    assert.deepEqual(Object.keys(second.detail).sort(), Object.keys(first.detail).sort());
  });
});

test("real HTTP: a vehicle delete (one with a count, several, all) uses the cargo hold only and leaves the component holds alone", async (t) => {
  await withServer(t, async ({ pool, call, audits }) => {
    const component = await seedRows(pool, COMPONENT_HOLD, ["Stone", "Stone"]);
    const [oldOne, newOne] = await seedRows(pool, CARGO_HOLD, ["Stone", "Stone"]);
    const oneOld = await call("DELETE", `${VEHICLE_PATH}/items/${oldOne}`, { confirmation: "DELETE ITEM", count: 3 });
    const oneNew = await call("POST", "/api/give", del(VEHICLE_TARGET, { itemId: newOne, count: 3 }, "DELETE ITEM"));
    assert.equal(oneOld.status, 200, JSON.stringify(oneOld.body));
    assert.equal(oneNew.status, 200, JSON.stringify(oneNew.body));
    assert.deepEqual(Object.keys(oneNew.body.result).sort(), Object.keys(oneOld.body.result).sort());
    assert.equal(await stackOf(pool, newOne), 7);

    // An item of a component hold is not in the cargo hold: refused, and nothing is deleted.
    const wrongHold = await call("POST", "/api/give", del(VEHICLE_TARGET, { itemId: component[0] }, "DELETE ITEM"));
    assert.equal(wrongHold.status, 400);
    assert.match(wrongHold.body.error, /not found in this vehicle's cargo hold/);
    assert.deepEqual(await idsIn(pool, COMPONENT_HOLD), component);

    const [a] = await seedRows(pool, CARGO_HOLD, ["Stone", "Stone"]);
    const manyNew = await call("POST", "/api/give", del(VEHICLE_TARGET, { itemIds: [a, component[1]] }, "DELETE ITEMS"));
    assert.equal(manyNew.status, 200, JSON.stringify(manyNew.body));
    assert.equal(manyNew.body.result.removed.length, 1, "only the cargo hold's own row was removed");
    assert.deepEqual(await idsIn(pool, COMPONENT_HOLD), component, "a component hold's row named in the list stays");
    const allNew = await call("POST", "/api/give", del(VEHICLE_TARGET, { all: true }, "DELETE ALL ITEMS"));
    assert.equal(allNew.status, 200, JSON.stringify(allNew.body));
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), []);
    assert.deepEqual(await idsIn(pool, COMPONENT_HOLD), component);
    assert.equal(audits("vehicles.storage-item-delete").length, 3, "two single deletes through the routes and the refused one");
    assert.equal(audits("vehicles.storage-items-delete").length, 1);
    assert.equal(audits("vehicles.storage-all-items-delete").length, 1);
  });
});

test("real HTTP: a Storage delete of a chest removes what the old remove-items route removes", async (t) => {
  await withServer(t, async ({ pool, call, audits }) => {
    const [a, b, c] = await seedRows(pool, CHEST_INV, ["Stone", "Stone", "Stone"]);
    const oldAnswer = await call("POST", `/api/storage/${CHEST}/remove-items`, { confirmation: "REMOVE ITEMS FROM STORAGE", itemIds: [a] });
    const several = await call("POST", "/api/give", del(STORAGE_CHEST, { itemIds: [b] }, "REMOVE ITEMS FROM STORAGE"));
    const one = await call("POST", "/api/give", del(STORAGE_CHEST, { itemId: c }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(oldAnswer.status, 200, JSON.stringify(oldAnswer.body));
    assert.equal(several.status, 200, JSON.stringify(several.body));
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(several.body.result.removed, 1);
    assert.equal(one.body.result.removed, 1);
    assert.deepEqual(Object.keys(several.body.result).sort(), Object.keys(oldAnswer.body.result).sort());
    const left = await idsIn(pool, CHEST_INV);
    for (const id of [a, b, c]) assert.equal(left.includes(id), false);
    assert.equal(audits("storage.remove-items").length, 3);
  });
});

// Issue #1736: remove-items picked the actor's lowest inventory id. A vehicle's component hold has a lower id than its cargo hold,
// so an item of the cargo hold was never found and an item of a component hold was deleted. These tests fail on the old pick.
test("real HTTP: a Storage delete of a vehicle uses the cargo hold, not the component hold with the lowest id (issue 1736)", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const [component] = await seedRows(pool, COMPONENT_HOLD, ["Stone"]);
    const [cargo, cargo2] = await seedRows(pool, CARGO_HOLD, ["Stone", "Stone"]);
    const throughNew = await call("POST", "/api/give", del(STORAGE_VEHICLE, { itemIds: [cargo, component] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(throughNew.status, 200, JSON.stringify(throughNew.body));
    assert.equal(throughNew.body.result.removed, 1, "the cargo hold's row is removed, the component hold's row is not");
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), [cargo2]);
    assert.deepEqual(await idsIn(pool, COMPONENT_HOLD), [component], "the component hold is untouched");
    // The old route runs the same write function, so it has the same fix.
    const throughOld = await call("POST", `/api/storage/${VEHICLE}/remove-items`, { confirmation: "REMOVE ITEMS FROM STORAGE", itemIds: [cargo2, component] });
    assert.equal(throughOld.status, 200, JSON.stringify(throughOld.body));
    assert.equal(throughOld.body.result.removed, 1);
    assert.deepEqual(await idsIn(pool, COMPONENT_HOLD), [component]);
  });
});

test("real HTTP: a Storage delete is refused, and nothing is deleted, for an actor that is neither a Storage-tab chest nor a vehicle, and for a chest with two inventories", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const generator = await idsIn(pool, GENERATOR * 10);
    const refinery = await seedRows(pool, REFINERY * 10, ["Stone"]);
    const twoA = await seedRows(pool, TWO_HOLD_CHEST * 10, ["Stone"]);
    const twoB = await seedRows(pool, TWO_HOLD_CHEST * 10 + 1, ["Stone"]);
    const before = await totalRows(pool);
    assert.ok(generator.length > 0);
    const cases = [
      [GENERATOR, generator, /Select a Storage container at a base or a vehicle/],
      [REFINERY, refinery, /Select a Storage container at a base or a vehicle/],
      [PLAYER, [], /Select a Storage container at a base or a vehicle/],
      [TWO_HOLD_CHEST, [...twoA, ...twoB], /2 separate storage inventories/]
    ];
    for (const [actorId, ids, message] of cases) {
      const answer = await call("POST", "/api/give", del({ type: "storage", actorId }, { itemIds: ids.length ? ids : [1] }, "REMOVE ITEMS FROM STORAGE"));
      assert.equal(answer.status, 400, `${actorId}: ${JSON.stringify(answer.body)}`);
      assert.match(answer.body.error, message);
      const old = await call("POST", `/api/storage/${actorId}/remove-items`, { confirmation: "REMOVE ITEMS FROM STORAGE", itemIds: ids.length ? ids : [1] });
      assert.equal(old.status, 400, `the old route has the same fix for ${actorId}`);
    }
    assert.equal(await totalRows(pool), before, "no row was deleted by any refused request");
  });
});

test("real HTTP: a Storage delete that says what it expects is refused on a mismatch and runs on a match", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const [a, b] = await seedRows(pool, CHEST_INV, ["Stone", "Stone"]);
    const wrongKind = await call("POST", "/api/give", del({ ...STORAGE_CHEST, expect: "vehicle" }, { itemIds: [a] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(wrongKind.status, 400);
    assert.match(wrongKind.body.error, /is a placeable, not a vehicle\. Nothing was written\./);
    const wrongName = await call("POST", "/api/give", del({ ...STORAGE_CHEST, expectName: "Some Other Chest" }, { itemIds: [a] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(wrongName.status, 400);
    assert.match(wrongName.body.error, /is named "Ore Locker", not "Some Other Chest"/);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(a), "nothing was deleted");
    const right = await call("POST", "/api/give", del({ ...STORAGE_CHEST, expect: "placeable", expectName: " ore  locker " }, { itemIds: [a] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(right.status, 200, JSON.stringify(right.body));
    assert.equal((await idsIn(pool, CHEST_INV)).includes(a), false);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(b));
  });
});

test("real HTTP: a player delete removes one item of the player's own inventory, as the old route does, and no one else's", async (t) => {
  await withServer(t, async ({ pool, call, audits }) => {
    const [oldItem, newItem, other] = [...await seedRows(pool, PLAYER_BACKPACK, ["Stone", "Stone"]), ...await seedRows(pool, CHEST_INV, ["Stone"])];
    const oldAnswer = await call("DELETE", `/api/players/${PLAYER}/inventory/${oldItem}`, { confirmation: "DELETE ITEM" });
    const newAnswer = await call("POST", "/api/give", del(PLAYER_TARGET, { itemId: newItem }, "DELETE ITEM"));
    assert.equal(oldAnswer.status, 200, JSON.stringify(oldAnswer.body));
    assert.equal(newAnswer.status, 200, JSON.stringify(newAnswer.body));
    assert.deepEqual(Object.keys(newAnswer.body.result).sort(), Object.keys(oldAnswer.body.result).sort());
    assert.deepEqual(await idsIn(pool, PLAYER_BACKPACK), []);
    const notTheirs = await call("POST", "/api/give", del(PLAYER_TARGET, { itemId: other }, "DELETE ITEM"));
    assert.equal(notTheirs.status, 400);
    assert.match(notTheirs.body.error, /not found in the selected player's directly-owned inventory/);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(other), "an item of a chest is not deletable through a player");
    const unknown = await call("POST", "/api/give", del({ type: "player", playerId: "99999999" }, { itemId: other }, "DELETE ITEM"));
    assert.equal(unknown.status, 400);
    assert.equal(audits("players.inventory-delete").length, 4);
  });
});

test("real HTTP: a wrong or missing phrase deletes nothing on any target, and a bad request deletes nothing either", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const [chestItem] = await seedRows(pool, CHEST_INV, ["Stone"]);
    const [cargoItem] = await seedRows(pool, CARGO_HOLD, ["Stone"]);
    const [packItem] = await seedRows(pool, PLAYER_BACKPACK, ["Stone"]);
    const before = await totalRows(pool);
    const wrong = [
      [BASE_TARGET, { itemId: chestItem }, "DELETE ITEMS", /Confirmation phrase required: DELETE ITEM$/],
      [BASE_TARGET, { itemIds: [chestItem] }, "DELETE ITEM", /Confirmation phrase required: DELETE ITEMS$/],
      [BASE_TARGET, { all: true }, "DELETE ITEMS", /Confirmation phrase required: DELETE ALL ITEMS$/],
      [VEHICLE_TARGET, { itemId: cargoItem }, undefined, /Confirmation phrase required: DELETE ITEM$/],
      [VEHICLE_TARGET, { all: true }, "delete all items", /Confirmation phrase required: DELETE ALL ITEMS$/],
      [STORAGE_CHEST, { itemIds: [chestItem] }, "DELETE ITEMS", /Confirmation phrase required: REMOVE ITEMS FROM STORAGE$/],
      [PLAYER_TARGET, { itemId: packItem }, "REMOVE ITEMS FROM STORAGE", /Confirmation phrase required: DELETE ITEM$/]
    ];
    for (const [target, selection, phrase, message] of wrong) {
      const answer = await call("POST", "/api/give", del(target, selection, phrase));
      assert.equal(answer.status, 400, JSON.stringify([target, selection]));
      assert.match(answer.body.error, message);
    }
    const malformed = [
      { mode: "delete", target: BASE_TARGET, selection: { all: true }, items: [{ itemId: "Stone", quantity: 1 }], confirmation: "DELETE ALL ITEMS" },
      { mode: "delete", target: BASE_TARGET, confirmation: "DELETE ALL ITEMS" },
      { mode: "delete", target: PLAYER_TARGET, selection: { all: true }, confirmation: "DELETE ITEM" },
      { mode: "give", target: BASE_TARGET, selection: { all: true }, items: [{ itemId: "Stone", quantity: 1 }], confirmation: "GIVE ITEMS TO STORAGE" }
    ];
    for (const body of malformed) assert.equal((await call("POST", "/api/give", body)).status, 400, JSON.stringify(body));
    assert.equal(await totalRows(pool), before);
  });
});

test("real HTTP: a base with a delete queued, and a vehicle with a delete queued, refuse the unified delete as the old routes do", async (t) => {
  await withServer(t, async ({ pool, call, root }) => {
    const [chestItem] = await seedRows(pool, CHEST_INV, ["Stone"]);
    const [cargoItem] = await seedRows(pool, CARGO_HOLD, ["Stone"]);
    writeFileSync(join(root, "runtime/generated/pending-base-deletes.json"), JSON.stringify([{ baseId: BUILDING_ACTOR, map: "HaggaBasin", partitionId: 3, queuedAt: "2026-12-17T00:00:00Z" }]));
    writeFileSync(join(root, "runtime/generated/pending-vehicle-deletes.json"), JSON.stringify([{ vehicleId: VEHICLE, map: "HaggaBasin", partitionId: 3, queuedAt: "2026-12-17T00:00:00Z" }]));
    const base = await call("POST", "/api/give", del(BASE_TARGET, { itemId: chestItem }, "DELETE ITEM"));
    assert.equal(base.status, 409);
    assert.match(base.body.error, /pending delete queued/);
    assert.equal((await call("POST", "/api/give", del(BASE_TARGET, { all: true }, "DELETE ALL ITEMS"))).status, 409);
    const vehicle = await call("POST", "/api/give", del(VEHICLE_TARGET, { itemId: cargoItem }, "DELETE ITEM"));
    assert.equal(vehicle.status, 409);
    assert.match(vehicle.body.error, /pending delete queued/);
    assert.equal((await call("POST", "/api/give", del(VEHICLE_TARGET, { itemIds: [cargoItem] }, "DELETE ITEMS"))).status, 409);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(chestItem));
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), [cargoItem]);
  });
});

// Failure injection: the game's delete function fails for one row in the middle of a list. Every bulk delete is one transaction,
// so the rows before it come back. The test proves that through the unified route for each target that deletes several rows.
test("real HTTP: a failure partway through a bulk delete leaves every row in place, for every target that deletes several", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const chest = await seedRows(pool, CHEST_INV, ["Stone", "Stone", "Stone"]);
    const cargo = await seedRows(pool, CARGO_HOLD, ["Stone", "Stone", "Stone"]);
    const poisoned = new Set([chest[1], cargo[1]]);
    await pool.query(`
      create or replace function dune.delete_item(in_id bigint) returns void language plpgsql as $$
      begin
        if in_id in (${[...poisoned].join(", ")}) then raise exception 'injected failure'; end if;
        delete from dune.items where id = in_id;
      end $$;`);
    const before = await totalRows(pool);
    const attempts = [
      del(BASE_TARGET, { itemIds: chest }, "DELETE ITEMS"),
      del(BASE_TARGET, { all: true }, "DELETE ALL ITEMS"),
      del(VEHICLE_TARGET, { itemIds: cargo }, "DELETE ITEMS"),
      del(VEHICLE_TARGET, { all: true }, "DELETE ALL ITEMS"),
      del(STORAGE_CHEST, { itemIds: chest }, "REMOVE ITEMS FROM STORAGE"),
      del(STORAGE_VEHICLE, { itemIds: cargo }, "REMOVE ITEMS FROM STORAGE")
    ];
    for (const body of attempts) {
      const answer = await call("POST", "/api/give", body);
      assert.ok(answer.status >= 400, `${JSON.stringify(body.target)} ${body.selection && Object.keys(body.selection)}: ${answer.status}`);
      assert.equal(await totalRows(pool), before, "a failed delete is rolled back as a whole");
    }
    assert.deepEqual((await idsIn(pool, CHEST_INV)).filter((id) => chest.includes(id)), chest);
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), cargo);
  });
});

// Authorization: the route is let into by bases:unified-delete OR any specific delete action, the specific action the pair needs is
// always required, and an explicit Deny of bases:unified-delete refuses a delete. It can only narrow.
const policyOf = (statements) => {
  const policies = structuredClone(DEFAULT_POLICIES);
  // settings:write stays: a policy whose owner cannot write settings is discarded for the defaults (policy.js loadPolicies).
  policies.owner.statements = [{ Effect: "Allow", Action: ["settings:write", "bases:read", "storage:read", "vehicles:read", "players:read"] }, ...statements];
  return policies;
};

test("real HTTP: a policy that lists only the old delete actions deletes through the route for the pairs it grants and nothing else", async (t) => {
  const policies = policyOf([{ Effect: "Allow", Action: ["bases:delete-item", "storage:mutate"] }]);
  await withServer(t, async ({ pool, call }) => {
    const [chestItem, chestItem2] = await seedRows(pool, CHEST_INV, ["Stone", "Stone"]);
    const [cargoItem] = await seedRows(pool, CARGO_HOLD, ["Stone"]);
    const base = await call("POST", "/api/give", del(BASE_TARGET, { itemId: chestItem }, "DELETE ITEM"));
    assert.equal(base.status, 200, JSON.stringify(base.body));
    const storage = await call("POST", "/api/give", del(STORAGE_CHEST, { itemIds: [chestItem2] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(storage.status, 200, JSON.stringify(storage.body));
    const bulk = await call("POST", "/api/give", del(BASE_TARGET, { all: true }, "DELETE ALL ITEMS"));
    assert.equal(bulk.status, 403, "bases:bulk-delete-items is not granted");
    const vehicle = await call("POST", "/api/give", del(VEHICLE_TARGET, { itemId: cargoItem }, "DELETE ITEM"));
    assert.equal(vehicle.status, 403, "vehicles:delete-item is not granted");
    const player = await call("POST", "/api/give", del(PLAYER_TARGET, { itemId: 1 }, "DELETE ITEM"));
    assert.equal(player.status, 403);
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), [cargoItem], "a refused pair deletes nothing");
    const give = await call("POST", "/api/give", { mode: "give", target: BASE_TARGET, confirmation: "GIVE ITEMS TO STORAGE", items: [{ itemId: "AzuriteOre", quantity: 4 }] });
    assert.equal(give.status, 403, "delete actions do not grant a give");
    const old = await call("DELETE", `${BASE_PATH}/all-items`, { confirmation: "DELETE ALL ITEMS" });
    assert.equal(old.status, 403, "the old route needs what it always did");
  }, { policies });
});

test("real HTTP: bases:unified-delete alone grants nothing, and a principal with none of the delete actions is refused", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const [chestItem] = await seedRows(pool, CHEST_INV, ["Stone"]);
    const answer = await call("POST", "/api/give", del(BASE_TARGET, { itemId: chestItem }, "DELETE ITEM"));
    assert.equal(answer.status, 403, "the route's own action is one way in; the specific action is still required");
    assert.ok((await idsIn(pool, CHEST_INV)).includes(chestItem));
  }, { policies: policyOf([{ Effect: "Allow", Action: ["bases:unified-delete"] }]) });
  await withServer(t, async ({ pool, call }) => {
    const [chestItem] = await seedRows(pool, CHEST_INV, ["Stone"]);
    assert.equal((await call("POST", "/api/give", del(BASE_TARGET, { itemId: chestItem }, "DELETE ITEM"))).status, 403);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(chestItem));
  }, { policies: policyOf([]) });
});

test("real HTTP: an explicit Deny of bases:unified-delete refuses a delete, not a give, and not the old route", async (t) => {
  const policies = policyOf([
    { Effect: "Allow", Action: ["bases:delete-item", "bases:give-item"] },
    { Effect: "Deny", Action: ["bases:unified-delete"] }
  ]);
  await withServer(t, async ({ pool, call }) => {
    const [chestItem, chestItem2] = await seedRows(pool, CHEST_INV, ["Stone", "Stone"]);
    const answer = await call("POST", "/api/give", del(BASE_TARGET, { itemId: chestItem }, "DELETE ITEM"));
    assert.equal(answer.status, 403, "an operator who denied the delete route's action keeps it denied");
    assert.ok((await idsIn(pool, CHEST_INV)).includes(chestItem));
    const give = await call("POST", "/api/give", { mode: "give", target: BASE_TARGET, confirmation: "GIVE ITEMS TO STORAGE", items: [{ itemId: "AzuriteOre", quantity: 4 }] });
    assert.equal(give.status, 200, `a give is not covered by that deny: ${JSON.stringify(give.body)}`);
    const old = await call("DELETE", `${BASE_PATH}/items/${chestItem2}`, { confirmation: "DELETE ITEM" });
    assert.equal(old.status, 200, "the old route is not covered by that deny");
  }, { policies });
});

// Fork issue #1744 (V2 M1): the Deny is decided per mode, not at the gate. A role that denies bases:unified-give to stop gives, and
// still lists the specific delete actions, deleted on the old DELETE routes and must keep deleting on the pages that now call this one.
const GIVE_BODY = { mode: "give", target: BASE_TARGET, confirmation: "GIVE ITEMS TO STORAGE", items: [{ itemId: "AzuriteOre", quantity: 4 }] };
const DELETE_ACTIONS = ["bases:delete-item", "bases:bulk-delete-items", "vehicles:delete-item", "vehicles:bulk-delete-items", "players:delete-item"];

test("real HTTP: a Deny of bases:unified-give refuses a give, not a delete, for a role that holds the specific delete actions", async (t) => {
  const policies = policyOf([
    { Effect: "Allow", Action: [...DELETE_ACTIONS, "bases:give-item"] },
    { Effect: "Deny", Action: ["bases:unified-give"] }
  ]);
  await withServer(t, async ({ pool, call }) => {
    const [chestItem, chestItem2] = await seedRows(pool, CHEST_INV, ["Stone", "Stone"]);
    const [cargoItem] = await seedRows(pool, CARGO_HOLD, ["Stone"]);
    const [playerItem] = await seedRows(pool, PLAYER_BACKPACK, ["Stone"]);
    const base = await call("POST", "/api/give", del(BASE_TARGET, { itemId: chestItem }, "DELETE ITEM"));
    assert.equal(base.status, 200, JSON.stringify(base.body));
    const bulk = await call("POST", "/api/give", del(BASE_TARGET, { itemIds: [chestItem2] }, "DELETE ITEMS"));
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
    const vehicle = await call("POST", "/api/give", del(VEHICLE_TARGET, { itemId: cargoItem }, "DELETE ITEM"));
    assert.equal(vehicle.status, 200, JSON.stringify(vehicle.body));
    const player = await call("POST", "/api/give", del(PLAYER_TARGET, { itemId: playerItem }, "DELETE ITEM"));
    assert.equal(player.status, 200, JSON.stringify(player.body));
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), [], "the vehicle row is really gone");
    const before = await totalRows(pool);
    const give = await call("POST", "/api/give", GIVE_BODY);
    assert.equal(give.status, 403, "the Deny still refuses a give through the route");
    assert.equal(await totalRows(pool), before, "a refused give writes nothing");
    const old = await call("POST", `${BASE_PATH}/give-item`, { confirmation: "GIVE ITEM TO STORAGE", itemId: "AzuriteOre", quantity: 4 });
    assert.equal(old.status, 200, "the old give route is not covered by that deny");
  }, { policies });
});

test("real HTTP: a Deny of bases:unified-delete refuses a delete, not a give, for a role that holds the specific give actions", async (t) => {
  const policies = policyOf([
    { Effect: "Allow", Action: [...DELETE_ACTIONS, "bases:give-item"] },
    { Effect: "Deny", Action: ["bases:unified-delete"] }
  ]);
  await withServer(t, async ({ pool, call }) => {
    const [chestItem] = await seedRows(pool, CHEST_INV, ["Stone"]);
    const [cargoItem] = await seedRows(pool, CARGO_HOLD, ["Stone"]);
    const [playerItem] = await seedRows(pool, PLAYER_BACKPACK, ["Stone"]);
    for (const [target, itemId] of [[BASE_TARGET, chestItem], [VEHICLE_TARGET, cargoItem], [PLAYER_TARGET, playerItem]]) {
      assert.equal((await call("POST", "/api/give", del(target, { itemId }, "DELETE ITEM"))).status, 403, `${target.type} delete is refused`);
    }
    assert.ok((await idsIn(pool, CHEST_INV)).includes(chestItem));
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), [cargoItem]);
    const give = await call("POST", "/api/give", GIVE_BODY);
    assert.equal(give.status, 200, JSON.stringify(give.body));
  }, { policies });
});

test("real HTTP: a wildcard Deny of bases:* refuses both a give and a delete, even for a role that holds the specific actions", async (t) => {
  const policies = policyOf([
    { Effect: "Allow", Action: [...DELETE_ACTIONS, "bases:give-item", "bases:delete-item"] },
    { Effect: "Deny", Action: ["bases:*"] }
  ]);
  await withServer(t, async ({ pool, call }) => {
    const [playerItem] = await seedRows(pool, PLAYER_BACKPACK, ["Stone"]);
    const before = await totalRows(pool);
    assert.equal((await call("POST", "/api/give", GIVE_BODY)).status, 403);
    assert.equal((await call("POST", "/api/give", del(BASE_TARGET, { all: true }, "DELETE ALL ITEMS"))).status, 403);
    // players:delete-item is not matched by bases:*, so this role reaches the handler, which refuses on the delete route's own deny.
    assert.equal((await call("POST", "/api/give", del(PLAYER_TARGET, { itemId: playerItem }, "DELETE ITEM"))).status, 403);
    assert.equal(await totalRows(pool), before, "nothing was written or deleted");
  }, { policies });
});

// The same two rules for an API key: the key's scopes decide which specific action lets it in, the role's Deny still decides the mode.
test("real HTTP with a key: a Deny of bases:unified-give refuses the key's give, not its delete; a key without the delete action cannot delete", async (t) => {
  const policies = policyOf([
    { Effect: "Allow", Action: [...DELETE_ACTIONS, "bases:give-item"] },
    { Effect: "Deny", Action: ["bases:unified-give"] }
  ]);
  const keys = {
    deleteOnly: { bases: ["bases:delete-item"] },
    giveOnly: { bases: ["bases:give-item"] },
    both: { bases: ["bases:delete-item", "bases:give-item"] }
  };
  await withServer(t, async ({ pool, call }) => {
    const [a, b, c] = await seedRows(pool, CHEST_INV, ["Stone", "Stone", "Stone"]);
    const del1 = await call("POST", "/api/give", del(BASE_TARGET, { itemId: a }, "DELETE ITEM"), "deleteOnly");
    assert.equal(del1.status, 200, JSON.stringify(del1.body));
    const del2 = await call("POST", "/api/give", del(BASE_TARGET, { itemId: b }, "DELETE ITEM"), "both");
    assert.equal(del2.status, 200, JSON.stringify(del2.body));
    const noScope = await call("POST", "/api/give", del(BASE_TARGET, { itemId: c }, "DELETE ITEM"), "giveOnly");
    assert.equal(noScope.status, 403, "a key without the delete action cannot delete");
    const left = await idsIn(pool, CHEST_INV);
    assert.ok(!left.includes(a) && !left.includes(b), "the two deletes took their rows");
    assert.ok(left.includes(c), "the refused delete took nothing");
    const before = await totalRows(pool);
    assert.equal((await call("POST", "/api/give", GIVE_BODY, "both")).status, 403, "the role's Deny refuses the key's give");
    assert.equal((await call("POST", "/api/give", GIVE_BODY, "giveOnly")).status, 403);
    assert.equal(await totalRows(pool), before);
  }, { policies, keys });
});

test("real HTTP with a key: a Deny of bases:unified-delete refuses the key's delete, not its give", async (t) => {
  const policies = policyOf([
    { Effect: "Allow", Action: [...DELETE_ACTIONS, "bases:give-item"] },
    { Effect: "Deny", Action: ["bases:unified-delete"] }
  ]);
  const keys = { both: { bases: ["bases:delete-item", "bases:give-item"] }, giveOnly: { bases: ["bases:give-item"] } };
  await withServer(t, async ({ pool, call }) => {
    const [a] = await seedRows(pool, CHEST_INV, ["Stone"]);
    assert.equal((await call("POST", "/api/give", del(BASE_TARGET, { itemId: a }, "DELETE ITEM"), "both")).status, 403);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(a));
    const give = await call("POST", "/api/give", GIVE_BODY, "giveOnly");
    assert.equal(give.status, 200, JSON.stringify(give.body));
  }, { policies, keys });
});

// Every old route is deprecated the same way, from one table: the notice, a note in its answer, a counter and one log line.
const SAMPLE_CALLS = {
  "POST /api/bases/:baseId/containers/:containerId/give-item": ["POST", `${BASE_PATH}/give-item`],
  "POST /api/bases/:baseId/containers/:containerId/give-items": ["POST", `${BASE_PATH}/give-items`],
  "POST /api/bases/:baseId/containers/:containerId/fill-item": ["POST", `${BASE_PATH}/fill-item`],
  "POST /api/bases/:baseId/containers/:containerId/items": ["POST", `${BASE_PATH}/items`],
  "POST /api/storage/:storageId/give-item": ["POST", `/api/storage/${CHEST}/give-item`],
  "POST /api/storage/:storageId/fill-item": ["POST", `/api/storage/${CHEST}/fill-item`],
  "POST /api/players/:playerId/give-item": ["POST", `/api/players/${PLAYER}/give-item`],
  "POST /api/players/:playerId/give-item-id": ["POST", `/api/players/${PLAYER}/give-item-id`],
  "POST /api/players/:playerId/give-items": ["POST", `/api/players/${PLAYER}/give-items`],
  "DELETE /api/bases/:baseId/containers/:containerId/items/:itemId": ["DELETE", `${BASE_PATH}/items/1`],
  "DELETE /api/bases/:baseId/containers/:containerId/items": ["DELETE", `${BASE_PATH}/items`],
  "DELETE /api/bases/:baseId/containers/:containerId/all-items": ["DELETE", `${BASE_PATH}/all-items`],
  "DELETE /api/vehicles/:vehicleId/storage/items/:itemId": ["DELETE", `${VEHICLE_PATH}/items/1`],
  "DELETE /api/vehicles/:vehicleId/storage/items": ["DELETE", `${VEHICLE_PATH}/items`],
  "DELETE /api/vehicles/:vehicleId/storage/all-items": ["DELETE", `${VEHICLE_PATH}/all-items`],
  "POST /api/storage/:storageId/remove-items": ["POST", `/api/storage/${CHEST}/remove-items`],
  "DELETE /api/players/:playerId/inventory/:itemId": ["DELETE", `/api/players/${PLAYER}/inventory/1`]
};

test("the route table and this test's sample calls list the same seventeen routes, so a new old route cannot skip the notice", () => {
  assert.equal(OLD_GIVE_ROUTES.length, 17);
  assert.deepEqual(Object.keys(SAMPLE_CALLS).sort(), OLD_GIVE_ROUTES.map((route) => route.key).sort());
});

test("real HTTP: every one of the seventeen old routes carries the notice, a note in its answer, a count and exactly one log line", async (t) => {
  await withServer(t, async ({ call, getOutput }) => {
    for (const route of OLD_GIVE_ROUTES) {
      const [method, path] = SAMPLE_CALLS[route.key];
      // A wrong phrase: every one of these answers with JSON and writes nothing.
      for (let round = 0; round < 2; round++) {
        const answer = await call(method, path, { confirmation: "not the phrase", itemId: "Stone", quantity: 1, itemIds: [1] });
        assert.match(answer.headers.get("deprecation") || "", /^@\d+$/, `${route.key}: ${answer.status}`);
        assert.equal(answer.headers.get("link"), '</api/give>; rel="successor-version"', route.key);
        assert.equal(answer.headers.get("sunset"), null);
        const note = answer.body?.deprecated;
        assert.ok(note, `${route.key}: the answer carries a deprecated note: ${JSON.stringify(answer.body)}`);
        assert.deepEqual(Object.keys(note).sort(), ["message", "since", "successor"]);
        assert.equal(note.successor, "/api/give");
        assert.match(note.message, /POST \/api\/give/);
        assert.ok(Number.isFinite(Date.parse(note.since)));
      }
    }
    const status = await call("GET", "/api/give/route-calls");
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.match(status.body.deprecatedSince, /^2026-12-15/);
    assert.match(status.body.deleteDeprecatedSince, /^2026-12-17/);
    for (const route of OLD_GIVE_ROUTES) assert.equal(status.body.routes[route.key]?.calls, 2, `${route.key} counted twice`);
    const output = getOutput();
    for (const route of OLD_GIVE_ROUTES) {
      // "called: <key> (": a key that is the start of a longer key (items and items/:itemId) is not counted twice.
      assert.equal(output.split(`called: ${route.key} (`).length - 1, 1, `${route.key}: one log line per run, not one per call`);
    }
    assert.doesNotMatch(output, /not the phrase|itemIds/, "a log line never carries a body");
  });
});

test("real HTTP: the read routes beside the old routes, and the unified route, carry no notice", async (t) => {
  await withServer(t, async ({ call }) => {
    for (const [method, path] of [["GET", `${BASE_PATH}/items`], ["GET", `${VEHICLE_PATH}/items`], ["GET", "/api/give/route-calls"]]) {
      const answer = await call(method, path);
      assert.equal(answer.headers.get("deprecation"), null, `${method} ${path}`);
      assert.equal(answer.body?.deprecated, undefined, `${method} ${path}`);
    }
    const unified = await call("POST", "/api/give", del(BASE_TARGET, { all: true }, "wrong"));
    assert.equal(unified.status, 400);
    assert.equal(unified.headers.get("deprecation"), null);
    assert.equal(unified.body.deprecated, undefined);
  });
});

// V2 finding M1 of the 1746 review: the Storage pair (and the old remove-items route) used to skip the pending-delete and
// backed-up-base checks that the base container and vehicle deletes make, so a chest of a base with a delete queued could be
// emptied with only storage:mutate. The check now sits in the storage remove route itself, so both paths are the same.
const queueBaseDelete = (root, baseId) => writeFileSync(join(root, "runtime/generated/pending-base-deletes.json"),
  JSON.stringify([{ baseId, map: "HaggaBasin", partitionId: 3, queuedAt: "2026-12-17T00:00:00Z" }]));
const queueVehicleDelete = (root, vehicleId) => writeFileSync(join(root, "runtime/generated/pending-vehicle-deletes.json"),
  JSON.stringify([{ vehicleId, map: "HaggaBasin", partitionId: 3, queuedAt: "2026-12-17T00:00:00Z" }]));

test("real HTTP: a Storage delete of a chest at a base with a delete queued is refused with 409 on both routes and deletes nothing", async (t) => {
  await withServer(t, async ({ pool, call, root, audits }) => {
    const [item, item2] = await seedRows(pool, CHEST_INV, ["Stone", "Stone"]);
    queueBaseDelete(root, BUILDING_ACTOR);
    const unified = await call("POST", "/api/give", del(STORAGE_CHEST, { itemIds: [item] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(unified.status, 409, JSON.stringify(unified.body));
    assert.match(unified.body.error, /pending delete queued/);
    const single = await call("POST", "/api/give", del(STORAGE_CHEST, { itemId: item }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(single.status, 409);
    const old = await call("POST", `/api/storage/${CHEST}/remove-items`, { itemIds: [item2], confirmation: "REMOVE ITEMS FROM STORAGE" });
    assert.equal(old.status, 409, JSON.stringify(old.body));
    assert.match(old.body.error, /pending delete queued/);
    const ids = await idsIn(pool, CHEST_INV);
    assert.ok(ids.includes(item) && ids.includes(item2), "nothing was deleted");
    assert.equal(audits("storage.remove-items").length, 0, "a refusal before the write leaves no audit entry for a removal");
  });
});

test("real HTTP: a Storage delete of a vehicle's cargo hold with a delete queued is refused with 409 on both routes and deletes nothing", async (t) => {
  await withServer(t, async ({ pool, call, root }) => {
    const [cargoItem] = await seedRows(pool, CARGO_HOLD, ["Stone"]);
    queueVehicleDelete(root, VEHICLE);
    const target = { type: "storage", actorId: VEHICLE, expect: "vehicle" };
    const unified = await call("POST", "/api/give", del(target, { itemIds: [cargoItem] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(unified.status, 409, JSON.stringify(unified.body));
    assert.match(unified.body.error, /pending delete queued/);
    const old = await call("POST", `/api/storage/${VEHICLE}/remove-items`, { itemIds: [cargoItem], confirmation: "REMOVE ITEMS FROM STORAGE" });
    assert.equal(old.status, 409);
    assert.deepEqual(await idsIn(pool, CARGO_HOLD), [cargoItem]);
  });
});

test("real HTTP: a Storage delete of a chest at a base that was picked up into a backup is refused with 409 and deletes nothing", async (t) => {
  await withServer(t, async ({ pool, call }) => {
    const [item] = await seedRows(pool, CHEST_INV, ["Stone"]);
    // The claim actor loses its permission row and is listed as a backup's actor: the shape baseIsBackedUp reads.
    await pool.query("create table dune.base_backup_linked_actors (actor_id bigint not null)");
    await pool.query("delete from dune.permission_actor where actor_id = $1", [CLAIM_ACTOR]);
    await pool.query("insert into dune.base_backup_linked_actors (actor_id) values ($1)", [CLAIM_ACTOR]);
    const unified = await call("POST", "/api/give", del(STORAGE_CHEST, { itemIds: [item] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(unified.status, 409, JSON.stringify(unified.body));
    assert.match(unified.body.error, /picked up into a backup/);
    const old = await call("POST", `/api/storage/${CHEST}/remove-items`, { itemIds: [item], confirmation: "REMOVE ITEMS FROM STORAGE" });
    assert.equal(old.status, 409);
    assert.ok((await idsIn(pool, CHEST_INV)).includes(item));
  });
});

test("real HTTP: a delete queued for one base does not stop a Storage delete at another base, or at a base with nothing queued", async (t) => {
  await withServer(t, async ({ pool, call, root }) => {
    const [item] = await seedRows(pool, CHEST_INV, ["Stone"]);
    const other = (await pool.query("select id::text as id from dune.items where inventory_id = $1", [OTHER_CHEST * 10])).rows[0].id;
    // A delete queued for some other base number, and a vehicle delete for some other vehicle.
    queueBaseDelete(root, 999999);
    queueVehicleDelete(root, 999998);
    const first = await call("POST", "/api/give", del(STORAGE_CHEST, { itemIds: [item] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.result.removed, 1);
    // The other base's chest, with the first base's delete queued.
    queueBaseDelete(root, BUILDING_ACTOR);
    const second = await call("POST", "/api/give", del({ type: "storage", actorId: OTHER_CHEST }, { itemIds: [other] }, "REMOVE ITEMS FROM STORAGE"));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.deepEqual(await idsIn(pool, OTHER_CHEST * 10), []);
  });
});

// Fork issue #1744: the Console's delete pages send the shapes below (ids as strings, count left out for a whole stack, the phrase of
// the old route). For each page action the old route is run on one set of rows and the unified route on an equal set; both must answer
// 200 with the same keys, remove the same number of rows, leave a bystander row alone and write the old route's audit action.
test("real HTTP: the request shapes of the delete pages (string ids) answer, delete and audit exactly like the old routes", async (t) => {
  await withServer(t, async ({ pool, call, audits }) => {
    const keysOf = (response) => Object.keys(response.body?.result ?? response.body ?? {}).sort();
    const BASE = { type: "baseContainer", baseId: String(BUILDING_ACTOR), containerId: String(CHEST) };
    const VEH = { type: "vehicle", vehicleId: String(VEHICLE) };
    const PLY = { type: "player", playerId: PLAYER };
    // Each case: the inventory, the target, the selection shape, the phrase, the old call and the audit action.
    const cases = [
      { name: "base one stack", inv: CHEST_INV, target: BASE, rows: 1, pick: (ids) => ({ itemId: ids[0] }), phrase: "DELETE ITEM", audit: "bases.container-item-delete",
        old: (ids) => call("DELETE", `${BASE_PATH}/items/${ids[0]}`, { confirmation: "DELETE ITEM" }) },
      { name: "base part of a stack", inv: CHEST_INV, target: BASE, rows: 1, count: 4, pick: (ids) => ({ itemId: ids[0], count: 4 }), phrase: "DELETE ITEM", audit: "bases.container-item-delete",
        old: (ids) => call("DELETE", `${BASE_PATH}/items/${ids[0]}`, { confirmation: "DELETE ITEM", count: 4 }) },
      { name: "base several stacks", inv: CHEST_INV, target: BASE, rows: 2, pick: (ids) => ({ itemIds: ids }), phrase: "DELETE ITEMS", audit: "bases.container-items-delete",
        old: (ids) => call("DELETE", `${BASE_PATH}/items`, { confirmation: "DELETE ITEMS", itemIds: ids }) },
      { name: "base everything", inv: CHEST_INV, target: BASE, rows: 2, all: true, pick: () => ({ all: true }), phrase: "DELETE ALL ITEMS", audit: "bases.container-all-items-delete",
        old: () => call("DELETE", `${BASE_PATH}/all-items`, { confirmation: "DELETE ALL ITEMS" }) },
      { name: "vehicle one stack", inv: CARGO_HOLD, target: VEH, rows: 1, pick: (ids) => ({ itemId: ids[0] }), phrase: "DELETE ITEM", audit: "vehicles.storage-item-delete",
        old: (ids) => call("DELETE", `${VEHICLE_PATH}/items/${ids[0]}`, { confirmation: "DELETE ITEM" }) },
      { name: "vehicle several stacks", inv: CARGO_HOLD, target: VEH, rows: 2, pick: (ids) => ({ itemIds: ids }), phrase: "DELETE ITEMS", audit: "vehicles.storage-items-delete",
        old: (ids) => call("DELETE", `${VEHICLE_PATH}/items`, { confirmation: "DELETE ITEMS", itemIds: ids }) },
      { name: "vehicle everything", inv: CARGO_HOLD, target: VEH, rows: 2, all: true, pick: () => ({ all: true }), phrase: "DELETE ALL ITEMS", audit: "vehicles.storage-all-items-delete",
        old: () => call("DELETE", `${VEHICLE_PATH}/all-items`, { confirmation: "DELETE ALL ITEMS" }) },
      { name: "player inventory item", inv: PLAYER_BACKPACK, target: PLY, rows: 1, pick: (ids) => ({ itemId: ids[0] }), phrase: "DELETE ITEM", audit: "players.inventory-delete",
        old: (ids) => call("DELETE", `/api/players/${PLAYER}/inventory/${ids[0]}`, { confirmation: "DELETE ITEM" }) }
    ];
    for (const c of cases) {
      const fresh = async () => {
        // Clear the inventory first so a delete-all removes exactly the rows made here, then one bystander that must survive a
        // one-stack or several-stacks delete (an all-delete removes it too, by definition).
        await pool.query("delete from dune.items where inventory_id = $1", [c.inv]);
        const ids = await seedRows(pool, c.inv, Array(c.rows).fill("Stone"), 10);
        const [bystander] = c.all ? [null] : await seedRows(pool, c.inv, ["Stone"], 10);
        return { ids, bystander };
      };
      const twin = await fresh();
      const oldAnswer = await c.old(twin.ids);
      const oldLeft = await idsIn(pool, c.inv);
      const mine = await fresh();
      const unified = await call("POST", "/api/give", { mode: "delete", target: c.target, selection: c.pick(mine.ids), confirmation: c.phrase });
      const left = await idsIn(pool, c.inv);
      assert.equal(oldAnswer.status, 200, `${c.name}: old route ${JSON.stringify(oldAnswer.body)}`);
      assert.equal(unified.status, 200, `${c.name}: unified ${JSON.stringify(unified.body)}`);
      assert.deepEqual(keysOf(unified), keysOf(oldAnswer), `${c.name}: answer keys`);
      assert.equal(unified.body.deprecated, undefined, `${c.name}: the unified answer carries no deprecation note`);
      assert.ok(oldAnswer.body.deprecated, `${c.name}: the old route's answer does`);
      assert.equal(left.length, oldLeft.length, `${c.name}: the same number of rows is left as after the old route`);
      if (c.count) {
        assert.ok(left.includes(mine.ids[0]), `${c.name}: part of a stack leaves the row`);
        assert.equal(await stackOf(pool, mine.ids[0]), 10 - c.count);
      } else {
        for (const id of mine.ids) assert.ok(!left.includes(id), `${c.name}: row ${id} is gone`);
      }
      if (mine.bystander) assert.ok(left.includes(mine.bystander), `${c.name}: the other row is still there`);
      assert.equal(audits(c.audit).filter((row) => row.supported !== false).length >= 2, true, `${c.name}: an audit entry for the old call and one for the unified call`);
    }
    // One audit entry per call, per action name: two calls for every case that shares a name (the old twin and the unified call).
    const calls = {};
    for (const c of cases) calls[c.audit] = (calls[c.audit] || 0) + 2;
    for (const [action, count] of Object.entries(calls)) assert.equal(audits(action).length, count, `${action}: one audit entry per call`);
  });
});
