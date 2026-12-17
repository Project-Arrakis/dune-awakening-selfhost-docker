// The Care Package and the shared capacity decision (fork issue #1739).
//
// A plain Care Package item is sent to the game as a live command. Before #1739 that path never asked whether the player's
// backpack had room, so it could send what every other give route refuses. It now asks the same question the single give and
// the list give ask (the shared backpack capacity check) before each live item, and an item that does not fit is a failed item
// of the package: its own { ok: false, item, error } entry, the rest of the package still runs, and the history says which
// item failed. These tests inject the capacity check; the real check on PostgreSQL is in giveCareAddonCapacity.integration.test.js.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { grantCarePackage, saveCarePackageConfig } from "../src/carePackage.js";

function tempConfig() {
  const repoRoot = mkdtempSync(join(tmpdir(), "care-package-capacity-"));
  return { repoRoot, generatedDir: resolve(repoRoot, "runtime/generated"), mockMode: true };
}

function writeCatalog(config) {
  mkdirSync(resolve(config.repoRoot, "runtime/data"), { recursive: true });
  writeFileSync(resolve(config.repoRoot, "runtime/data/admin-items.json"), JSON.stringify([
    { id: "PlantFiber_1", name: "Plant Fiber", category: "materials" },
    { id: "CupWater_1", name: "Cup of Water", category: "consumables" },
    { id: "ArmorPiercingAugment", name: "Armor Piercing Augment", category: "augments", source: "Items" }
  ]));
}

const KIT = {
  enabled: true,
  activeKitId: "kit",
  kits: [{ id: "kit", name: "Kit", xp: 0, items: [
    { itemId: "PlantFiber_1", itemName: "Plant Fiber", quantity: 10, quality: 0 },
    { itemId: "CupWater_1", itemName: "Cup of Water", quantity: 4, quality: 0 },
    { itemId: "PlantFiber_1", itemName: "Plant Fiber", quantity: 3, quality: 0 }
  ] }]
};

const FULL = "Not enough backpack slots: the grant needs 1 and the backpack has 0 free.";

async function run(t, checkPlayerCapacity, body = {}) {
  const config = tempConfig();
  t.after(() => rmSync(config.repoRoot, { recursive: true, force: true }));
  writeCatalog(config);
  saveCarePackageConfig(config, KIT);
  const result = await grantCarePackage(config, "Player#1", { confirmation: "GRANT CARE PACKAGE", kitId: "kit", actorId: 101, ...body }, { checkPlayerCapacity });
  return result;
}

test("a plain item that does not fit the backpack is a failed item and is never sent to the game", async (t) => {
  const asked = [];
  const result = await run(t, async (actorId, items) => { asked.push({ actorId, items }); throw new Error(FULL); });
  const items = result.results.filter((entry) => entry.item || entry.operation === "adminGiveItemId");
  assert.equal(items.length, 3);
  for (const entry of items) {
    assert.equal(entry.ok, false);
    assert.equal(entry.error, FULL);
    assert.equal(entry.stdout, undefined, "nothing was sent to the game");
  }
  assert.equal(result.ok, false);
  assert.match(result.summary, /Plant Fiber x10 failed: Not enough backpack slots/);
  assert.equal(asked.length, 3, "one check per live item");
  assert.deepEqual(asked[0], { actorId: 101, items: [{ templateId: "PlantFiber_1", quantity: 10 }] });
  assert.deepEqual(asked[1].items, [{ templateId: "CupWater_1", quantity: 4 }]);
});

test("a package where only one item does not fit gives partial results: the others are still sent", async (t) => {
  const asked = [];
  const result = await run(t, async (_actorId, items) => { asked.push(items); if (items.at(-1).templateId === "CupWater_1") throw new Error(FULL); });
  // Each live item is checked together with the live items already accepted in this package (the game has not written them yet);
  // a refused item is not counted.
  assert.deepEqual(asked.map((items) => items.map((item) => `${item.templateId}x${item.quantity}`)),
    [["PlantFiber_1x10"], ["PlantFiber_1x10", "CupWater_1x4"], ["PlantFiber_1x10", "PlantFiber_1x3"]]);
  const entries = result.results.filter((entry) => entry.item?.itemId || entry.item?.itemName);
  assert.deepEqual(entries.map((entry) => entry.ok), [true, false, true]);
  assert.equal(entries[0].operation, "adminGiveItemId");
  assert.match(entries[0].stdout, /mock package item grant/);
  assert.equal(entries[1].error, FULL);
  assert.equal(result.status, "partial_failed");
  assert.match(result.summary, /2 succeeded, 1 failed/);
  assert.match(result.summary, /Cup of Water x4 failed: Not enough backpack slots/);
});

test("a package that fits is unchanged: every item sent, status granted", async (t) => {
  const result = await run(t, async () => {});
  const entries = result.results.filter((entry) => entry.operation === "adminGiveItemId");
  assert.equal(entries.length, 3);
  assert.ok(entries.every((entry) => entry.ok && /mock package item grant/.test(entry.stdout)));
  assert.equal(result.status, "granted");
});

test("a player without a database actor id is not checked (nothing to look up) and the package behaves as before", async (t) => {
  let asked = 0;
  const result = await run(t, async () => { asked += 1; throw new Error(FULL); }, { actorId: undefined });
  assert.equal(asked, 0);
  assert.equal(result.status, "granted");
});

test("an item that needs a database grant keeps its own capacity check and does not use the live one", async (t) => {
  const config = tempConfig();
  t.after(() => rmSync(config.repoRoot, { recursive: true, force: true }));
  writeCatalog(config);
  saveCarePackageConfig(config, { enabled: true, activeKitId: "k", kits: [{ id: "k", name: "K", xp: 0, items: [{ itemId: "ArmorPiercingAugment", itemName: "Armor Piercing Augment", quantity: 1 }] }] });
  let live = 0;
  const result = await grantCarePackage(config, "Player#1", { confirmation: "GRANT CARE PACKAGE", kitId: "k", actorId: 101 },
    { db: {}, checkPlayerCapacity: async () => { live += 1; } });
  assert.equal(live, 0, "the database path checks inside giveItemToPlayer");
  assert.equal(result.results.find((entry) => entry.operation === "dbGiveItemToPlayer")?.ok, true);
});
