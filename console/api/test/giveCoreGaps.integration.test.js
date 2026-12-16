import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  addBaseContainerItem,
  fillItemToBaseContainer,
  fillItemToStorage,
  giveItemToBaseContainer,
  giveItemToPlayer,
  giveItemToStorage,
  giveMultipleItemsToBaseContainer
} from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BUILDING_ACTOR, CHEST, GENERATOR, OTHER_CHEST, REFINERY } from "../test-support/baseContainerFixture.js";
import { PLAYER_ACTOR, resetBaseFixture, resetPlayerFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615 (one shared give core): the gaps an independent review found in the give-core
// characterization suite, closed with hand-derived literal expectations (each read from the current code,
// then confirmed on real PostgreSQL). Same fixtures as giveCoreCharacterization: CHEST is a 45-slot storage
// chest at BUILDING_ACTOR holding ScrapMetal 500 (slot 0), MagnetiteOre 200 (slot 1), ScrapMetal 400 (slot 2),
// 195 volume by the catalog.
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CHEST_INVENTORY = CHEST * 10;

function inDatabase(name, kind, run) {
  test(name, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_give_core_gaps", unavailableLabel: "the give-core gap tests" }, async (pool) => {
      await (kind === "player" ? resetPlayerFixture(pool) : resetBaseFixture(pool));
      await run(pool);
    });
  });
}

const chest = (pool, assignments) => pool.query(`update dune.inventories set ${assignments} where id = ${CHEST_INVENTORY}`);
const makeTyped = (pool) => pool.query(`update dune.placeables set building_type = 'C4OreContainer_Placeable' where id = ${CHEST}`);
const chestRows = async (pool) => (await snapshotRows(pool))
  .filter((row) => row.inventory_id === CHEST_INVENTORY)
  .map((row) => `${row.template_id}@${row.position_index}x${row.stack_size}${row.volume_override === null ? "" : `v${row.volume_override}`}${row["<run>"] ? ` run${row["<run>"]}` : ""}`);
const SEED_ROWS = ["ScrapMetal@0x500", "MagnetiteOre@1x200", "ScrapMetal@2x400"];

// ---------------------------------------------------------------------------------------------------
// Gap 1: on a type-restricted container the refusal comes before the slot and volume checks. A refused
// item gets the ok:true not-accepted outcome even when the container is full; an accepted item in the same
// full container throws the full error. Nothing is written either way.
const SPICE = { templateId: "SpiceSand", quantity: 5, itemVolume: 0.15 };
const COPPER = { templateId: "CopperBar", quantity: 5, itemVolume: 0.25 };
const TYPED_PATHS = [
  ["Storage give", (db, request) => giveItemToStorage(db, CHEST, request), "Spice Sand was not given: Spice Sand (SpiceSand) is not on the allowed-item list of this container. Nothing was changed.", "Storage is full by item slot count (3 of 3 slots used)."],
  ["base give", (db, request) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, request), "Spice Sand was not given: Spice Sand (SpiceSand) is not on the allowed-item list of Mineral Vault. Nothing was changed.", "Storage is full by item slot count (3 of 3 slots used)."],
  ["Storage fill", (db, request) => fillItemToStorage(db, REPO_ROOT, CHEST, request), "Spice Sand was not filled: Spice Sand (SpiceSand) is not on the allowed-item list of this container. Nothing was changed.", "Storage is full by item slot count (3 of 3 slots used)."],
  ["base fill", (db, request) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, request), "Spice Sand was not filled: Spice Sand (SpiceSand) is not on the allowed-item list of Mineral Vault. Nothing was changed.", "Storage is full by item slot count (3 of 3 slots used)."],
  // The add takes the item id and uses the catalog volume (CopperBar 0.25) when none is sent.
  ["add", (db, request) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: request.templateId, quantity: request.quantity }), "Spice Sand was not added: Spice Sand (SpiceSand) is not on the allowed-item list of Mineral Vault. Nothing was changed.", "This container is full: 3 of 3 slots are used. Delete an item to make room."]
];
const VOLUME_FULL = "Storage is full by volume (195.0/195.0 used, no room for even 1 unit of CopperBar)";

for (const [path, call, refusedMessage, slotsFullMessage] of TYPED_PATHS) {
  for (const [state, setup, fullMessage] of [
    ["full by slots", (pool) => chest(pool, "max_item_count = 3"), slotsFullMessage],
    ["full by volume", (pool) => chest(pool, "max_item_volume = 195"), VOLUME_FULL]
  ]) {
    inDatabase(`real PostgreSQL (gap 1): ${path} on a typed container ${state}: the refusal comes before the capacity check`, "base", async (pool) => {
      await makeTyped(pool);
      await setup(pool);
      const db = pgTransactionalDb(pool);
      const refused = await call(db, SPICE);
      assert.equal(refused.ok, true);
      assert.deepEqual(refused.skippedNotAccepted.map((entry) => entry.templateId), ["SpiceSand"]);
      assert.equal(refused.message, refusedMessage);
      if (path !== "add") assert.equal(refused.given, 0);
      assert.deepEqual(await chestRows(pool), SEED_ROWS, "a refused item writes nothing");
      await assert.rejects(() => call(db, COPPER), (error) => error.message === fullMessage);
      assert.deepEqual(await chestRows(pool), SEED_ROWS, "a full container writes nothing");
    });
  }
}

// ---------------------------------------------------------------------------------------------------
// Gap 2: the row lock comes first. A recorder over the real transaction labels the statements that
// matter and the order of the labelled ones is pinned exactly (capability probes and the building-type
// read are not labelled).
const LABELS = [
  ["share", /for share of p/],
  ["storageLock", /from dune\.inventories\s+where actor_id = \$1\s+order by id\s+limit 1\s+for update/],
  ["baseLock", /for update of inv/],
  ["playerLock", /where actor_id = \$1 and inventory_type = 0/],
  ["playerResolve", /from dune\.actors a\s+left join dune\.player_state/],
  ["count", /select count\(\*\)::int as count from dune\.items where inventory_id = \$1/],
  ["volume", /select template_id, stack_size(?:, volume_override)? from dune\.items where inventory_id = \$1/],
  ["positions", /^\s*select position_index from dune\.items where inventory_id = \$1\s*$/],
  ["maxPosition", /coalesce\(max\(position_index\), -1\)::int \+ 1/],
  ["rollPayload", /stats \? 'FAugmentItemStats'/],
  ["insert", /insert into dune\.items/]
];

function recording(pool) {
  const real = pgTransactionalDb(pool);
  const statements = [];
  const db = {
    query: real.query,
    transaction: (fn) => real.transaction((tx) => fn({
      query: (text, values) => {
        statements.push(String(text));
        return tx.query(text, values);
      }
    }))
  };
  const labelled = () => statements
    .map((text) => [LABELS.find(([, pattern]) => pattern.test(text))?.[0], text])
    .filter(([label]) => label);
  return { db, labelled };
}

const SCRAP_1200 = { templateId: "ScrapMetal", quantity: 1200, itemVolume: 0.15 };
const INSERTS_3 = ["insert", "insert", "insert"];
const LOCK_ORDER = [
  ["Storage give", "base", (db) => giveItemToStorage(db, CHEST, SCRAP_1200), ["share", "storageLock", "count", "volume", "positions", ...INSERTS_3]],
  ["Storage fill", "base", (db) => fillItemToStorage(db, REPO_ROOT, CHEST, SCRAP_1200), ["share", "storageLock", "count", "volume", "positions", ...INSERTS_3]],
  ["base give", "base", (db) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, SCRAP_1200), ["baseLock", "count", "volume", "positions", ...INSERTS_3]],
  ["base fill", "base", (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, SCRAP_1200), ["baseLock", "count", "volume", "positions", ...INSERTS_3]],
  ["batch give", "base", (db) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items: [SCRAP_1200] }), ["baseLock", "count", "volume", "positions", ...INSERTS_3]],
  // One row of 300 (under the 500 stack): max+1 = 3 is inside the grid, so no lowest-free read follows.
  ["add", "base", (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 300 }), ["baseLock", "count", "volume", "positions", "insert"]],
  // The player give has no volume read.
  ["player give", "player", (db) => giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "ScrapMetal", quantity: 1200 }), ["playerResolve", "playerLock", "count", "positions", ...INSERTS_3]]
];

for (const [path, kind, call, expected] of LOCK_ORDER) {
  inDatabase(`real PostgreSQL (gap 2): the ${path} takes its row lock before the count, volume and position reads (statement order pinned)`, kind, async (pool) => {
    if (kind === "base") await chest(pool, "max_item_volume = 1000");
    const { db, labelled } = recording(pool);
    const result = await call(db);
    assert.equal(result.ok, true);
    const order = labelled();
    assert.deepEqual(order.map(([label]) => label), expected);
    for (const [label, text] of order) {
      if (label === "storageLock" || label === "playerLock") assert.match(text, /for update\s*$/, `${label} locks the inventory row`);
      if (label === "baseLock") assert.match(text, /for update of inv\s*$/);
      if (label === "share") assert.match(text, /for share of p\s*$/);
    }
  });
}

// ---------------------------------------------------------------------------------------------------
// Gap 3: the add's one insert, failing right after it ran, leaves nothing behind.
inDatabase("real PostgreSQL (gap 3): a failure right after the add's insert rolls the add back completely", "base", async (pool) => {
  const real = pgTransactionalDb(pool);
  let fired = false;
  const db = {
    query: real.query,
    transaction: (fn) => real.transaction((tx) => fn({
      query: async (text, values) => {
        const result = await tx.query(text, values);
        if (/insert into dune\.items/.test(String(text))) {
          fired = true;
          throw new Error("injected failure after the add's insert");
        }
        return result;
      }
    }))
  };
  const before = await snapshotRows(pool);
  await assert.rejects(() => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "CopperBar", quantity: 5 }), /injected failure after the add's insert/);
  assert.equal(fired, true);
  assert.deepEqual(await snapshotRows(pool), before);
  const { rows } = await pool.query("select count(*)::int as n from dune.items where template_id = 'CopperBar'");
  assert.equal(rows[0].n, 0, "no row of the failed add remains");
});

// ---------------------------------------------------------------------------------------------------
// Gap 4: the error metadata a route sees. Errors raised inside the transaction pass through
// transactionError (src/db.js), which keeps the message, a string code and a 4xx statusCode only; input
// validation (intParam) and the batch size check throw before any transaction, unwrapped. A typed-container
// refusal never throws on any path (gap 1).
const ERRORS = [
  ["Storage-tab ownership refusal", "base", null, (db) => giveItemToStorage(db, GENERATOR, SCRAP_1200),
    { message: "Select a Storage container at a base or a vehicle. Nothing was written.", code: undefined, statusCode: undefined }],
  ["base container not found", "base", null, (db) => giveItemToBaseContainer(db, BUILDING_ACTOR, OTHER_CHEST, SCRAP_1200),
    { message: "That container was not found at the selected base.", code: undefined, statusCode: undefined }],
  ["group not storage", "base", null, (db) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, REFINERY, SCRAP_1200),
    { message: "Items can only be filled into Storage containers. Crafting and Refining contents are read-only to protect active jobs.", code: undefined, statusCode: undefined }],
  ["add slot full", "base", (pool) => chest(pool, "max_item_count = 3"), (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 5 }),
    { message: "This container is full: 3 of 3 slots are used. Delete an item to make room.", code: undefined, statusCode: undefined }],
  ["give full by volume", "base", (pool) => chest(pool, "max_item_volume = 195"), (db) => giveItemToStorage(db, CHEST, { templateId: "ScrapMetal", quantity: 1, itemVolume: 0.15 }),
    { message: "Storage is full by volume (195.0/195.0 used, no room for even 1 unit of ScrapMetal)", code: undefined, statusCode: undefined }],
  ["fill to capacity with no volume left", "base", (pool) => chest(pool, "max_item_volume = 195"), (db) => fillItemToStorage(db, REPO_ROOT, CHEST, { templateId: "ScrapMetal", quantity: 0, itemVolume: 0.15 }),
    { message: "Container is full (no volume remaining)", code: undefined, statusCode: undefined }],
  ["container grade 6", "base", null, (db) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, { templateId: "AtreLMG1", quantity: 1, quality: 6 }),
    { message: "Invalid grade", code: undefined, statusCode: undefined }],
  ["add quantity 0", "base", null, (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 0 }),
    { message: "Invalid quantity", code: undefined, statusCode: undefined }],
  ["batch of 51 items", "base", null, (db) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items: Array.from({ length: 51 }, () => ({ templateId: "ScrapMetal", quantity: 1 })) }),
    { message: "Cannot give more than 50 distinct items in a single batch", code: undefined, statusCode: undefined }],
  ["player not found", "player", null, (db) => giveItemToPlayer(db, 999999, { templateId: "ScrapMetal", quantity: 5 }),
    { message: "Player not found", code: undefined, statusCode: 404 }],
  ["player grade 6", "player", null, (db) => giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "AtreLMG1", quantity: 1, quality: 6 }),
    { message: "Invalid grade", code: undefined, statusCode: undefined }]
];

for (const [label, kind, setup, call, expected] of ERRORS) {
  inDatabase(`real PostgreSQL (gap 4): error metadata of a refusal: ${label}`, kind, async (pool) => {
    if (setup) await setup(pool);
    const before = await snapshotRows(pool);
    let caught = null;
    try {
      await call(pgTransactionalDb(pool));
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, "the call must throw");
    assert.deepEqual({ message: caught.message, code: caught.code, statusCode: caught.statusCode }, expected);
    assert.deepEqual(await snapshotRows(pool), before);
  });
}

// ---------------------------------------------------------------------------------------------------
// Gap 5: a volume clamp together with a slot or row clamp. Derived from the code: the volume clamp cuts the
// quantity first (clampReason "volume"), then planStackRows cuts it again and its reason replaces "volume";
// a fill to capacity reports a slot cut as no clamp at all.
const CLAMP_PATHS = [
  ["Storage give", (db, request) => giveItemToStorage(db, CHEST, request), "given to the storage container", "high"],
  ["base give", (db, request) => giveItemToBaseContainer(db, BUILDING_ACTOR, CHEST, request), "given to the container", "high"],
  ["Storage fill", (db, request) => fillItemToStorage(db, REPO_ROOT, CHEST, request), "filled into the storage container", "low"],
  ["base fill", (db, request) => fillItemToBaseContainer(db, REPO_ROOT, BUILDING_ACTOR, CHEST, request), "filled into the container", "low"]
];

for (const [path, call, verb, direction] of CLAMP_PATHS) {
  // 495 volume, 195 used: 300 left = 2000 ScrapMetal, cut from 3000 by volume; 5 slots, 3 used: two stacks
  // of 500 = 1000, cut again by slots.
  inDatabase(`real PostgreSQL (gap 5): ${path}: a volume clamp then a slot clamp reports the slots`, "base", async (pool) => {
    await chest(pool, "max_item_count = 5, max_item_volume = 495");
    const result = await call(pgTransactionalDb(pool), { templateId: "ScrapMetal", quantity: 3000, itemVolume: 0.15 });
    assert.equal(result.clamped, true);
    assert.equal(result.clampReason, "slots");
    assert.equal(result.requested, 3000);
    assert.equal(result.given, 1000);
    assert.equal(result.stacks, 2);
    assert.equal(result.message, `Only 1000 of the requested 3000 x ScrapMetal fit the container's remaining item slots and was ${verb} in 2 stacks.`);
    assert.deepEqual(result.insertedStacks.map((row) => row.position_index), direction === "high" ? ["4", "3"] : ["3", "4"]);
    assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@3x500v0.15", "ScrapMetal@4x500v0.15"]);
  });

  // No slot limit, 90195 volume: 90000 left = 600000 ScrapMetal, cut from 1000000 by volume, then cut to
  // 1000 stacks of 500 by the per-operation row limit; rows go to max+1 = 3 onwards.
  inDatabase(`real PostgreSQL (gap 5): ${path}: a volume clamp then the row limit reports stack-rows`, "base", async (pool) => {
    await chest(pool, "max_item_count = 0, max_item_volume = 90195");
    const result = await call(pgTransactionalDb(pool), { templateId: "ScrapMetal", quantity: 1000000, itemVolume: 0.15 });
    assert.equal(result.clamped, true);
    assert.equal(result.clampReason, "stack-rows");
    assert.equal(result.requested, 1000000);
    assert.equal(result.given, 500000);
    assert.equal(result.stacks, 1000);
    assert.equal(result.message, `ScrapMetal x500000 was ${verb} in 1000 stacks -- stopped at the 1000-stack per-operation limit of the requested 1000000; the container has room, repeat the action to add more.`);
    assert.equal(result.insertedStacks[0].position_index, "3");
    assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@3x500v0.15 run1000"]);
  });

  // 240 volume: 45 left = 300 ScrapMetal; one stack fits the two free slots, so the reason stays volume.
  inDatabase(`real PostgreSQL (gap 5): ${path}: a volume clamp the slots do not cut further stays a volume clamp`, "base", async (pool) => {
    await chest(pool, "max_item_count = 5, max_item_volume = 240");
    const result = await call(pgTransactionalDb(pool), { templateId: "ScrapMetal", quantity: 3000, itemVolume: 0.15 });
    assert.equal(result.clamped, true);
    assert.equal(result.clampReason, "volume");
    assert.equal(result.given, 300);
    assert.equal(result.message, `Only 300 of the requested 3000 x ScrapMetal fit the container's remaining volume and was ${verb}.`);
    assert.deepEqual(await chestRows(pool), [...SEED_ROWS, `ScrapMetal@${direction === "high" ? 4 : 3}x300v0.15`]);
  });
}

for (const [path, call, verb] of CLAMP_PATHS.filter(([path]) => path.endsWith("fill"))) {
  // To capacity: 2000 fit by volume, the two free slots take 1000; a fill to capacity bounded by the real
  // slots is "as much as fit", not a clamp, and has no requested quantity.
  inDatabase(`real PostgreSQL (gap 5): ${path} to capacity bounded by volume and then slots is not a clamp`, "base", async (pool) => {
    await chest(pool, "max_item_count = 5, max_item_volume = 495");
    const result = await call(pgTransactionalDb(pool), { templateId: "ScrapMetal", quantity: 0, itemVolume: 0.15 });
    assert.equal(result.clamped, false);
    assert.equal(result.clampReason, null);
    assert.equal(result.requested, null);
    assert.equal(result.given, 1000);
    assert.equal(result.message, `ScrapMetal x1000 was ${verb} in 2 stacks.`);
    assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@3x500v0.15", "ScrapMetal@4x500v0.15"]);
  });
}
