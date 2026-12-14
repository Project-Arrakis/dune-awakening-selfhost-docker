import test from "node:test";
import assert from "node:assert/strict";
import { itemTakesGrade } from "../src/duneDb.js";

// Fork issue #1636: a grade means something on augments, items with augment slots and schematics only.
test("itemTakesGrade: augments, augment-taking gear and schematics take a grade", () => {
  assert.equal(itemTakesGrade("T6_Augment_Acuracy1"), true);
  assert.equal(itemTakesGrade("AtreLMG1"), true);
  assert.equal(itemTakesGrade("Assassin_Light06_Unique_Top"), true);
  assert.equal(itemTakesGrade("Assassin_Light06_Unique_Top_Schematic"), true);
});

test("itemTakesGrade: resources, consumables and building sets do not", () => {
  assert.equal(itemTakesGrade("ScrapMetal"), false);
  assert.equal(itemTakesGrade("AntiRadiationPill"), false);
  assert.equal(itemTakesGrade("Nonexistent_Thing"), false);
});
