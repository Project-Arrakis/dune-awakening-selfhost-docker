import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { listCatalogItems } from "../src/adminCatalog.js";
import { withTakesGrade } from "../src/duneDb.js";

// Fork issue #1640: catalog rows say whether an item takes a grade, from the same rule the give paths use
// (itemTakesGrade), so the web grade pickers hold no second copy of it.
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

test("catalog rows carry takesGrade from the same rule as the give paths", () => {
  const byId = Object.fromEntries(withTakesGrade(listCatalogItems(REPO_ROOT, { limit: 10000 })).map((r) => [r.id, r.takesGrade]));
  assert.equal(byId.ScrapMetal, false);
  assert.equal(byId.AtreLMG1, true);
  assert.equal(byId.Assassin_Light06_Unique_Top, true);
  assert.equal(byId.Assassin_Light06_Unique_Top_Schematic, true);
});

test("every catalog row has a boolean takesGrade", () => {
  const rows = withTakesGrade(listCatalogItems(REPO_ROOT, { limit: 10000 }));
  assert.ok(rows.length > 1000);
  assert.ok(rows.every((r) => typeof r.takesGrade === "boolean"));
});
