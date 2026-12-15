import test from "node:test";
import assert from "node:assert/strict";
import {
  addBaseContainerItem,
  giveItemToPlayer,
  giveMultipleItemsToBaseContainer
} from "../src/duneDb.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";
import { BUILDING_ACTOR, CHEST } from "../test-support/baseContainerFixture.js";
import { PLAYER_ACTOR, resetBaseFixture, resetPlayerFixture, snapshotRows } from "../test-support/giveCoreGolden.js";

// Fork issue #1615, phase 2a (tests only): the gaps that had to be closed before the batch, add and
// player paths are refactored onto the shared helpers. Nothing here changes a source line. The older
// files (giveCoreCharacterization*, giveCoreGaps, giveCoreArithmetic) are left byte for byte as they are.
//
// Expectations are derived by hand from duneDb.js and then confirmed on real PostgreSQL. Fixtures as in
// giveCoreGaps: CHEST is a 45-slot storage chest at BUILDING_ACTOR holding ScrapMetal 500 (slot 0),
// MagnetiteOre 200 (slot 1) and ScrapMetal 400 (slot 2), 195 volume by the catalog.
const CHEST_INVENTORY = CHEST * 10;

function inDatabase(name, kind, run) {
  test(name, async (t) => {
    await withIsolatedDatabase(t, { namePrefix: "dune_give_core_2a", unavailableLabel: "the give-core phase 2a tests" }, async (pool) => {
      await (kind === "player" ? resetPlayerFixture(pool) : resetBaseFixture(pool));
      await run(pool);
    });
  });
}

const chest = (pool, assignments) => pool.query(`update dune.inventories set ${assignments} where id = ${CHEST_INVENTORY}`);
const makeTyped = (pool) => pool.query(`update dune.placeables set building_type = 'C4OreContainer_Placeable' where id = ${CHEST}`);
const takeTopSlot = (pool) => pool.query(`insert into dune.items (inventory_id, template_id, stack_size, position_index, stats)
  values (${CHEST_INVENTORY}, 'ScrapMetal', 1, 44, '{}'::jsonb)`);
const STACK_STATS = { FItemStackAndDurabilityStats: [[], { DecayedMaxDurability: 0 }] };
const fullRows = async (pool) => (await snapshotRows(pool))
  .filter((row) => row.inventory_id === CHEST_INVENTORY && row.template_id === "ScrapMetal" && row.position_index > 2)
  .map((row) => [row.position_index, row.stack_size, row.quality_level, row.stats]);
const chestRows = async (pool) => (await snapshotRows(pool))
  .filter((row) => row.inventory_id === CHEST_INVENTORY)
  .map((row) => `${row.template_id}@${row.position_index}x${row.stack_size}${row.volume_override === null ? "" : `v${row.volume_override}`}${row["<run>"] ? ` run${row["<run>"]}` : ""}`);
const SEED_ROWS = ["ScrapMetal@0x500", "MagnetiteOre@1x200", "ScrapMetal@2x400"];

const SCRAP = (quantity) => ({ templateId: "ScrapMetal", quantity, itemVolume: 0.15 });
const COPPER = (quantity) => ({ templateId: "CopperBar", quantity, itemVolume: 0.25 });
const AUGMENT = { templateId: "T6_Augment_Acuracy1", quantity: 1, quality: 3, itemVolume: 0.5 };
const batch = (db, items) => giveMultipleItemsToBaseContainer(db, BUILDING_ACTOR, CHEST, { items });

// ---------------------------------------------------------------------------------------------------
// Statement order (gaps 1, 2, 3, 6, 7). A recorder over the real transaction labels the statements that
// matter; the order of the labelled ones is pinned exactly. The labels are those of giveCoreGaps plus
// "keystones" (the player's augment slot unlock).
const LABELS = [
  ["baseLock", /for update of inv/],
  ["playerLock", /where actor_id = \$1 and inventory_type = 0[\s\S]*for update/],
  ["playerResolve", /from dune\.actors a\s+left join dune\.player_state/],
  ["count", /select count\(\*\)::int as count from dune\.items where inventory_id = \$1/],
  ["volume", /select template_id, stack_size, (?:volume_override|null::real as volume_override) from dune\.items where inventory_id = \$1/],
  ["positions", /^\s*select position_index from dune\.items where inventory_id = \$1\s*$/],
  ["maxPosition", /coalesce\(max\(position_index\), -1\)::int \+ 1/],
  ["rollPayload", /stats \? 'FAugmentItemStats'/],
  ["keystones", /insert into dune\.purchased_specialization_keystones/],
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
  const labelled = () => statements.map((text) => LABELS.find(([, pattern]) => pattern.test(text))?.[0]).filter(Boolean);
  return { db, labelled, statements };
}

const CAPPED = "max_item_count = 10, max_item_volume = 1000";
const UNCAPPED = "max_item_count = 0, max_item_volume = 0";

const BATCH_ORDER = [
  // Gap 1: the positions read comes BEFORE the roll load of an augmented item; the roll load sits inside
  // the item loop, right before that item's insert.
  ["batch with a standalone augment on a slot- and volume-capped chest", CAPPED, [AUGMENT], ["baseLock", "count", "volume", "positions", "rollPayload", "insert"]],
  // Gap 2: one positions read for the whole batch, however many items follow.
  ["batch of two items on a slot- and volume-capped chest", CAPPED, [SCRAP(25), COPPER(10)], ["baseLock", "count", "volume", "positions", "insert", "insert"]],
  // Gap 2: an uncapped chest reads the highest slot instead, and has no volume or positions read.
  ["batch of two items on an uncapped chest", UNCAPPED, [SCRAP(25), COPPER(10)], ["baseLock", "count", "maxPosition", "insert", "insert"]]
];

for (const [label, assignments, items, expected] of BATCH_ORDER) {
  inDatabase(`real PostgreSQL (2a gaps 1-2): ${label}: statement order pinned`, "base", async (pool) => {
    await chest(pool, assignments);
    const { db, labelled } = recording(pool);
    const result = await batch(db, items);
    assert.equal(result.ok, true);
    assert.deepEqual(labelled(), expected);
  });
}

// Gap 3: every item refused by a typed container. The up-front reads still run (the typed check is inside the
// loop, after them), and no insert follows; the batch answers ok with every item named as not accepted.
inDatabase("real PostgreSQL (2a gap 3): a batch whose items a typed container all refuses still runs the up-front reads and writes nothing", "base", async (pool) => {
  await makeTyped(pool);
  await chest(pool, CAPPED);
  const before = await snapshotRows(pool);
  const { db, labelled, statements } = recording(pool);
  const result = await batch(db, [{ templateId: "SpiceSand", quantity: 5, itemVolume: 0.15 }, { templateId: "SpiceResidue", quantity: 3, itemVolume: 0.08 }]);
  assert.equal(result.ok, true);
  assert.deepEqual(labelled(), ["baseLock", "count", "volume", "positions"]);
  assert.deepEqual(result.skippedNotAccepted.map((entry) => entry.templateId), ["SpiceSand", "SpiceResidue"]);
  assert.deepEqual(result.results.map((entry) => [entry.given, entry.attempted, entry.notAccepted]), [[0, false, true], [0, false, true]]);
  assert.deepEqual(await snapshotRows(pool), before, "a refused batch writes nothing");
  assert.deepEqual(statements.filter((text) => /^\s*(insert|update|delete)\b/i.test(text)), [], "no write statement of any kind ran");
});

// Gap 7: the add. One row; the volume read runs when the chest has a volume cap, then the highest-slot read.
inDatabase("real PostgreSQL (2a gap 7): the add of a standalone augment loads its roll after the slot read and before the insert", "base", async (pool) => {
  await chest(pool, "max_item_volume = 1000");
  const { db, labelled } = recording(pool);
  const result = await addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: AUGMENT.templateId, quantity: 1, quality: 3 });
  assert.equal(result.ok, true);
  assert.deepEqual(labelled(), ["baseLock", "count", "volume", "maxPosition", "rollPayload", "insert"]);
});

inDatabase("real PostgreSQL (2a gap 7): the add reads the occupied slots after the highest slot when max+1 would leave the grid", "base", async (pool) => {
  await chest(pool, "max_item_volume = 1000");
  await takeTopSlot(pool);
  const { db, labelled } = recording(pool);
  const result = await addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 5 });
  assert.equal(result.ok, true);
  assert.deepEqual(labelled(), ["baseLock", "count", "volume", "maxPosition", "positions", "insert"]);
  assert.equal(result.added.positionIndex, 3, "the lowest free slot");
});

// Gap 6: the player give of a pre-augmented item. The augment slot keystones are written after the roll load
// and before the insert. The player fixture has no keystone tables, so they are created here (the same
// two tables the unlock writes to).
inDatabase("real PostgreSQL (2a gap 6): the player give of a pre-augmented item: resolve, lock, count, positions, roll, keystones, insert", "player", async (pool) => {
  await pool.query(`
    create table dune.specialization_keystones_map (id bigint primary key);
    create table dune.purchased_specialization_keystones (player_id bigint not null, keystone_id bigint not null, primary key (player_id, keystone_id));`);
  await pool.query("insert into dune.specialization_keystones_map select generate_series(1, 5000)");
  const { db, labelled } = recording(pool);
  const result = await giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "UniqueSword_05", quantity: 1, quality: 0, augments: ["T6_Augment_Melee1"], augmentQuality: 4 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.slotUnlocks, { supported: true, insertedRows: 3, keystoneIds: [44, 45, 46] });
  const { rows: unlocked } = await pool.query("select player_id::text as player_id, keystone_id::text as keystone_id from dune.purchased_specialization_keystones order by keystone_id");
  assert.deepEqual(unlocked, [44, 45, 46].map((id) => ({ player_id: "55", keystone_id: String(id) })));
  assert.deepEqual(labelled(), ["playerResolve", "playerLock", "count", "positions", "rollPayload", "keystones", "insert"]);
});

// ---------------------------------------------------------------------------------------------------
// Gap 4: two batch scenarios of the single paths' gap 5: the item entry, the result envelope and every row
// of the chest including grade and stats.
inDatabase("real PostgreSQL (2a gap 4): batch with the top slot taken claims the highest free slots below it", "base", async (pool) => {
  await takeTopSlot(pool);
  const result = await batch(pgTransactionalDb(pool), [SCRAP(1200)]);
  const [entry] = result.results;
  assert.equal(entry.given, 1200);
  assert.equal(entry.clamped, false);
  assert.equal(entry.clampReason, null);
  assert.equal(entry.stacks, 3);
  assert.deepEqual(entry.insertedStacks.map((row) => row.position_index), ["43", "42", "41"]);
  assert.deepEqual([entry.templateId, entry.requested, entry.attempted, entry.gradeIgnored, entry.augments], ["ScrapMetal", 1200, true, undefined, undefined]);
  assert.equal(entry.inserted, entry.insertedStacks[0]);
  assert.equal(result.skippedNotAccepted, undefined);
  assert.deepEqual([result.ok, result.placeableId, result.inventoryId], [true, String(CHEST), String(CHEST_INVENTORY)]);
  assert.deepEqual(await fullRows(pool), [[41, 200, 0, STACK_STATS], [42, 500, 0, STACK_STATS], [43, 500, 0, STACK_STATS], [44, 1, 0, {}]]);
  assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@41x200v0.15", "ScrapMetal@42x500v0.15", "ScrapMetal@43x500v0.15", "ScrapMetal@44x1"]);
});

// 495 volume, 195 used: 300 left = 2000 ScrapMetal (cut from 3000 by volume); 5 slots, 3 used: two stacks of
// 500 = 1000 (cut again by slots, which replaces the reason). The next item is not tried.
inDatabase("real PostgreSQL (2a gap 4): batch with a volume clamp then a slot clamp reports the slots and stops", "base", async (pool) => {
  await chest(pool, "max_item_count = 5, max_item_volume = 495");
  const result = await batch(pgTransactionalDb(pool), [SCRAP(3000), SCRAP(5)]);
  const [first, second] = result.results;
  assert.equal(first.clamped, true);
  assert.equal(first.clampReason, "slots");
  assert.equal(first.requested, 3000);
  assert.equal(first.given, 1000);
  assert.equal(first.stacks, 2);
  assert.deepEqual(first.insertedStacks.map((row) => row.position_index), ["4", "3"]);
  assert.deepEqual({ given: second.given, clamped: second.clamped, attempted: second.attempted, reason: second.reason },
    { given: 0, clamped: true, attempted: false, reason: "Batch stopped after an earlier item did not fully fit." });
  assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@3x500v0.15", "ScrapMetal@4x500v0.15"]);
});

// 240 volume: 45 left = 300 ScrapMetal, cut from 3000 by volume alone (the free slots would allow more); one
// stack fits, the reason stays volume, and the next item is not tried.
inDatabase("real PostgreSQL (2a gap 4): batch with a volume clamp the slots do not cut further reports volume and stops", "base", async (pool) => {
  await chest(pool, "max_item_count = 5, max_item_volume = 240");
  const result = await batch(pgTransactionalDb(pool), [SCRAP(3000), SCRAP(5)]);
  const [first, second] = result.results;
  assert.deepEqual([first.clamped, first.clampReason, first.requested, first.given, first.stacks], [true, "volume", 3000, 300, 1]);
  assert.deepEqual([second.given, second.attempted, second.clamped], [0, false, true]);
  assert.deepEqual(await chestRows(pool), [...SEED_ROWS, "ScrapMetal@4x300v0.15"]);
});

// ---------------------------------------------------------------------------------------------------
// Gap 5: a failure at the slot read aborts the call before any write: the error is not swallowed (no fall-back to a
// guessed slot), nothing is written, and the row lock is released (the control call succeeds). Rollback after a
// write is covered by giveCoreCharacterizationFailures (the batch's later roll-payload and second-item insert cases).
const POINTS = {
  positions: /^\s*select position_index from dune\.items where inventory_id = \$1\s*$/,
  maxPosition: /coalesce\(max\(position_index\), -1\)::int \+ 1/
};

function injecting(pool, pattern) {
  const real = pgTransactionalDb(pool);
  const state = { fired: false };
  const db = {
    query: real.query,
    transaction: (fn) => real.transaction((tx) => fn({
      query: async (text, values) => {
        const result = await tx.query(text, values);
        if (pattern.test(String(text))) {
          state.fired = true;
          throw new Error("injected failure at the slot read");
        }
        return result;
      }
    }))
  };
  return { db, state };
}

const SLOT_READ_FAILURES = [
  ["batch give (occupied slots read)", "base", async (pool) => chest(pool, CAPPED), "positions", (db) => batch(db, [SCRAP(1200)])],
  ["batch give (highest slot read, uncapped chest)", "base", async (pool) => chest(pool, UNCAPPED), "maxPosition", (db) => batch(db, [SCRAP(1200)])],
  ["add (highest slot read)", "base", null, "maxPosition", (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 300 })],
  ["add (occupied slots read after the highest slot)", "base", takeTopSlot, "positions", (db) => addBaseContainerItem(db, BUILDING_ACTOR, CHEST, { itemId: "ScrapMetal", quantity: 5 })],
  ["player give (occupied slots read)", "player", null, "positions", (db) => giveItemToPlayer(db, PLAYER_ACTOR, { templateId: "ScrapMetal", quantity: 1200 })]
];

for (const [label, kind, setup, point, call] of SLOT_READ_FAILURES) {
  inDatabase(`real PostgreSQL (2a gap 5): a failure at the slot read aborts the ${label} before any write`, kind, async (pool) => {
    if (setup) await setup(pool);
    const before = await snapshotRows(pool);
    const { db, state } = injecting(pool, POINTS[point]);
    await assert.rejects(() => call(db), /injected failure at the slot read/);
    assert.equal(state.fired, true, `the injection at ${point} was reached`);
    assert.deepEqual(await snapshotRows(pool), before, "every row is exactly as before");
    const control = await call(pgTransactionalDb(pool));
    assert.equal(control.ok, true);
    assert.notDeepEqual(await snapshotRows(pool), before, "the uninjected control call writes rows");
  });
}
