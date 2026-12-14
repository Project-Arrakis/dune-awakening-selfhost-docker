import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adminItemMetadata, itemMaxDurability } from "../src/duneDb.js";

// Fork issue #1634: a new item's durability comes from the game's item table
// (runtime/data/item-durability.json), not from a guess on its name.
const file = JSON.parse(readFileSync(new URL("../../../runtime/data/item-durability.json", import.meta.url), "utf8"));
const durable = new Set(file.durable);

test("the durability file lists ids, sorted, once each, and names its build", () => {
  assert.match(file.build, /^\d+\.\d+\.\d+/);
  assert.ok(file.durable.length > 1000);
  assert.deepEqual(file.durable, [...new Set(file.durable)].sort());
});

test("whole catalog categories follow the game's table: gear has durability, resources and schematics have none", () => {
  const byCategory = new Map();
  for (const [id, meta] of adminItemMetadata()) {
    const bucket = byCategory.get(meta.category) || { with: 0, without: 0 };
    bucket[durable.has(id) ? "with" : "without"] += 1;
    byCategory.set(meta.category, bucket);
  }
  for (const category of ["clothing", "vehicles"]) assert.equal(byCategory.get(category).without, 0, category);
  for (const category of ["resources", "schematics", "contracts", "buildings"]) assert.equal(byCategory.get(category).with, 0, category);
});

test("itemMaxDurability: 100 for a listed id, 0 for a catalog id that is not listed", () => {
  assert.equal(itemMaxDurability("AtreLMG1"), 100);
  assert.equal(itemMaxDurability("BuggyBoost_0"), 100);
  assert.equal(itemMaxDurability("ScrapMetal"), 0);
  assert.equal(itemMaxDurability("BasicBuildingTool"), 0);
  assert.equal(itemMaxDurability("T6_Augment_Acuracy1"), 0);
});

test("itemMaxDurability: an id the catalog does not know keeps the old guess (weapons and clothing by name)", () => {
  assert.equal(itemMaxDurability("Nonexistent_Resource_Thing"), 0);
  assert.equal(itemMaxDurability(""), 0);
});
