// The Market Bot mirrors the game (#1655): it excludes exactly what the game tags as not exchangeable plus the
// Console additions (Processed Ice, Solari), and nothing else. The 32 catalog items that only the bot's own unsafe list
// excluded are allowed again; those with a price source in the game data get plan rows, priced like their siblings.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readUnsafeTemplateIds, mergeMarketSeedPlanWithOverrides } from "../src/services/marketItemOverrides.js";
import { loadMarketSeedPlan } from "../src/addonSeedJob.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const json = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const plan = () => json("runtime/data/market-seed-plan.json");
const exclusions = () => json("runtime/data/market-exchange-exclusions.json");
const record = () => json("runtime/data/market-seed-exclusions.json");
const catalogIds = () => {
  const catalog = json("runtime/data/admin-items.json");
  return new Set((Array.isArray(catalog) ? catalog : (catalog.items || Object.values(catalog))).map((item) => item.id));
};

// The 32 catalog items that were on the bot's own unsafe list although the game does not tag them (issue 1655).
const BOT_ONLY_EXCLUDED = [
  "Combat_Heavy_B1C4_Unique_Top1", "Combat_Light_B1C4_Unique_Helmet1", "Combat_Light_B1C4_Unique_Top1",
  "OrnithopterMediumGenerator_PolarCap_6", "BuggyMining_Polarcap_6", "BuggyGenerator_PolarCap_6", "OrnithopterTransportGenerator_PolarCap_6",
  "BuggyBoost_7", "BuggyChassis_7", "BuggyEngine_7", "BuggyHullFront_7", "BuggyHullBack_7", "BuggyInventory_7", "BuggyLocomotion_7", "BuggyHullBackExtra_7",
  "SandbikeBoost_7", "SandbikeChassis_7", "SandbikeEngine_7", "SandbikeHull_7", "SandbikeScanner_7", "SandbikeInventory_7", "SandbikeLocomotion_7",
  "SandbikeGenerator_PolarCap_6", "OrnithopterLightGenerator_PolarCap_6", "TreadwheelGenerator_PolarCap_6",
  "Mouse_Corpse", "Corpse", "ChoamStaticCompactorSchematic", "HarkArEliteNPC", "ScattergunEliteNPC", "SmugDmrParaNPC", "SmugShotEliteNPC"
];

// New rows: the item and the existing plan row of the same family with the same game vendor price, whose price, grade,
// listings, stack and category the new row takes (the plan's own tier rule: vendor price x 5, two significant digits).
const SIBLING = {
  OrnithopterMediumGenerator_PolarCap_6: "OrnithopterMediumGenerator_6",
  OrnithopterTransportGenerator_PolarCap_6: "OrnithopterTransportGenerator_6",
  OrnithopterLightGenerator_PolarCap_6: "OrnithopterLightGenerator_6",
  BuggyGenerator_PolarCap_6: "BuggyGenerator_6",
  SandbikeGenerator_PolarCap_6: "SandbikeGenerator_6",
  TreadwheelGenerator_PolarCap_6: "TreadwheelGenerator_6",
  HarkArEliteNPC: "HarkAr7",
  ScattergunEliteNPC: "Scattergun_Prototype3",
  SmugDmrParaNPC: "SmugDmr6",
  SmugShotEliteNPC: "SmugShot5"
};

test("the bot's own unsafe list holds no catalog item that the game does not exclude, unless a reason is recorded", () => {
  const file = exclusions();
  const allowed = new Set([...file.game, ...(file.gameGrantIds || []), ...file.consoleAdditions.map((entry) => entry.id)]);
  const recorded = new Set(record().items["bot-only-exclusion"] || []);
  const catalog = catalogIds();
  const offenders = plan().unsafe_template_ids.filter((id) => catalog.has(id) && !allowed.has(id) && !recorded.has(id));
  assert.deepEqual(offenders, []);
  if (recorded.size) assert.match(record().reasons["bot-only-exclusion"]?.text || "", /\S{10}/, "a recorded bot-only exclusion has a reason");
});

test("none of the 32 bot-only exclusions is excluded any more, in the plan's list or in the run-time list", () => {
  const unsafePlan = new Set(plan().unsafe_template_ids);
  const runtime = new Set(readUnsafeTemplateIds(ROOT));
  assert.deepEqual(BOT_ONLY_EXCLUDED.filter((id) => unsafePlan.has(id)), []);
  assert.deepEqual(BOT_ONLY_EXCLUDED.filter((id) => runtime.has(id)), []);
  for (const id of ["ProcessedIce", "SolarisCoin"]) assert.ok(runtime.has(id), `${id} stays excluded`);
});

test("the ten items with a game vendor price get plan rows priced and filed like their sibling rows", () => {
  const rows = plan().rows;
  for (const [id, siblingId] of Object.entries(SIBLING)) {
    const row = rows.find((candidate) => candidate.template_id === id && candidate.quality_level === 0);
    const sibling = rows.find((candidate) => candidate.template_id === siblingId && candidate.quality_level === 0);
    assert.ok(row, `${id} has a plan row`);
    assert.ok(sibling, `${siblingId} is an existing plan row`);
    for (const field of ["price", "kind", "stack_size", "category_mask", "category_depth", "listings", "durability_cur", "durability_max", "special_boost"]) {
      assert.deepEqual(row[field], sibling[field], `${id} ${field} follows ${siblingId}`);
    }
    assert.equal(rows.filter((candidate) => candidate.template_id === id).length, 1, `${id} has exactly one row`);
  }
});

test("the 22 items with no price source in the game data get no row, and the record says why", () => {
  const rows = new Set(plan().rows.map((row) => row.template_id));
  const unpriced = BOT_ONLY_EXCLUDED.filter((id) => !SIBLING[id]);
  assert.equal(unpriced.length, 22);
  assert.deepEqual(unpriced.filter((id) => rows.has(id)), [], "no invented price");
  const recorded = new Set(record().items["no-price-source"] || []);
  assert.deepEqual(unpriced.filter((id) => !recorded.has(id)), [], "each is explained in the coverage record");
  const reason = record().reasons["no-price-source"];
  assert.ok(reason && reason.decision === "candidate" && /price/i.test(reason.text));
});

test("the seed job's own plan carries the new rows through, and still leaves Processed Ice and the game's items out", () => {
  const seedPlan = loadMarketSeedPlan({ repoRoot: ROOT });
  const seeded = mergeMarketSeedPlanWithOverrides(seedPlan, { overrides: {}, newItems: {} }, readUnsafeTemplateIds(ROOT)).rows.map((row) => row.templateId);
  for (const id of Object.keys(SIBLING)) assert.ok(seeded.includes(id), `${id} is seeded`);
  assert.equal(seeded.includes("ProcessedIce"), false);
  const unsafe = new Set(readUnsafeTemplateIds(ROOT));
  assert.deepEqual(seeded.filter((id) => unsafe.has(id)), []);
});
