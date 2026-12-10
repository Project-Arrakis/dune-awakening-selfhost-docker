import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadRefiningRecipes, validateRefiningRecipes } from "../src/refiningRecipes.js";
import { listCatalogItems } from "../src/adminCatalog.js";
import { ROUTE_ACTIONS } from "../src/actions.js";

const REAL_REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function good() {
  return {
    source: "test",
    refined: ["CopperBar"],
    recipes: [{ recipe: "CopperRecipe", station: "LargeOreRefinery", seconds: 3, water: 0, inputs: { AzuriteOre: 2 }, outputs: { CopperBar: 1 } }]
  };
}

test("the shipped refining file passes its own checks and has the shape the route promises", () => {
  const answer = loadRefiningRecipes(REAL_REPO_ROOT);
  assert.ok(answer.recipes.length > 0 && answer.refined.length > 0);
  for (const row of answer.recipes) {
    assert.deepEqual(Object.keys(row).filter((key) => !["waterOut"].includes(key)), ["recipe", "station", "seconds", "water", "inputs", "outputs"]);
    assert.match(row.station, /Refinery$/, `${row.recipe} is not a refinery recipe`);
  }
  // A recipe whose numbers are checked by hand against the game data.
  const copper = answer.recipes.find((row) => row.recipe === "LargeCopperBar_Recipe");
  assert.deepEqual(copper, { recipe: "LargeCopperBar_Recipe", station: "LargeOreRefinery", seconds: 3, water: 0, inputs: { AzuriteOre: 2 }, outputs: { CopperBar: 1 } });
  assert.deepEqual(answer.refined, [...answer.refined].sort(), "refined is sorted");
  const keys = answer.recipes.map((row) => `${row.station}/${row.recipe}`);
  assert.deepEqual(keys, [...keys].sort(), "recipes are sorted by station, then recipe");
});

test("the loader returns the same object until the file changes", () => {
  assert.equal(loadRefiningRecipes(REAL_REPO_ROOT), loadRefiningRecipes(REAL_REPO_ROOT));
});

test("a missing file is an error, not an empty answer", () => {
  const root = mkdtempSync(join(tmpdir(), "refining-missing-"));
  assert.throws(() => loadRefiningRecipes(root), /ENOENT/);
});

test("a file that fails its checks is refused whole", () => {
  const root = mkdtempSync(join(tmpdir(), "refining-bad-"));
  mkdirSync(join(root, "runtime/data"), { recursive: true });
  writeFileSync(join(root, "runtime/data/refining-recipes.json"), JSON.stringify({ refined: ["X"], recipes: [] }));
  assert.throws(() => loadRefiningRecipes(root), /recipes must be a non-empty list/);
});

test("the validator accepts a good file and keeps waterOut only when present", () => {
  assert.deepEqual(validateRefiningRecipes(good()).recipes[0].water, 0);
  const withWater = good();
  withWater.recipes[0].waterOut = 25;
  assert.equal(validateRefiningRecipes(withWater).recipes[0].waterOut, 25);
  // A recipe that only returns water has no output item.
  const waterOnly = good();
  waterOnly.recipes.push({ recipe: "WaterRecipe", station: "IceRefinery", seconds: 1, water: 0, inputs: { GlacialIce: 1 }, outputs: {}, waterOut: 25 });
  assert.deepEqual(validateRefiningRecipes(waterOnly).recipes[1].outputs, {});
  assert.equal("waterOut" in validateRefiningRecipes(good()).recipes[0], false);
});

test("the validator refuses each way a file can be wrong", () => {
  const mutate = (edit) => { const file = good(); edit(file); return file; };
  const cases = [
    ["not an object", () => [], /must be an object/],
    ["empty refined", (f) => { f.refined = []; }, /refined must be a non-empty list/],
    ["refined id with a space", (f) => { f.refined = ["Copper Bar"]; }, /invalid item id/],
    ["duplicate refined", (f) => { f.refined = ["CopperBar", "CopperBar"]; }, /duplicate/],
    ["refined not produced", (f) => { f.refined.push("IronBar"); }, /no recipe produces it/],
    ["produced not refined", (f) => { f.refined = ["IronBar"]; }, /not in refined/],
    ["duplicate recipe", (f) => { f.recipes.push({ ...f.recipes[0] }); }, /duplicate/],
    ["bad station", (f) => { f.recipes[0].station = ""; }, /station is invalid/],
    ["negative seconds", (f) => { f.recipes[0].seconds = -1; }, /seconds/],
    ["string seconds", (f) => { f.recipes[0].seconds = "3"; }, /seconds/],
    ["fractional water", (f) => { f.recipes[0].water = 1.5; }, /water/],
    ["zero waterOut", (f) => { f.recipes[0].waterOut = 0; }, /waterOut/],
    ["empty outputs without waterOut", (f) => { f.recipes[0].outputs = {}; }, /must not be empty/],
    ["empty inputs", (f) => { f.recipes[0].inputs = {}; }, /must not be empty/],
    ["fractional count", (f) => { f.recipes[0].inputs.AzuriteOre = 1.5; }, /whole number/],
    ["zero count", (f) => { f.recipes[0].outputs.CopperBar = 0; }, /whole number/],
    ["array for inputs", (f) => { f.recipes[0].inputs = [1]; }, /must be an object/]
  ];
  for (const [label, edit, pattern] of cases) {
    const file = label === "not an object" ? edit() : mutate(edit);
    assert.throws(() => validateRefiningRecipes(file), pattern, label);
  }
});

test("the route is authorized for GET only, under the items read scope", () => {
  assert.equal(ROUTE_ACTIONS["GET /api/admin/items/refining"], "admin:items:read");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(ROUTE_ACTIONS[`${method} /api/admin/items/refining`], undefined, method);
});

test("catalog rows carry a tier only when it is a whole number from 0 to 6", () => {
  const root = mkdtempSync(join(tmpdir(), "catalog-tier-"));
  mkdirSync(join(root, "runtime/data"), { recursive: true });
  const row = (id, tier) => ({ id, name: id, category: "resources", source: "Resources", volume: 1, ...(tier === undefined ? {} : { tier }) });
  writeFileSync(join(root, "runtime/data/admin-items.json"), JSON.stringify([
    row("Tier0", 0), row("Tier3", 3), row("Tier6", 6), row("NoTier"),
    row("Tier7", 7), row("TierNegative", -1), row("TierFraction", 2.5), row("TierString", "3"), row("TierNull", null), row("TierTrue", true)
  ]));
  const byId = new Map(listCatalogItems(root, { limit: 100 }).map((r) => [r.id, r]));
  assert.equal(byId.get("Tier0").tier, 0);
  assert.equal(byId.get("Tier3").tier, 3);
  assert.equal(byId.get("Tier6").tier, 6);
  for (const id of ["NoTier", "Tier7", "TierNegative", "TierFraction", "TierString", "TierNull", "TierTrue"]) {
    assert.equal("tier" in byId.get(id), false, `${id} must have no tier key`);
  }
  assert.equal(byId.get("Tier3").volume, 1, "volume still passes through");
});
