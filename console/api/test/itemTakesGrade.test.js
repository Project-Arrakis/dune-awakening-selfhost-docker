import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertItemGradeEditAllowed, augmentItemKindForTemplate, itemTakesGrade } from "../src/duneDb.js";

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
});

// Operator-safe default (review of #1637, many self-hosted servers on other game builds): an id the shipped catalog does
// not know (a newer build, a modded item) is never judged. It keeps the old behaviour: the grade is kept, 0 to 5.
test("itemTakesGrade: an id the shipped catalog does not know keeps the old behaviour (takes a grade)", () => {
  assert.equal(itemTakesGrade("Nonexistent_Thing"), true);
  assert.equal(itemTakesGrade("FutureBuildItem_Xyz"), true);
});

// Review finding H1 on #1637: the rule comes from the catalog's own data (category, the augment table and its
// equipment slots), not from keywords in the name. About 380 rows outside clothing, weapons and schematics used to
// come out true because a name held "chest", "armor", "top" and the like.
test("itemTakesGrade: a building patent, a contract, an ArmorPack, a customization, an emote and a vehicle part do not", () => {
  const byCategory = (category, source) => adminItems().filter((item) => item.category === category && item.source === source);
  assert.equal(itemTakesGrade("BasicContainer_Patent"), false);
  assert.equal(itemTakesGrade("ArmorPack_Mentat"), false);
  for (const [category, source] of [["buildings", "BuildingSets"], ["contracts", "Contracts"], ["customizations", "Customizations"], ["emotes", "Emotes"], ["consumables", "Consumables"]]) {
    const rows = byCategory(category, source);
    assert.ok(rows.length > 0, `${category} rows exist`);
    assert.deepEqual(rows.filter((row) => itemTakesGrade(row.id)).map((row) => row.id), [], `${category}: no row takes a grade`);
  }
});

test("itemTakesGrade: the real takers: weapon, clothing, shield, power pack, vehicle PSU, schematic, standalone augment", () => {
  for (const id of ["AtreLMG1", "Assassin_Light06_Unique_Top", "HoltzmanShieldActiveDrain_Unique_01", "PowerPack_Unique_Regen_06", "BuggyGenerator_PolarCap_6_Unique", "Assassin_Light06_Unique_Top_Schematic", "T6_Augment_Acuracy1"]) {
    assert.equal(itemTakesGrade(id), true, id);
  }
});

test("itemTakesGrade: offline sweep of the whole catalog, count of takers by category", () => {
  const counts = {};
  for (const item of adminItems()) if (itemTakesGrade(item.id)) counts[`${item.category}|${item.source}`] = (counts[`${item.category}|${item.source}`] || 0) + 1;
  assert.deepEqual(counts, {
    "schematics|Schematics": 690,
    "clothing|Clothing": 367,
    "weapons|Weapons": 329,
    "weapons|Augments": 161,
    "vehicles|Vehicles": 7,
    "misc|MiscEquipment": 5
  });
});

test("itemTakesGrade: a catalog augment schematic is a schematic, not a standalone augment", () => {
  assert.equal(augmentItemKindForTemplate("T6_Augment_Acuracy1_Schematic"), "schematic");
  assert.equal(augmentItemKindForTemplate("T6_Augment_Acuracy1"), "other");
});

function adminItems() {
  const file = JSON.parse(readFileSync(fileURLToPath(new URL("../../../runtime/data/admin-items.json", import.meta.url)), "utf8"));
  return file.items || file;
}

// Fork issue #1646: the edit rule is the give rule. A non-zero grade stays only where itemTakesGrade; a value
// the row already holds is never refused.
test("assertItemGradeEditAllowed: same rule as the give, an unchanged old value stays", () => {
  assert.throws(() => assertItemGradeEditAllowed({ templateId: "ScrapMetal", currentGrade: 0, nextGrade: 5 }), /takes no grade/);
  assert.throws(() => assertItemGradeEditAllowed({ templateId: "ScrapMetal", currentGrade: 0, nextGrade: "3" }), /takes no grade/);
  assert.throws(() => assertItemGradeEditAllowed({ templateId: "AtreLMG1", currentGrade: 0, nextGrade: 6 }), /grade/i);
  assert.doesNotThrow(() => assertItemGradeEditAllowed({ templateId: "AtreLMG1", currentGrade: 0, nextGrade: 3 }));
  assert.doesNotThrow(() => assertItemGradeEditAllowed({ templateId: "ScrapMetal", currentGrade: 5, nextGrade: 5 }));
  assert.doesNotThrow(() => assertItemGradeEditAllowed({ templateId: "ScrapMetal", currentGrade: 5, nextGrade: "5" }));
  assert.doesNotThrow(() => assertItemGradeEditAllowed({ templateId: "ScrapMetal", currentGrade: 5, nextGrade: 0 }));
  assert.doesNotThrow(() => assertItemGradeEditAllowed({ templateId: "ScrapMetal", currentGrade: 400, nextGrade: 400 }));
  // An id the shipped catalog does not know (a newer game build, a modded item) is not judged: only the 0 to 5 range applies.
  assert.doesNotThrow(() => assertItemGradeEditAllowed({ templateId: "FutureBuildItem_Xyz", currentGrade: 0, nextGrade: 4 }));
  assert.throws(() => assertItemGradeEditAllowed({ templateId: "FutureBuildItem_Xyz", currentGrade: 0, nextGrade: 6 }), /grade/i);
});
